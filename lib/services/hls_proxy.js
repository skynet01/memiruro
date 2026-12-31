/**
 * Signed HLS proxy.
 *
 * Miruro's media hosts require a provider-specific Referer/Origin on the
 * playlist, every child playlist, keys, every segment and the subtitle
 * files. Most Stremio clients cannot attach headers to HLS sub-requests, so
 * stream URLs point here instead.
 *
 * Every proxied URL carries an HMAC-signed token: target URL, headers, the
 * resource kind (playlist / media / subtitle) and an expiry. The kind decides
 * how the response is handled; the trailing file name is only a hint for
 * players and is ignored. Playlists are rewritten so every child reference is
 * itself a signed proxy URL; media is streamed through with Range support.
 *
 * Safety: only URLs this addon minted (or found inside a playlist it fetched)
 * are fetched. Every hop, including redirects, is checked, and connections
 * go through a DNS lookup that refuses private/loopback addresses at connect
 * time, so neither playlists nor DNS rebinding can reach internal services.
 */

const crypto = require('crypto');
const { lookup: dnsLookup } = require('dns');
const net = require('net');
const { Agent, fetch: undiciFetch } = require('undici');
const { subtitlePlaylist, assToVtt, srtToVtt, vttSegment, mediaCutPlan, playableRenditions } = require('./playlist_tools');
const BoundedMemo = require('./bounded_memo');
const { classifyFailure } = require('./source_health');

const { Readable } = require('stream');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PASSTHROUGH_RESPONSE_HEADERS = ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const SUBTITLE_MEMO_BYTES = 16 * 1024 * 1024;
const MAX_SUBTITLE_DOWNLOADS = 6;
const MAX_WAITING_SUBTITLE_DOWNLOADS = 30;
const SUBTITLE_WAIT_MS = 3000;
const MAX_CUT_RENDITIONS = 6;
// Separately encoded audio can round segment durations differently from video.
const CUT_ALIGNMENT_SECONDS = 0.05;
const MAX_REDIRECTS = 3;
const MAX_TOKEN_LENGTH = 12 * 1024;
const KINDS = { playlist: 'p', media: 'm', subtitle: 's', 'subtitle-ass': 's', 'subtitle-playlist': 't' };

class ProxyError extends Error {
  constructor(status, message, retryAfter = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function upstreamError(response) {
  response.body?.cancel().catch(() => {});
  const { status } = response;
  const retryAfter = response.headers?.get?.('retry-after') || null;
  const err = new ProxyError(
    status === 404 || status === 429 ? status : 502,
    `Upstream returned ${status}`,
    status === 429 ? retryAfter : null
  );
  // Kept for source health: the client-facing status hides 401/403/5xx.
  err.upstreamStatus = status;
  if (status === 503 && retryAfter) err.retryAfter = retryAfter;
  // Cloudflare challenge pages are refusals even when sent as 503.
  const type = response.headers?.get?.('content-type') || '';
  if (response.headers?.get?.('cf-mitigated') || (status === 503 && /cloudflare/i.test(response.headers?.get?.('server') || '') && /html/i.test(type))) {
    err.challenge = true;
  }
  return err;
}

/** Text that is an HTML/XML page rather than media or a playlist (error or challenge page). */
function looksLikeErrorPage(text) {
  return /^(?:<!doctype\b|<html\b|<head\b|<body\b|<\?xml\b)/i.test(String(text).slice(0, 256).trimStart());
}

function resourceKey(url, headers = {}) {
  return JSON.stringify([url, headers.Referer || '', headers.Origin || '']);
}

// ============================================================================
// Address checks
// ============================================================================

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (!net.isIPv6(ip)) return true;
  const v6 = ip.toLowerCase();
  if (v6 === '::' || v6 === '::1') return true;
  // IPv4-mapped / -compatible forms: ::ffff:1.2.3.4, ::ffff:7f00:1, ::7f00:1
  const mapped = v6.match(/^::(?:ffff:)?(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
  if (mapped) {
    if (mapped[1]) return isPrivateAddress(mapped[1]);
    const hi = parseInt(mapped[2], 16);
    const lo = parseInt(mapped[3], 16);
    return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return /^(fc|fd|fe[89ab]|ff|64:ff9b:|2002:)/.test(v6);
}

/**
 * Pre-flight check of a URL: scheme, obvious local names, and IP literals
 * (which never go through DNS). Hostnames are checked again at connect time
 * by safeLookup, so DNS rebinding cannot slip a private address in.
 */
async function assertPublicUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch (_) { throw new ProxyError(400, 'Invalid upstream URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ProxyError(400, 'Unsupported upstream scheme');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isPrivateAddress(host)) throw new ProxyError(403, 'Upstream address not allowed');
  if (host === 'localhost' || /\.(localhost|internal|local)$/.test(host)) throw new ProxyError(403, 'Upstream address not allowed');
  return url;
}

/** dns.lookup replacement used for every upstream connection: refuses private targets. */
function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
    if (!list.length || list.some(a => isPrivateAddress(a.address))) {
      const blocked = new Error(`Upstream address not allowed (${hostname})`);
      blocked.code = 'EADDRBLOCKED';
      return callback(blocked);
    }
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

// Connections are pinned to addresses validated by safeLookup.
const upstreamAgent = new Agent({
  connect: { lookup: safeLookup },
  // Reuse connections to CDNs between the probe and the player's requests.
  allowH2: true,
  keepAliveTimeout: 60000,
  connections: 32
});
const pinnedFetch = (url, init = {}) => undiciFetch(url, { ...init, dispatcher: upstreamAgent });

/**
 * Read a web stream as text, rejecting bodies over maxBytes. An abort of
 * `signal` cancels the read (bodies otherwise have no deadline).
 */
async function readTextLimited(body, maxBytes = MAX_TEXT_BYTES, signal) {
  if (!body) return '';
  const reader = body.getReader();
  const onAbort = () => reader.cancel().catch(() => {});
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new ProxyError(504, 'Upstream body timeout');
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new ProxyError(502, 'Upstream text response too large');
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ============================================================================
// Proxy
// ============================================================================

const SAFE_MEDIA_TYPE = /^(video\/|audio\/|application\/(octet-stream|mp4|vnd\.apple\.mpegurl|x-mpegurl))/;

/** Headers for every /hls and /play response: CORS, no caching, no sniffing, no active content. */
function setProxyHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
}

class HlsProxy {
  /**
   * @param {object} opts
   * @param {string} opts.secret
   * @param {() => string} opts.baseUrl - public base URL (with any path prefix)
   * @param {number} opts.ttlSeconds
   * @param {object} [opts.logger]
   * @param {Function} [opts.fetch]
   * @param {Function} [opts.assertPublicUrl] - override for tests
   */
  constructor({ secret, baseUrl, streamBaseUrl, ttlSeconds, logger, fetch, assertPublicUrl: guard, health, stats }) {
    if (!secret) throw new Error('HlsProxy requires a secret');
    this.secret = secret;
    this.baseUrl = baseUrl;
    // Optional second public base (e.g. a DNS-only host that skips Cloudflare).
    this.streamBaseUrl = streamBaseUrl || (() => null);
    this.ttlSeconds = ttlSeconds;
    this.logger = logger || console;
    this.stats = stats || health?.stats;
    this.fetchImpl = fetch || pinnedFetch;
    this.assertPublicUrl = guard || assertPublicUrl;
    // Optional SourceHealth: playlist and segment failures during playback
    // feed back into source selection.
    this.health = health || null;
    this.subtitleMemo = new BoundedMemo({
      ttlMs: 15 * 60 * 1000,
      maxEntries: 100,
      maxBytes: SUBTITLE_MEMO_BYTES,
      sizeOf: ({ text, vtt }, key) => 2 * (text.length + (text === vtt ? 0 : vtt.length) + key.length)
    });
    this.subtitleDownloads = new Map();
    this.subtitleActiveDownloads = 0;
    this.subtitleWaiters = [];
    this.playlistMemo = new BoundedMemo({
      ttlMs: 60000,
      maxEntries: 200,
      maxBytes: 20 * 1024 * 1024,
      sizeOf: ({ text, finalUrl }, key) => 2 * (text.length + finalUrl.length + key.length)
    });
  }

  // ==========================================================================
  // Generic signed tokens
  // ==========================================================================

  _hmac(data) {
    return crypto.createHmac('sha256', this.secret).update(data).digest('base64url').slice(0, 32);
  }

  /** Sign any JSON payload; `x` (unix seconds) is the expiry. */
  signPayload(payload, ttlSeconds = this.ttlSeconds) {
    const body = Buffer.from(JSON.stringify({ x: Math.floor(Date.now() / 1000) + ttlSeconds, ...payload })).toString('base64url');
    return `${body}.${this._hmac(body)}`;
  }

  /** @returns {object|null} the payload, or null if forged/expired/malformed */
  verifyPayload(token) {
    // Long signed upstream URLs (~8 kB) must still verify; Node's 16 kB header limit is the real ceiling.
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return null;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = this._hmac(body);
    const sigBytes = Buffer.from(sig);
    const expectedBytes = Buffer.from(expected);
    if (sigBytes.length !== expectedBytes.length || !crypto.timingSafeEqual(sigBytes, expectedBytes)) return null;
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (_) { return null; }
    if (!payload || !Number.isFinite(payload.x) || payload.x < Math.floor(Date.now() / 1000)) return null;
    return payload;
  }

  // ==========================================================================
  // Resource tokens
  // ==========================================================================

  /**
   * @param {string} url - upstream URL
   * @param {object} headers - { Referer, Origin }
   * @param {number} [expiresAt] - unix seconds
   * @param {'playlist'|'media'|'subtitle'|'subtitle-ass'} [kind]
   */
  sign(url, headers = {}, expiresAt, kind = 'media', extra = {}) {
    const payload = { ...extra, u: url, k: KINDS[kind] || 'm' };
    if (expiresAt) payload.x = expiresAt;
    if (headers.Referer) payload.r = headers.Referer;
    if (headers.Origin) payload.o = headers.Origin;
    return this.signPayload(payload);
  }

  /** @returns {{ url, headers, expiresAt, kind } | null} */
  verify(token) {
    const p = this.verifyPayload(token);
    if (!p || typeof p.u !== 'string' || !['p', 'm', 's', 't'].includes(p.k)) return null;
    const headers = {};
    if (p.r) headers.Referer = p.r;
    if (p.o) headers.Origin = p.o;
    return {
      url: p.u, headers, expiresAt: p.x, kind: p.k, vtt: p.w === 1, duration: Number(p.du) || 0,
      // Subtitle segment window (seconds) and the video's first PTS (90 kHz).
      window: Number.isFinite(p.ss) ? { start: p.ss, end: p.se } : null,
      pts: Number.isFinite(p.ts) ? p.ts : null,
      ass: p.a === 1,
      provider: typeof p.provider === 'string' ? p.provider : undefined,
      rendition: typeof p.rendition === 'string' ? p.rendition : undefined,
      fallback: p.fb === 1,
      ...(p.k === 'p' && p.c?.length ? { cuts: p.c, direct: p.d === 1, expectedCuts: p.cs } : {})
    };
  }

  /** Base URL for a playback route: 'cloudflare' uses the main public URL. */
  baseForRoute(route) {
    const stream = this.streamBaseUrl();
    return route === 'cloudflare' || !stream ? this.baseUrl() : stream;
  }

  /** Base URL matching the host a request arrived on, so children stay on that host. */
  baseForHost(host) {
    const stream = this.streamBaseUrl();
    if (stream && host) {
      // nginx forwards Host without the port (miruro-direct.example.com:49265 -> miruro-direct.example.com).
      try {
        const wanted = new URL(stream);
        const requested = String(host).toLowerCase();
        // Only a port-less Host may match by hostname (nginx dropped the port).
        if (wanted.host.toLowerCase() === requested ||
            (!/:\d+$/.test(requested) && wanted.hostname.toLowerCase() === requested)) return stream;
      } catch (_) { /* fall through */ }
    }
    return this.baseUrl();
  }

  freshExpiry() {
    return Math.floor(Date.now() / 1000) + this.ttlSeconds;
  }

  /**
   * Public URL for an upstream resource. The file name only helps players
   * sniff the media type.
   */
  proxyUrl(url, headers, expiresAt, kind, base, { name, extra } = {}) {
    const resolvedKind = kind || (/\.m3u8($|\?)/i.test(url) ? 'playlist' : 'media');
    const names = {
      playlist: 'index.m3u8',
      'subtitle-playlist': 'subs.m3u8',
      subtitle: 'sub.vtt',
      'subtitle-ass': extra?.w ? 'sub.vtt' : 'sub.ass',
      media: /\.ts($|\?)/i.test(url) ? 'seg.ts' : 'media'
    };
    return `${base || this.baseUrl()}/hls/${this.sign(url, headers, expiresAt, resolvedKind, extra)}/${name || names[resolvedKind] || 'media'}`;
  }

  /**
   * URL of a one-segment HLS subtitle playlist for a subtitle file, for
   * EXT-X-MEDIA TYPE=SUBTITLES. The file itself is served as WebVTT
   * (ASS is converted), which is the only format HLS players accept.
   */
  subtitlePlaylistUrl(fileUrl, headers, { base, durationSeconds, ass, pts, fallback = false } = {}) {
    return this.proxyUrl(fileUrl, headers, undefined, 'subtitle-playlist', base, {
      extra: { du: Math.ceil(durationSeconds || 0), ...(fallback ? { fb: 1 } : {}), ...(ass ? { a: 1 } : {}), ...(Number.isFinite(pts) ? { ts: pts } : {}) }
    });
  }

  /** All windows of a file can share one bounded download and one conversion. */
  async _subtitleText(target) {
    const headers = target.headers || {};
    const key = resourceKey(target.url, headers);
    const hit = this.subtitleMemo.get(key);
    if (hit) {
      this.subtitleMemo.set(key, hit);
      return hit;
    }
    const pending = this.subtitleDownloads.get(key);
    if (pending) return pending;
    if (this.subtitleDownloads.size >= MAX_SUBTITLE_DOWNLOADS + MAX_WAITING_SUBTITLE_DOWNLOADS) {
      throw new ProxyError(503, 'Subtitle download busy, try again', '1');
    }
    const work = (async () => {
      if (this.subtitleActiveDownloads >= MAX_SUBTITLE_DOWNLOADS) {
        await new Promise((resolve, reject) => {
          const waiter = { resolve };
          waiter.timer = setTimeout(() => {
            this.subtitleWaiters.splice(this.subtitleWaiters.indexOf(waiter), 1);
            reject(new ProxyError(503, 'Subtitle download busy, try again', '1'));
          }, SUBTITLE_WAIT_MS);
          this.subtitleWaiters.push(waiter);
        });
      } else {
        this.subtitleActiveDownloads++;
      }
      try {
        // Shared download deadline starts after queue admission, independent of viewers.
        const signal = AbortSignal.timeout(20000);
        const { res } = await this.fetchUpstream(target.url, headers, { signal });
        if (!res.ok) throw upstreamError(res);
        // Keep bytes until the BOM is known; decoding UTF-16 as UTF-8 loses text.
        const reader = res.body?.getReader();
        if (!reader) throw new ProxyError(502, 'Empty subtitle response');
        const chunks = [];
        let size = 0;
        const cancel = () => reader.cancel().catch(() => {});
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_TEXT_BYTES) throw new ProxyError(502, 'Upstream text response too large');
            chunks.push(Buffer.from(value));
          }
        } catch (error) {
          cancel();
          throw error;
        } finally {
          signal.removeEventListener('abort', cancel);
        }
        const bytes = Buffer.concat(chunks);
        const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
          : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
        const text = new TextDecoder(encoding).decode(bytes).replace(/\r\n?/g, '\n');
        // Keep these to one line each. With /m, ^\s* also crosses blank lines and rescans them from every
        // line, so 70 KB of padding froze the server for two seconds.
        const hasAssHeader = /^[^\S\n\u2028\u2029]*\[(?:script info|events)\]/im.test(text);
        const isAss = target.ass || hasAssHeader;
        if (/^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(text) ||
            (!hasAssHeader && !/^WEBVTT\b/.test(text.trimStart()) && !/^[^\S\n\u2028\u2029]*\d+:\d{2}:\d{2}[,.]\d{1,3}[^\S\n\u2028\u2029]+-->/m.test(text))) {
          throw new ProxyError(502, 'Upstream did not return subtitles');
        }
        const entry = { text, isAss, vtt: isAss ? assToVtt(text) : srtToVtt(text) };
        this.subtitleMemo.set(key, entry);
        return entry;
      } finally {
        const next = this.subtitleWaiters.shift();
        if (next) {
          clearTimeout(next.timer);
          next.resolve(); // Transfer the occupied slot directly to the oldest waiter.
        } else {
          this.subtitleActiveDownloads--;
        }
      }
    })().finally(() => this.subtitleDownloads.delete(key));
    this.subtitleDownloads.set(key, work);
    return work;
  }

  // ==========================================================================
  // Upstream fetching
  // ==========================================================================

  /**
   * GET with provider headers, validating every hop (no automatic redirects)
   * and bounding the wait for response headers.
   */
  async fetchUpstream(rawUrl, headers = {}, { range, signal, timeoutMs = 15000, onUrl } = {}) {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      onUrl?.(current);
      try {
        await this.assertPublicUrl(current);
      } catch (err) {
        // Our own refusal, not the source's fault.
        throw Object.assign(err, { ignoreForHealth: true });
      }
      // identity: we stream bodies byte-for-byte and forward Content-Length.
      const requestHeaders = { 'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity', ...headers };
      if (range) requestHeaders.Range = range;
      // The deadline covers only the wait for response headers; bodies are
      // governed by the caller (client disconnect, idle timer, text caps).
      const controller = new AbortController();
      const onAbort = () => controller.abort(signal.reason);
      if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      const headerTimer = setTimeout(() => controller.abort(Object.assign(new Error('Upstream header timeout'), { name: 'TimeoutError' })), timeoutMs);
      let res;
      try {
        res = await this.fetchImpl(current, { headers: requestHeaders, redirect: 'manual', signal: controller.signal });
      } catch (err) {
        if (err?.cause?.code === 'EADDRBLOCKED') throw Object.assign(new ProxyError(403, 'Upstream address not allowed'), { ignoreForHealth: true });
        throw controller.signal.reason instanceof Error ? controller.signal.reason : err;
      } finally {
        clearTimeout(headerTimer);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        res.body?.cancel().catch(() => {});
        current = new URL(res.headers.get('location'), current).toString();
        continue;
      }
      return { res, url: current };
    }
    throw new ProxyError(502, 'Too many upstream redirects');
  }

  /** Fetch a playlist and return its text (size-capped). */
  async fetchPlaylist(url, headers, opts = {}) {
    const timeoutMs = opts.timeoutMs || 15000;
    const bodyDeadline = AbortSignal.timeout(timeoutMs * 2);
    const signal = opts.signal ? AbortSignal.any([opts.signal, bodyDeadline]) : bodyDeadline;
    const { res, url: finalUrl } = await this.fetchUpstream(url, headers, { ...opts, signal });
    if (!res.ok) throw upstreamError(res);
    const text = await readTextLimited(res.body, MAX_TEXT_BYTES, signal);
    if (!text.trimStart().startsWith('#EXTM3U')) {
      // An HTML page in place of a playlist is a block or challenge page.
      throw Object.assign(new ProxyError(502, 'Upstream did not return a playlist'), { failure: looksLikeErrorPage(text) ? 'denied' : 'media' });
    }
    return { text, finalUrl };
  }

  // ==========================================================================
  // Playlist rewriting
  // ==========================================================================

  /** Qualify all renditions together so Auto-skip never trims only audio or video. */
  async alignedCuts(master, masterUrl, headers, ranges, signal) {
    try {
      const refs = playableRenditions(master);
      if (!refs.length || refs.some(ref => !ref)) return null;
      const urls = [...new Set(refs.map(ref => new URL(ref, masterUrl).toString()))];
      if (urls.length > MAX_CUT_RENDITIONS) return null;
      const checks = await Promise.allSettled(urls.map(async url => {
        const data = this._recallPlaylist(url, headers) || await this.fetchPlaylist(url, headers, { signal });
        return { url, data, spans: mediaCutPlan(data.text, ranges)?.spans };
      }));
      if (checks.some(check => check.status === 'rejected')) return null;
      const renditions = checks.map(check => check.value);
      const expected = renditions[0].spans;
      if (!expected || !renditions.every(({ spans }) => spans?.length === expected.length &&
        spans.every(([start, end], i) => Math.abs(start - expected[i][0]) <= CUT_ALIGNMENT_SECONDS &&
          Math.abs(end - expected[i][1]) <= CUT_ALIGNMENT_SECONDS))) return null;
      for (const { url, data } of renditions) this.rememberPlaylist(url, data.text, data.finalUrl, headers);
      return new Map(renditions.map(({ url, spans }) => [url, spans]));
    } catch (_) {
      return null;
    }
  }

  /**
   * Rewrite every URI in an m3u8 body (plain lines and URI="..." attributes)
   * to a signed proxy URL, resolved against the playlist's own URL. Lines
   * following #EXT-X-STREAM-INF and URIs on EXT-X-MEDIA/I-FRAME tags are
   * playlists; everything else is media (segments, keys, init maps).
   */
  rewritePlaylist(body, playlistUrl, headers, expiresAt, base, { cuts, direct = false, fallback = false, cutProofs, expectedCuts, provider, rendition } = {}) {
    const plan = mediaCutPlan(body, cuts);
    if (expectedCuts && JSON.stringify(plan?.spans) !== JSON.stringify(expectedCuts)) {
      throw new ProxyError(409, 'Upstream skip timing changed, reopen playback');
    }
    body = plan?.text ?? body;
    // Sources disguise MPEG-TS segments as .jpg/.image; FFmpeg 7.1+ refuses
    // those, so proxied segments are named seg.ts (unless fMP4 with a map).
    const segmentName = /#EXT-X-MAP/.test(body) ? undefined : 'seg.ts';
    const toProxy = (ref, kind, isSegment, isSubtitle = false) => {
      let absolute;
      try { absolute = new URL(ref.trim(), playlistUrl).toString(); } catch (_) { return ref; }
      // data: and skd: key URIs are not fetchable; signing them only makes a dead /hls URL.
      if (!/^https?:/i.test(absolute)) return ref;
      const resolved = kind || (/\.m3u8($|\?)/i.test(absolute) ? 'playlist' : 'media');
      const proof = cutProofs?.get(absolute);
      const cut = resolved === 'playlist' && !isSubtitle && cuts?.length && (!cutProofs || proof);
      if (direct && !cut) return absolute;
      return this.proxyUrl(absolute, headers, expiresAt, resolved, base, {
        name: isSegment && resolved === 'media' ? segmentName : undefined,
        extra: { ...(provider ? { provider } : {}), ...(rendition ? { rendition } : {}), ...(fallback ? { fb: 1 } : {}),
          ...(cut ? { c: cuts, ...(direct ? { d: 1 } : {}), ...(proof ? { cs: proof } : {}) } : {}) }
      });
    };
    let nextIsPlaylist = false;
    return body.split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (cutProofs && trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) return '';
        if (trimmed.startsWith('#EXT-X-STREAM-INF')) nextIsPlaylist = true;
        const tagIsPlaylist = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/.test(trimmed);
        const isSubtitle = tagIsPlaylist && /\bTYPE=SUBTITLES\b/.test(trimmed);
        return line.replace(/URI="([^"]+)"/g, (_, ref) => `URI="${toProxy(ref, tagIsPlaylist ? 'playlist' : null, false, isSubtitle)}"`);
      }
      const kind = nextIsPlaylist ? 'playlist' : null;
      nextIsPlaylist = false;
      return toProxy(trimmed, kind, true);
    }).join('\n');
  }

  /**
   * Resolve every URI in a playlist to an absolute source URL, untouched
   * otherwise (Direct route: Stremio's proxy rewrites them with headers).
   */
  absolutizePlaylist(body, playlistUrl) {
    const abs = (ref) => {
      try { return new URL(ref.trim(), playlistUrl).toString(); } catch (_) { return ref; }
    };
    return body.split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, ref) => `URI="${abs(ref)}"`);
      return abs(trimmed);
    }).join('\n');
  }

  /** Short-lived memo of playlists fetched while probing, so the player's next request skips a round trip. */
  rememberPlaylist(url, text, finalUrl, headers) {
    if (text.length > 1024 * 1024) return; // huge playlists aren't worth holding
    this.playlistMemo.set(resourceKey(url, headers), { text, finalUrl });
  }

  _recallPlaylist(url, headers) {
    return this.playlistMemo.get(resourceKey(url, headers)) || null;
  }

  // ==========================================================================
  // Express handler: GET /hls/:token/:name
  // ==========================================================================

  middleware() {
    return async (req, res) => {
      const target = this.verify(req.params.token);
      if (!target) {
        res.status(403).json({ error: 'Invalid or expired stream token' });
        return;
      }
      setProxyHeaders(res);
      const countBody = body => {
        if (target.fallback && req.method !== 'HEAD') this.stats?.fallbackBodyBytes(Buffer.byteLength(body));
      };

      const controller = new AbortController();
      res.on('close', () => { if (!res.writableFinished) controller.abort(); });

      try {
        if (target.kind === 'p') {
          const cached = this._recallPlaylist(target.url, target.headers);
          const { text, finalUrl } = cached ||
            await this.fetchPlaylist(target.url, target.headers, { signal: controller.signal,
              onUrl: url => { target.observedUrl = url; } });
          // Children get a fresh lifetime so a paused video can resume later.
          const playlist = this.rewritePlaylist(text, finalUrl, target.headers, this.freshExpiry(), this.baseForHost(req.get?.('host')), target);
          res.status(200).type('application/vnd.apple.mpegurl').end(playlist);
          countBody(playlist);
          if (!cached) this._reportHealth(target, null);
          return;
        }

        if (target.kind === 't') {
          const base = this.baseForHost(req.get?.('host'));
          const expiresAt = this.freshExpiry();
          const uriFor = (start, end, last) => this.proxyUrl(target.url, target.headers, expiresAt, target.ass ? 'subtitle-ass' : 'subtitle', base, {
            name: 'seg.vtt',
            extra: { w: 1, ss: start, ...(target.fallback ? { fb: 1 } : {}), ...(!last ? { se: end } : {}), ...(target.ass ? { a: 1 } : {}), ...(target.pts !== null ? { ts: target.pts } : {}) }
          });
          const body = subtitlePlaylist(uriFor, target.duration);
          res.status(200).type('application/vnd.apple.mpegurl').end(body);
          countBody(body);
          return;
        }

        if (target.kind === 's') {
          // Some hosts serve subtitles (VTT, SRT or ASS) disguised as images.
          const { text, isAss, vtt } = await this._subtitleText(target);
          if (res.destroyed) return;
          if (target.vtt) {
            // HLS (and Stremio) get WebVTT: ASS converted, SRT upgraded.
            const body = target.window || target.pts !== null
              ? vttSegment(vtt, { ...(target.window || {}), pts: target.pts })
              : vtt;
            res.status(200).type('text/vtt; charset=utf-8').end(body);
            countBody(body);
            return;
          }
          res.status(200).type(isAss ? 'text/x-ssa; charset=utf-8' : 'text/vtt; charset=utf-8').end(isAss ? text : vtt);
          countBody(isAss ? text : vtt);
          return;
        }

        await this._pipeMedia(req, res, target, controller);
      } catch (err) {
        if (controller.signal.aborted && res.destroyed) return;
        this._reportHealth(target, err);
        const status = err instanceof ProxyError ? err.status
          : (err.name === 'TimeoutError' ? 504 : 502);
        if (!res.headersSent) {
          if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
          res.status(status).json({ error: err.message });
        }
        else res.destroy();
      }
    };
  }

  /**
   * Feed a playback-time result into source health. Playlists and media only
   * (subtitle hosts are not stream sources). A served playlist only clears
   * back-off; it does not move the averages, so segment traffic can't drown
   * the click-time signal. Never throws.
   */
  _reportHealth(target, err) {
    if (err && (target.kind === 'p' || target.kind === 'm')) {
      const failure = classifyFailure(err);
      if (failure) this.stats?.hlsFailure(failure.cls, err.failedUrl || target.observedUrl || target.url);
    }
    if (!this.health || (target.kind !== 'p' && target.kind !== 'm')) return;
    try {
      if (!err) this.health.recordSuccess({ provider: target.provider, url: target.url, light: true });
      else this.health.recordFailure({ provider: target.provider, rendition: target.rendition, url: target.url, error: err });
    } catch (_) { /* health must never affect playback */ }
  }

  async _pipeMedia(req, res, target, controller) {
    const { res: upstream } = await this.fetchUpstream(target.url, target.headers, {
      range: req.headers.range,
      signal: controller.signal,
      onUrl: url => { target.observedUrl = url; }
    });

    if (!upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
      throw upstreamError(upstream);
    }

    // Read only a small prefix before committing headers or bytes. Keep the
    // original chunks so ranges, lengths and image-labelled video survive.
    const media = upstream.body && req.method !== 'HEAD' && upstream.status !== 416
      ? await checkedMediaStream(upstream.body, controller.signal, upstream.headers.get('content-range')) : null;
    res.status(upstream.status);
    for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    const contentType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    // Only media types pass through; anything else (segments disguised as
    // images, or a hostile text/html) is served as an opaque video type.
    res.setHeader('Content-Type', SAFE_MEDIA_TYPE.test(contentType) ? contentType : 'video/mp2t');
    if (upstream.headers.get('content-encoding')) {
      // Body was decoded by fetch; the upstream length no longer applies.
      res.removeHeader('content-length');
    }

    if (req.method === 'HEAD') {
      // Keep the representation length from upstream; just send no body.
      upstream.body?.cancel().catch(() => {});
      res.end();
      return;
    }
    if (!upstream.body || upstream.status === 416) {
      // The upstream body is discarded, so don't advertise its length.
      upstream.body?.cancel().catch(() => {});
      res.removeHeader('content-length');
      res.setHeader('Content-Length', '0');
      res.end();
      return;
    }

    // Abort if upstream stalls for 30s mid-body. A slow player (backpressure)
    // is not a stall: the timer re-arms while our response waits to drain.
    let idle;
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (res.writableNeedDrain) return resetIdle();
        const err = new Error('upstream idle timeout');
        this._reportHealth(target, err);
        controller.abort(err);
      }, 30000);
    };
    resetIdle();
    const stream = media;
    stream.on('data', chunk => {
      resetIdle();
      this.stats?.mediaBytes(chunk.length, target.fallback);
    });
    res.on('drain', resetIdle);
    await new Promise((resolve) => {
      const done = () => { clearTimeout(idle); resolve(); };
      stream.on('error', (err) => {
        // Viewer cancellation is not an upstream failure; idle aborts were
        // already reported before aborting the fetch.
        if (!controller.signal.aborted) this._reportHealth(target, err);
        res.destroy();
        done();
      });
      res.on('close', done);
      stream.pipe(res);
    });
  }
}

/** Sniff a bounded prefix, then stream the untouched bytes with backpressure. */
async function checkedMediaStream(body, signal, contentRange) {
  const reader = body.getReader();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const cancel = () => reader.cancel().catch(() => {});
  deadline.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  const prefix = Buffer.alloc(128);
  let size = 0;
  try {
    while (size < prefix.length) {
      deadline.throwIfAborted();
      const { done, value } = await reader.read();
      deadline.throwIfAborted();
      if (done) break;
      chunks.push(value);
      const take = value.subarray(0, prefix.length - size);
      prefix.set(take, size);
      size += take.length;
      const start = prefix.subarray(0, size).toString('utf8').trimStart();
      if (start && !/^[<\{\[]/.test(start)) break;
    }
    // A range from the middle of real media can legitimately resemble text.
    if (!contentRange || /^bytes 0-/i.test(contentRange)) {
      const start = prefix.subarray(0, size).toString('utf8').trimStart();
      if (looksLikeErrorPage(start) || /^(?:\{\s*["}]|\[\s*[{\]"])/.test(start)) {
        throw Object.assign(new ProxyError(502, 'Upstream returned an error document'), {
          failure: looksLikeErrorPage(start) ? 'denied' : 'media'
        });
      }
    }
  } catch (err) {
    cancel();
    throw err;
  } finally {
    deadline.removeEventListener('abort', cancel);
  }
  return Readable.from((async function* () {
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      for (const chunk of chunks) yield chunk;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
    }
  })(), { objectMode: false });
}

module.exports = HlsProxy;
module.exports.ProxyError = ProxyError;
module.exports.isPrivateAddress = isPrivateAddress;
module.exports.assertPublicUrl = assertPublicUrl;
module.exports.safeLookup = safeLookup;
module.exports.setProxyHeaders = setProxyHeaders;
module.exports.srtToVtt = srtToVtt;
module.exports.readTextLimited = readTextLimited;
module.exports.upstreamError = upstreamError;
module.exports.looksLikeErrorPage = looksLikeErrorPage;

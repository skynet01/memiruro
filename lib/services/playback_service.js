/**
 * Click-time playback selection.
 *
 * The stream list shows one entry per audio option (Original, Original with
 * selectable subtitles, Dub). Each entry points at /play/<token>, and only
 * when the user clicks it does the server pick a source:
 *
 *   1. Take the episode's sources for that option (cached /play response),
 *      ordered by preference.
 *   2. Probe a batch in parallel all the way to a real media byte
 *      (master playlist -> variant playlist -> first bytes of a segment).
 *      The first source to finish wins, so the fastest working server plays.
 *      Sources race only within a tier (hard subs, then soft subs, then raw;
 *      preferred provider first), so a fallback never beats what was promised.
 *   3. If a whole batch fails, try the next batch; if every source fails,
 *      refetch the episode's sources once (upstream tokens may have expired)
 *      and try again.
 *
 * The winner is remembered; for a minute it is served without re-probing,
 * which is what makes playback start fast after the list prewarms it.
 *
 * Direct route: the token carries one header group (what Stremio's proxy
 * will attach); only sources needing exactly those headers are eligible,
 * and the master playlist is returned with absolute source URLs so all
 * video flows from the source to the client. When that group has no working
 * source, or the request did not come through Stremio's proxy, the play is
 * proxied instead and any provider may serve it.
 *
 * Source health (source_health.js) orders sources within a tier, skips
 * benched providers and hosts, and learns from every probe.
 */

const { createHash } = require('node:crypto');
const { ProxyError, upstreamError, looksLikeErrorPage } = require('./hls_proxy');
const BoundedMemo = require('./bounded_memo');
const SourceHealth = require('./source_health');
const tsAudio = require('./ts_audio');
const { filterAudio, filterQuality, qualityTags, audioTags, addSubtitleRenditions, firstTsPts, hasOriginalAndEnglish, normalizeLang, defaultAudioUri, playableRenditions } = require('./playlist_tools');

const { PROVIDER_ORDER, hostOf } = SourceHealth;
const BATCH_SIZE = 4;
const PROBE_TIMEOUT_MS = 8000;
const PROBE_PREFIX_BYTES = 4096;
// Background channel lookup for labels: a muxed segment's first audio frame
// often sits behind the first keyframe.
const CHANNEL_SCAN_BYTES = 192 * 1024;
const CHANNEL_SCAN_TIMEOUT_MS = 1500;
const CHOICE_TTL_MS = 10 * 60 * 1000;
const BAD_TTL_MS = 10 * 60 * 1000;
const SOFT_BAD_TTL_MS = 60 * 1000;
const SELECTION_TIMEOUT_MS = 40 * 1000;
const DIRECT_GROUP_TIMEOUT_MS = 30 * 1000;
const VERIFIED_CHOICE_MS = 15 * 1000;
// A winner this recent is served without re-probing (fast start after prewarm).
const FRESH_CHOICE_MS = 60 * 1000;
const MAX_MEMO = 1000;
const WINNER_MEMO_BYTES = 16 * 1024 * 1024;
// Prewarms may use 5 slots; 3 always stay free for clicks.
const MAX_CONCURRENT_SELECTIONS = 8;
const MAX_PREWARMS = 5;
const CUT_CHECK_TIMEOUT_MS = 1800;
const MAX_CUT_CHECKS = 2;
const WAITER_TIMEOUT_MS = 10 * 1000;
const PLAY_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
// Source URLs older than this may have expired (some providers: ~90 s).
const SOURCE_MAX_AGE_MS = 75 * 1000;
const MAX_WAITING_SELECTIONS = 30;
// A late click re-checks the remembered winner this long before racing again.
const REPROBE_TIMEOUT_MS = 2000;
// Last good /play answer per episode, for when Miruro fails at click time.
const KEPT_PLAYBACK_TTL_MS = 20 * 60 * 1000;
const KEPT_PLAYBACK_BYTES = 8 * 1024 * 1024;

const OPTIONS = {
  // Original audio. Soft-subbed encodes first, so subtitles stay a player
  // toggle; burned-in and raw encodes (same audio) only as fallbacks.
  original: { tracks: ['ssub', 'sub', 'raw'] },
  dub: { tracks: ['dub'] },
  // One stream with both original and English audio (player picks).
  // Only sources whose playlist really carries both qualify.
  multi: { tracks: ['dub', 'ssub', 'sub'], needsBothAudio: true },
  // Pre-1.2 stream lists still point at this; same as original's first tier.
  softsub: { tracks: ['ssub'] }
};

/** Reject when `signal` aborts, without waiting for the underlying work. */
function withDeadline(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new ProxyError(504, 'Playback selection timed out'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new ProxyError(504, 'Playback selection timed out'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function audioMode(option) {
  return option === 'dub' ? 'dub' : option === 'multi' ? 'multi' : 'original';
}

/** Skip ranges a payload asks for, from the source's intro/outro times. */
function cutRanges(skip = {}, mode) {
  return (mode === 'intro+outro' ? [skip.intro, skip.outro] : mode === 'intro' ? [skip.intro] : []).filter(Boolean);
}

/** A Direct payload without its header group (served proxied, any source). */
function ungrouped(payload) {
  const { d, r, o, ...rest } = payload;
  return rest;
}

function rank(list, value) {
  const i = list.indexOf(value);
  return i === -1 ? list.length : i;
}

function sourceKey(s, quality = 'auto') {
  return `${s.track}|${s.provider}|${s.server}|${s.url}|${quality}`;
}

function renditionKey(source) {
  return createHash('sha256').update(JSON.stringify([sourceKey(source), source.headers])).digest('base64url');
}

class IncompatibleSource extends Error {}

// Health used where no service instance is at hand (the stream list's Direct
// header groups). Set once at boot by addon.js.
let defaultHealth = null;
function useHealth(health) {
  defaultHealth = health || null;
}

/** Tag an error with the URL that failed, so health blames the right host. */
function atUrl(url, err) {
  if (err && typeof err === 'object' && !err.failedUrl) err.failedUrl = url;
  return err;
}

function headersEqual(a = {}, b = {}) {
  return (a.Referer || '') === (b.Referer || '') && (a.Origin || '') === (b.Origin || '');
}

/**
 * Direct route: candidate sources of an option grouped by the headers they
 * need (Stremio attaches one header set per stream entry). Groups are ordered
 * by their best source's tier and provider rank.
 * @returns {{ headers: object, providers: string[], sources: number }[]}
 */
function headerGroups(playback, option, preferred, excludedProviders = []) {
  const ordered = candidatesFor(flattenSources(playback, excludedProviders), option, preferred);
  const groups = new Map();
  for (const source of ordered) {
    // Stremio's proxy requires HTTPS, independently of other sources in the group.
    if (!source.url.startsWith('https://')) continue;
    const key = JSON.stringify([source.headers.Referer || '', source.headers.Origin || '']);
    if (!groups.has(key)) groups.set(key, { headers: source.headers, providers: [], sources: 0 });
    const group = groups.get(key);
    group.sources++;
    if (!group.providers.includes(source.provider)) group.providers.push(source.provider);
  }
  return [...groups.values()];
}

/** Only these upstream headers are forwarded, by probes and the proxy alike. */
function pickHeaders(headers = {}) {
  const out = {};
  if (typeof headers.Referer === 'string') out.Referer = headers.Referer;
  if (typeof headers.Origin === 'string') out.Origin = headers.Origin;
  return out;
}

function skipRanges(track, provider) {
  const ranges = {};
  for (const kind of ['intro', 'outro']) {
    const matching = (track.provider_skip_times || []).find(range =>
      range.kind === kind && range.provider === provider.provider && range.track === track.track
    );
    const range = matching || provider[kind];
    if (Number.isFinite(range?.start) && Number.isFinite(range?.end) && range.start >= 0 && range.end > range.start) {
      ranges[kind] = [range.start, range.end];
    }
  }
  return ranges;
}

/** Flatten /play into playable HLS sources. */
function flattenSources(playback, excludedProviders = []) {
  const sources = [];
  for (const track of playback?.tracks || []) {
    for (const provider of track.providers || []) {
      if (excludedProviders.includes(provider.provider)) continue;
      const skip = skipRanges(track, provider);
      for (const server of provider.servers || []) {
        for (const stream of server.streams || []) {
          if (!stream?.url || (stream.format && stream.format !== 'hls')) continue;
          sources.push({
            track: track.track,
            provider: provider.provider,
            server: server.server,
            headers: pickHeaders(server.headers),
            url: stream.url,
            skip
          });
        }
      }
    }
  }
  return sources;
}

/**
 * Candidate sources for an option, as ordered tiers. Sources only race
 * against others in the same tier, so a faster soft-sub encode can never
 * beat a working hard-sub one under "Original", and the soft-sub option
 * stays on the provider whose subtitle files were attached unless that whole
 * provider fails.
 * @returns {object[][]}
 */
function candidateTiers(sources, option, preferredProvider, health = defaultHealth) {
  const tracks = OPTIONS[option]?.tracks || [];
  // With health: benched last, then observed success and start time, with
  // PROVIDER_ORDER as the prior. Sorts are stable, so servers keep their order.
  const order = health
    ? (a, b) => health.compareSources(a, b)
    : (a, b) => rank(PROVIDER_ORDER, a.provider) - rank(PROVIDER_ORDER, b.provider);
  const tiers = [];
  for (const track of tracks) {
    const inTrack = sources
      .filter(s => s.track === track)
      .sort(order);
    if (preferredProvider) {
      const preferred = inTrack.filter(s => s.provider === preferredProvider);
      if (preferred.length) tiers.push(preferred);
      const rest = inTrack.filter(s => s.provider !== preferredProvider);
      if (rest.length) tiers.push(rest);
    } else if (inTrack.length) {
      tiers.push(inTrack);
    }
  }
  return tiers;
}

/** Flat candidate order (tiers concatenated). */
function candidatesFor(sources, option, preferredProvider) {
  return candidateTiers(sources, option, preferredProvider).flat();
}

/** Subtitle hosts want the provider Referer plus a matching Origin. */
function subtitleHeaders(headers = {}) {
  const out = pickHeaders(headers);
  if (!out.Origin && out.Referer) {
    try { out.Origin = new URL(out.Referer).origin; } catch (_) { /* leave unset */ }
  }
  return out;
}

/**
 * Subtitle files for a stream entry: from the preferred provider (in
 * PROVIDER_ORDER) that has both subtitles and playable streams in one of
 * `tracks`. Its primary server's headers unlock the files.
 * @returns {{ provider: string, headers: object, subtitles: object[] } | null}
 */
function subtitleRank(sub) {
  const label = sub.label || '';
  if (/\b(?:forced|signs|songs)\b/i.test(label)) return 3;
  if (/\b(?:sdh|cc)\b/i.test(label)) return 2;
  return /\bfull subtitles?\b/i.test(label) ? 0 : 1;
}

function uniqueSubtitles(subtitles) {
  const tracks = new Map();
  const files = new Set();
  for (const sub of [...subtitles].sort((a, b) => subtitleRank(a) - subtitleRank(b))) {
    const language = normalizeLang(sub.language);
    // Several clients display only the language in their picker.
    if (!files.has(sub.file) && !tracks.has(language)) {
      files.add(sub.file);
      tracks.set(language, { ...sub, language });
    }
  }
  return [...tracks.values()].slice(0, 30);
}

/** Same file on any mirror host or signed query: compare the path only. */
function subtitleFileKey(file) {
  try { return new URL(file).pathname; } catch (_) { return String(file).split('?')[0]; }
}

function subtitleSet(playback, tracks, excludedProviders = [], providerName) {
  // Dub often repeats the Japanese-script file, served from another mirror
  // host or with a different signed query. Filter before language
  // deduplication so unique Dub signs/captions survive.
  const originalFiles = new Set((playback?.tracks || [])
    .filter(track => ['ssub', 'sub'].includes(track.track))
    .flatMap(track => (track.providers || []).flatMap(provider => provider.subtitles || []))
    .filter(sub => sub?.file)
    .map(sub => subtitleFileKey(sub.file)));
  const providers = [];
  for (const track of playback?.tracks || []) {
    if (!tracks.includes(track.track)) continue;
    for (const provider of track.providers || []) {
      if (excludedProviders.includes(provider.provider)) continue;
      if (providerName && provider.provider !== providerName) continue;
      const subtitles = (provider.subtitles || []).filter(s => s?.file &&
        (track.track !== 'dub' || !originalFiles.has(subtitleFileKey(s.file))));
      const hasStreams = (provider.servers || []).some(s => (s.streams || []).length);
      if (subtitles.length && hasStreams) providers.push({ provider, subtitles });
    }
  }
  providers.sort((a, b) => rank(PROVIDER_ORDER, a.provider.provider) - rank(PROVIDER_ORDER, b.provider.provider));
  const best = providers[0];
  if (!best) return null;
  const primary = (best.provider.servers || []).find(s => s.headers?.Referer);
  return { provider: best.provider.provider, headers: subtitleHeaders(primary?.headers), subtitles: uniqueSubtitles(best.subtitles) };
}

/** Back-compat helper: the soft-sub set. */
function softSubSubtitles(playback, excludedProviders = []) {
  return subtitleSet(playback, ['ssub'], excludedProviders);
}

/**
 * Subtitles to attach to an option, and the provider to prefer so video and
 * subtitle timing match. Dub keeps only files unique to the Dub track.
 */
function subtitlesForOption(playback, option, excludedProviders = []) {
  if (option === 'dub') {
    const own = subtitleSet(playback, ['dub'], excludedProviders);
    return own ? { ...own, prefer: own.provider } : null;
  }
  const soft = subtitleSet(playback, ['ssub'], excludedProviders) ||
    (option === 'multi' ? subtitleSet(playback, ['sub'], excludedProviders) : null);
  return soft ? { ...soft, prefer: soft.provider } : null;
}

/** Counting semaphore with a cap on waiters; excess waiters get a 503. */
class Semaphore {
  constructor(max, maxWaiting) {
    this.max = max;
    this.maxWaiting = maxWaiting;
    this.active = 0;
    this.waiting = [];
  }
  acquire(waitMs = WAITER_TIMEOUT_MS) {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxWaiting) return Promise.reject(new ProxyError(503, 'Too many playback requests, try again'));
    return new Promise((resolve, reject) => {
      const entry = { resolve };
      entry.timer = setTimeout(() => {
        const i = this.waiting.indexOf(entry);
        if (i !== -1) this.waiting.splice(i, 1);
        reject(new ProxyError(503, 'Playback selection busy, try again'));
      }, waitMs);
      this.waiting.push(entry);
    });
  }
  release() {
    const next = this.waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      this.active--;
    }
  }
}

class PlaybackService {
  /**
   * @param {object} deps - { api, proxy, logger, excludedProviders, health }
   */
  constructor({ api, proxy, logger, excludedProviders = [], health, stats }) {
    this.api = api;
    this.proxy = proxy;
    this.logger = logger;
    // Env exclusions. Discovery can clear one for proxied plays only: Direct
    // video is fetched by the client, which some hosts refuse.
    this.excludedProviders = excludedProviders;
    this.health = health || new SourceHealth({ logger });
    this.stats = stats || this.health.stats;
    this.keptPlayback = new BoundedMemo({
      ttlMs: KEPT_PLAYBACK_TTL_MS,
      maxEntries: 200,
      maxBytes: KEPT_PLAYBACK_BYTES,
      sizeOf: (value, key) => 2 * (JSON.stringify(value).length + key.length)
    });
    // Bounds concurrent source selections (each races up to BATCH_SIZE probes).
    this.slots = new Semaphore(MAX_CONCURRENT_SELECTIONS, MAX_WAITING_SELECTIONS);
    this.activePrewarms = 0;
    this.activeCutChecks = 0;
    this.choices = new BoundedMemo({
      ttlMs: CHOICE_TTL_MS,
      maxEntries: MAX_MEMO,
      maxBytes: WINNER_MEMO_BYTES,
      sizeOf: ({ text, source, subs, finalUrl }, key) =>
        2 * (text.length + key.length + JSON.stringify([source, subs, finalUrl]).length)
    });
    this.bad = new BoundedMemo({ ttlMs: BAD_TTL_MS, maxEntries: MAX_MEMO });
    this.inflight = new Map();
    this.failures = [];
  }

  /**
   * Token for the /play route.
   * @param {object} args
   * @param {object} [args.group] - Direct route: the header set (Referer/Origin)
   *   Stremio's proxy will attach; only sources needing exactly these headers
   *   may be picked.
   */
  playToken({ id, episode, option, provider, group, quality, subs, sublangs, duration, skip }) {
    const payload = { a: id, e: episode, t: option };
    if (provider) payload.p = provider;
    if (quality && quality !== 'auto') payload.q = quality;
    if (subs && subs !== 'both') payload.s = subs;
    if (sublangs !== undefined) payload.sublangs = sublangs;
    if (skip === 'intro' || skip === 'intro+outro') payload.sk = skip;
    if (duration) payload.du = Math.round(duration);
    if (group) {
      payload.d = 1;
      if (group.Referer) payload.r = group.Referer;
      if (group.Origin) payload.o = group.Origin;
    }
    // /play tokens only name an episode and option (sources are picked on
    // click), so they can outlive the 24 h media URLs: a week.
    return this.proxy.signPayload(payload, PLAY_TOKEN_TTL_SECONDS);
  }

  playUrl({ base, ...args }) {
    return `${base || this.proxy.baseUrl()}/play/${this.playToken(args)}/index.m3u8`;
  }

  /** Header group carried by a direct /play token (null for proxied tokens). */
  static groupOf(payload) {
    if (!payload?.d) return null;
    const group = {};
    if (payload.r) group.Referer = payload.r;
    if (payload.o) group.Origin = payload.o;
    return group;
  }

  /**
   * Pick a working source and return its master playlist.
   *   absolute: child URLs point straight at the source (Direct route; the
   *             client's Stremio proxy adds the headers)
   *   otherwise: child URLs are signed /hls URLs under `base`
   * Concurrent calls for the same selection share one probe run.
   */
  async resolve(payload, { base, absolute = false, head = false } = {}) {
    const started = Date.now();
    try {
      const { text, direct } = await this._playlist(payload, { base, absolute });
      if (!head) this.stats?.selection({ option: payload.t, status: 200, ms: Date.now() - started,
        path: direct ? 'direct' : payload.d && absolute ? 'fallback' : payload.d ? 'directNoProxy' : 'proxied' });
      if (!head && payload.d && absolute && !direct) this.stats?.fallbackBodyBytes(Buffer.byteLength(text));
      return text;
    } catch (err) {
      if (head) throw err;
      const title = this.api.briefFor?.(payload.a)?.title;
      this.stats?.selection({ id: payload.a, episode: payload.e,
        title: typeof title === 'string' ? title : title?.english || title?.romaji || title?.native,
        option: payload.t, status: err.status || 502, ms: Date.now() - started });
      throw err;
    }
  }

  async _playlist(payload, { base, absolute }) {
    const started = Date.now();
    const { winner, direct } = await this._pick(payload, absolute);
    // A fallback is a Direct play whose own sources failed. A Direct entry
    // opened without Stremio's proxy headers (browser, external player) is
    // proxied by design and isn't counted as one.
    const fellBack = !!payload.d && absolute && !direct;
    if (fellBack && this.stats?.fallbackAllowed() === false) throw new ProxyError(404, 'No working Direct source; daily fallback cap reached');
    absolute = direct;
    // Original keeps only original-language audio, Dub only English, so a
    // player choosing audio by its own language preference can't pick wrong.
    let text = filterQuality(filterAudio(winner.text, audioMode(payload.t)), payload.q || 'auto');
    let cuts = cutRanges(winner.source.skip, payload.sk);
    const hasSubtitles = payload.s !== 'stremio' && winner.subs?.subtitles?.length;
    if (hasSubtitles && !/#EXT-X-STREAM-INF:/.test(text) && /#EXTINF:/.test(text)) {
      // A media-only source needs a master before it can expose renditions.
      this.proxy.rememberPlaylist(winner.finalUrl, text, winner.finalUrl, winner.source.headers);
      text = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\n${winner.finalUrl}\n`;
    }
    let cutProofs;
    if (cuts.length && /#EXT-X-STREAM-INF:/.test(text)) {
      const budget = Math.min(CUT_CHECK_TIMEOUT_MS, started + SELECTION_TIMEOUT_MS - Date.now());
      if (budget > 0) cutProofs = await this._alignedCuts(winner, text, cuts, payload.sk, budget);
      if (!cutProofs) cuts = [];
    }
    text = absolute && !cuts.length
      ? this.proxy.absolutizePlaylist(text, winner.finalUrl)
      : this.proxy.rewritePlaylist(text, winner.finalUrl, winner.source.headers, this.proxy.freshExpiry(), base, {
        cuts, direct: absolute, fallback: fellBack,
        cutProofs, provider: winner.source.provider, rendition: renditionKey(winner.source)
      });
    if (hasSubtitles) {
      // Subtitle tracks inside the playlist, for players that never see
      // Stremio's subtitle list (external players).
      const { filterSubtitleLanguages } = require('./playlist_tools');
      const tracks = filterSubtitleLanguages(winner.subs.subtitles, payload.sublangs)
        .map(sub => ({
          name: sub.label || sub.language || 'Subtitles',
          lang: String(sub.language || 'und').toLowerCase(),
          uri: this.proxy.subtitlePlaylistUrl(sub.file, winner.subs.headers, {
            fallback: fellBack,
            base: base || this.proxy.baseUrl(),
            durationSeconds: (() => {
              const { playlistDuration } = require('./playlist_tools');
              const variant = firstUri(filterQuality(winner.text, payload.q || 'auto'));
              const media = /#EXT-X-STREAM-INF:/.test(winner.text) && variant
                ? this.proxy._recallPlaylist(new URL(variant, winner.finalUrl).toString(), winner.source.headers)?.text
                : winner.text;
              const nominal = Number(payload.du) > 0 ? Number(payload.du) : 3 * 60 * 60;
              return playlistDuration(media || '') || Math.max(nominal * 1.25, nominal + 600);
            })(),
            ass: /\bASS\b/.test(sub.label || ''),
            pts: winner.pts
          })
        }));
      text = addSubtitleRenditions(text, tracks, { preserveOrder: Array.isArray(payload.sublangs) });
    }
    return { text, direct };
  }

  async _alignedCuts(winner, playlist, cuts, mode, budget) {
    winner.cutChecks ??= new Map();
    // Proofs stay valid for the winner's life: each child playlist is checked
    // against its proof again when served (409 if the source changed).
    winner.cutProofs ??= new Map();
    if (winner.cutProofs.has(mode)) return winner.cutProofs.get(mode);
    const signal = AbortSignal.timeout(budget);
    let work = winner.cutChecks.get(mode);
    if (!work) {
      if (this.activeCutChecks >= MAX_CUT_CHECKS) return null;
      this.activeCutChecks++;
      work = this.proxy.alignedCuts(playlist, winner.finalUrl, winner.source.headers, cuts, signal)
        .then((proofs) => {
          if (proofs) winner.cutProofs.set(mode, proofs);
          return proofs;
        })
        .finally(() => {
          winner.cutChecks.delete(mode);
          this.activeCutChecks--;
        });
      winner.cutChecks.set(mode, work);
    }
    return withDeadline(work, signal).catch(() => null);
  }

  /**
   * Start selecting in the background (when the stream list is shown), so
   * the click finds a fresh winner. Skipped when selection capacity is busy
   * or recent selections keep failing (upstream trouble).
   * @returns {Promise<object>|null} the selection, for quality tags
   */
  prewarm(payload) {
    const running = this.inflight.get(this._keyFor(payload));
    if (running) return running;
    if (this.activePrewarms >= MAX_PREWARMS || this.slots.active >= this.slots.max - 1) return null;
    if (this.failures.length >= 5 && this.failures.every(t => Date.now() - t < 2 * 60 * 1000)) return null;
    this.activePrewarms++;
    const work = this._select(payload).finally(() => { this.activePrewarms--; });
    work.catch(() => {});
    // Auto-skip: check the cuts now so the click doesn't wait for them.
    if (payload.sk) work.then(winner => this._warmCuts(winner, payload)).catch(() => {});
    // The stream list waits on this (within its own budget) so labels can show
    // the channel count; clicks share the selection above and never wait on it.
    return work.then(winner => this._fillChannels(winner, payload).then(() => winner));
  }

  /**
   * Channel count for the label when neither the master nor the probe's first
   * 4 KB had it: muxed segments often put the first audio frame after the
   * first keyframe, around 64-128 KB in. Reads at most CHANNEL_SCAN_BYTES of
   * the audio (or muxed video) segment, stops as soon as it knows, and never
   * throws. Updates the remembered winner in place.
   */
  async _fillChannels(winner, payload) {
    try {
      if (!winner || winner.audioChannels || winner.channelScan) return;
      winner.channelScan = true;
      const mode = audioMode(payload.t);
      const capped = filterQuality(filterAudio(winner.text, mode), payload.q || 'auto');
      if (/\d\.\d/.test(audioTags(capped))) return;
      const headers = winner.source.headers;
      let mediaUrl = winner.finalUrl, media = { text: winner.text, finalUrl: winner.finalUrl };
      if (/#EXT-X-STREAM-INF/.test(capped)) {
        const variant = firstUri(capped);
        if (!variant) return;
        const ref = defaultAudioUri(capped, variant) || variant;
        mediaUrl = new URL(ref, winner.finalUrl).toString();
        media = this.proxy._recallPlaylist(mediaUrl, headers);
        if (!media) return;
      }
      const first = firstUri(media.text);
      if (!first) return;
      const signal = AbortSignal.timeout(CHANNEL_SCAN_TIMEOUT_MS);
      const { res } = await this.proxy.fetchUpstream(new URL(first, media.finalUrl).toString(), headers, {
        signal, range: `bytes=0-${CHANNEL_SCAN_BYTES - 1}`
      });
      if (res.status !== 200 && res.status !== 206) { res.body?.cancel().catch(() => {}); return; }
      const reader = res.body.getReader();
      const chunks = []; let size = 0;
      try {
        while (size < CHANNEL_SCAN_BYTES) {
          const { done, value } = await withDeadline(reader.read(), signal);
          if (done) break;
          chunks.push(value); size += value.byteLength;
          const info = tsAudio(Buffer.concat(chunks).subarray(0, CHANNEL_SCAN_BYTES));
          if (info.audioChannels) {
            winner.audioChannels = info.audioChannels;
            if (!winner.audioCodec) winner.audioCodec = info.audioCodec;
            return;
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch (_) { /* labels are optional */ }
  }

  _warmCuts(winner, payload) {
    // Leave cut-check capacity to clicks (a full cap means playing without cuts).
    if (!winner?.text || this.activeCutChecks > 0) return;
    const cuts = cutRanges(winner.source.skip, payload.sk);
    const text = filterQuality(filterAudio(winner.text, audioMode(payload.t)), payload.q || 'auto');
    if (!cuts.length || !/#EXT-X-STREAM-INF:/.test(text)) return;
    this._alignedCuts(winner, text, cuts, payload.sk, CUT_CHECK_TIMEOUT_MS).catch(() => {});
  }

  /**
   * The winner for a play, and whether it may be served with absolute URLs.
   * Direct tokens restrict selection to their header group only when the
   * client's Stremio proxy will add those headers; when we proxy the play
   * ourselves, or the group has nothing working, any provider may serve it.
   */
  async _pick(payload, absolute) {
    const group = PlaybackService.groupOf(payload);
    if (!group) return { winner: await this._select(payload), direct: absolute };
    if (!absolute) {
      // A fresh winner from the group's prewarm is just as good proxied.
      const recent = this.choices.get(this._keyFor(payload));
      if (recent && this._eligible(recent, false) && this._isFresh(recent)) return { winner: recent, direct: false };
      return { winner: await this._select(ungrouped(payload)), direct: false };
    }
    // A group that just failed goes straight to the fallback for a minute
    // instead of probing its dead sources on every click.
    const groupFailed = `group|${this._keyFor(payload)}`;
    const deadline = AbortSignal.timeout(SELECTION_TIMEOUT_MS);
    let groupError = this.bad.get(groupFailed);
    if (!groupError) {
      try {
        const groupDeadline = AbortSignal.any([deadline, AbortSignal.timeout(DIRECT_GROUP_TIMEOUT_MS)]);
        const winner = await withDeadline(this._select(payload, groupDeadline), groupDeadline);
        return { winner, direct: winner.directSafe !== false };
      } catch (err) {
        if (err.status !== 404 && err.status !== 504) throw err;
        // Reading a cooldown must not extend it.
        groupError = err;
        this.bad.set(groupFailed, err, SOFT_BAD_TTL_MS);
      }
    }
    if (this.stats?.fallbackAllowed() === false) throw groupError;
    const winner = await withDeadline(this._select(ungrouped(payload), deadline), deadline);
    this.logger.debug('Direct group had no working source, serving a proxied playlist', {
      id: payload.a, episode: payload.e, option: payload.t, provider: winner.source?.provider
    });
    return { winner, direct: false };
  }

  _eligible(winner, grouped) {
    const excluded = grouped ? this.excludedProviders : this.health.excludedFor(this.excludedProviders);
    return !excluded.includes(winner.source.provider);
  }

  _isFresh(recent, now = Date.now()) {
    return now - recent.at < FRESH_CHOICE_MS &&
      (now - recent.sourcesAt < SOURCE_MAX_AGE_MS || now - (recent.verifiedAt || 0) < VERIFIED_CHOICE_MS) &&
      !this.health.renditionFailed(renditionKey(recent.source)) &&
      // A playlist or segment of this winner failed during playback since.
      !this.health.failedSince(recent.hosts || [], recent.healthSeq || 0);
  }

  /** Quality tags for a selection's winner, shaped like the served playlist. */
  static tagsFor(winner, payload) {
    if (!winner?.text) return null;
    const text = filterQuality(filterAudio(winner.text, audioMode(payload.t)), payload.q || 'auto');
    // Legacy audiotags stays master-only for existing custom templates.
    return { ...qualityTags(text), audioFormat: audioTags(text, winner) };
  }

  /** Optional label metadata: one master request, without probing media. */
  async formatInfo(playback, payload, signal) {
    const group = PlaybackService.groupOf(payload);
    const excluded = group ? this.excludedProviders : this.health.excludedFor(this.excludedProviders);
    const source = candidatesFor(flattenSources(playback, excluded), payload.t, payload.p)
      .find(source => !group || (source.url.startsWith('https://') && headersEqual(source.headers, group)));
    if (!source || signal.aborted) return null;
    let playlist = this.proxy._recallPlaylist(source.url, source.headers);
    if (!playlist) {
      playlist = await this.proxy.fetchPlaylist(source.url, source.headers, { signal });
      if (signal.aborted) return null;
      this.proxy.rememberPlaylist(source.url, playlist.text, playlist.finalUrl, source.headers);
    }
    const audio = await this._audioInfo(playlist.text, playlist.finalUrl, source.headers, { signal }, audioMode(payload.t), payload.q || 'auto');
    if (signal.aborted) return null;
    playlist = { ...playlist, ...audio };
    return { tags: PlaybackService.tagsFor(playlist, payload), provider: source.provider, skip: source.skip };
  }

  _keyFor({ a: id, e: episode, t: option, p: preferred, q: quality, ...rest }) {
    const group = PlaybackService.groupOf(rest);
    return `${id}|${episode}|${option}|${preferred || ''}|${quality || 'auto'}|${group ? JSON.stringify(group) : ''}`;
  }

  /** The remembered winner for a payload, if any (no probing). */
  peek(payload) {
    return this.choices.get(this._keyFor(payload)) || null;
  }

  _select(payload, deadline) {
    const { a: id, e: episode, t: option, p: preferred, q: quality = 'auto', ...rest } = payload;
    if (!OPTIONS[option]) return Promise.reject(new ProxyError(400, 'Unknown playback option'));
    const group = PlaybackService.groupOf(rest);
    const key = this._keyFor(payload);
    let work = this.inflight.get(key);
    if (!work) {
      work = this._resolve(key, id, episode, option, preferred, group, quality, deadline)
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, work);
    }
    return work;
  }

  async _resolve(key, id, episode, option, preferred, group, quality = 'auto', deadline = AbortSignal.timeout(SELECTION_TIMEOUT_MS)) {
    // A winner chosen moments ago (e.g. by prewarm) is served as-is, as long
    // as its source URLs are young enough not to have expired.
    let recent = this.choices.get(key);
    if (recent && !this._eligible(recent, !!group)) {
      this.choices.delete(key);
      recent = null;
    }
    if (recent && this._isFresh(recent)) return recent;

    const waitingSince = Date.now();
    await this.slots.acquire();
    const queueMs = Date.now() - waitingSince;
    const requirements = { ...OPTIONS[option], quality, audio: audioMode(option), direct: !!group };
    try {
      let lookup = null;
      const attempted = new Set();
      if (recent && (this.health.renditionFailed(renditionKey(recent.source)) ||
          this.health.failedSince(recent.hosts || [], recent.healthSeq || 0))) {
        // First-segment success cannot erase a later-segment refusal. Give
        // another rendition the next chance, even on a shared CDN host.
        this.health.excludeRendition(renditionKey(recent.source));
        this.choices.delete(key);
        recent = null;
      }
      if (recent) {
        // A late click: re-check the remembered winner end to end (a master
        // that still loads can sit on dead segments) instead of a full race.
        // Old source URLs may have expired, so ask Miruro in parallel.
        if (Date.now() - recent.sourcesAt >= SOURCE_MAX_AGE_MS) {
          lookup = this._lookup(id, episode, { now: true });
          lookup.catch(() => {});
        }
        attempted.add(sourceKey(recent.source, quality));
        const again = await this._race([recent.source], deadline, requirements, REPROBE_TIMEOUT_MS);
        if (again) return this._remember(key, { ...again, subs: recent.subs, verifiedAt: Date.now() }, recent.sourcesAt);
        // Only now is the old winner known dead.
        this.choices.delete(key);
      }

      // Direct tokens: Stremio's proxy only fetches https sources, and
      // providers stay env-excluded there (the client fetches the video).
      const sameGroup = s => !group || (headersEqual(s.headers, group) && s.url.startsWith('https://'));
      const excluded = group ? this.excludedProviders : this.health.excludedFor(this.excludedProviders);
      let lastFetchedAt = 0;
      let lastWasStale = false;
      let usedKept = false;
      for (const mode of [{ now: true }, { fresh: true }]) {
        if (deadline.aborted) break;
        // The 60 s copy was fetched seconds ago: refetching now would just repeat it.
        if (mode.fresh && !lastWasStale && Date.now() - lastFetchedAt < 10 * 1000) break;
        let playback;
        try {
          // The deadline covers the Miruro lookup too (queue + mirror retries).
          playback = await withDeadline(mode.now && lookup ? lookup : this._lookup(id, episode, mode), deadline);
        } catch (err) {
          // Miruro down at click time: the last answer for this episode is
          // usually still playable (source URLs outlive it).
          const kept = !deadline.aborted && !usedKept && this.keptPlayback.get(`${id}|${episode}`);
          if (!kept) throw err;
          usedKept = true;
          playback = { ...kept, __stale: true };
          this.logger.info('Miruro lookup failed, using the last known sources', { id, episode, error: err.message });
        }
        lastFetchedAt = playback?.__fetchedAt || Date.now();
        lastWasStale = !!playback?.__stale;
        if (lastWasStale) this.stats?.stalePlay();
        const subs = subtitlesForOption(playback, option, excluded);
        const allTiers = candidateTiers(flattenSources(playback, excluded).filter(sameGroup), option, preferred, this.health);
        const usable = (keep, allowFailedRenditions = false) => allTiers.map(tier => tier.filter(s =>
          !attempted.has(sourceKey(s, quality)) && !this.health.retryBlocked(s, renditionKey(s)) &&
          (allowFailedRenditions || !this.health.renditionFailed(renditionKey(s))) && keep(s))).filter(tier => tier.length);
        const notBad = s => !this.bad.get(sourceKey(s, quality));
        // Never bench everything: if all are benched, the marks are probably
        // our own blip, so probe anyway.
        let tiers = usable(s => notBad(s) && !this.health.sourceBenched(s));
        if (!tiers.length) tiers = usable(notBad);
        if (!tiers.length) tiers = usable(() => true);
        // Eligible sources may all fail or lack the requested audio. Give
        // withheld sources one last chance without repeating any attempts.
        const eligible = new Set(tiers.flat());
        tiers.push(...usable(s => !eligible.has(s)));
        // A failed rendition is the last resort only, after every alternative.
        // Do not turn a single-source episode into a guaranteed outage.
        tiers.push(...usable(s => this.health.renditionFailed(renditionKey(s)), true));
        for (const tier of tiers) {
          for (let i = 0; i < tier.length && !deadline.aborted; i += BATCH_SIZE) {
            const batch = tier.slice(i, i + BATCH_SIZE);
            batch.forEach(source => attempted.add(sourceKey(source, quality)));
            const winner = await this._race(batch, deadline, requirements);
            if (winner) {
              this.logger.info('Playback source selected', {
                id, episode, option, direct: !!group, track: winner.source.track, provider: winner.source.provider,
                server: winner.source.server, ms: winner.ms, queueMs
              });
              const matchingSubs = option === 'multi' && winner.source.track === 'dub' ? null
                : subtitleSet(playback, [winner.source.track], excluded, winner.source.provider);
              return this._remember(key, { ...winner, subs: matchingSubs || subs }, lastFetchedAt);
            }
          }
        }
      }
      if (option !== 'multi') {
        this.failures.push(Date.now());
        if (this.failures.length > 5) this.failures.shift();
      }
      throw new ProxyError(deadline.aborted ? 504 : 404, 'No working source for this episode right now');
    } finally {
      this.slots.release();
    }
  }

  /** Miruro /play lookup; a good answer is also kept for when Miruro fails. */
  async _lookup(id, episode, mode) {
    const playback = await this.api.getPlayback(id, episode, { ...mode, staleOk: true });
    if (Array.isArray(playback?.tracks) && playback.tracks.length) {
      const key = `${id}|${episode}`;
      const kept = this.keptPlayback.get(key);
      if (!kept || kept.__fetchedAt !== playback.__fetchedAt) this.keptPlayback.set(key, playback);
    }
    return playback;
  }

  _remember(key, winner, sourcesAt = Date.now()) {
    this.failures.length = 0;
    const entry = {
      source: winner.source, text: winner.text, finalUrl: winner.finalUrl, subs: winner.subs, pts: winner.pts ?? null,
      audioCodec: winner.audioCodec || '', audioChannels: winner.audioChannels || '',
      // Every host the probe touched, so a later /hls failure on any of them
      // stops this winner being reused without a check.
      hosts: winner.hosts || [hostOf(winner.source?.url)].filter(Boolean),
      directSafe: winner.directSafe, verifiedAt: winner.verifiedAt || 0,
      at: Date.now(), sourcesAt, ms: winner.ms, healthSeq: this.health.seq
    };
    this.choices.set(key, entry);
    return entry;
  }

  /** First source in the batch to deliver real media wins; the rest are cancelled. */
  async _race(batch, deadline, requirements = {}, timeoutMs = PROBE_TIMEOUT_MS) {
    const controller = new AbortController();
    const started = Date.now();
    const attempts = batch.map((source) => {
      // One deadline per probe covering headers and bodies, not just headers.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), ...(deadline ? [deadline] : [])]);
      return this._probe(source, signal, requirements, timeoutMs)
        .then((result) => {
          const ms = Date.now() - started;
          this._recordProbe(source, result, ms);
          return { ...result, source, ms };
        })
        .catch((err) => {
          if (!controller.signal.aborted && !deadline?.aborted && !(err instanceof IncompatibleSource)) {
            this._recordProbeFailure(source, err, requirements.quality);
            requirements.onFailure?.(err, source);
          }
          throw err;
        });
    });
    try {
      return await Promise.any(attempts);
    } catch (_) {
      return null;
    } finally {
      controller.abort();
    }
  }

  _recordProbe(source, result, ms) {
    try {
      for (const host of result.hosts || []) this.health.noteHost(`https://${host}/`, source.provider);
      this.health.recordSuccess({ provider: source.provider, url: source.url, ms });
    } catch (_) { /* health must never break selection */ }
  }

  _recordProbeFailure(source, err, quality) {
    let cls = null;
    try {
      cls = this.health.recordFailure({ provider: source.provider, rendition: renditionKey(source), url: err.failedUrl || source.url, error: err });
    } catch (_) { /* health must never break selection */ }
    // Hard refusals (and Retry-After) are remembered longer than timeouts.
    let ttl = cls === 'denied' || cls === 'notfound' ? BAD_TTL_MS : SOFT_BAD_TTL_MS;
    const retry = SourceHealth.retryAfterMs(err.retryAfter);
    if (cls === 'rate' && retry) ttl = Math.min(Math.max(ttl, retry), BAD_TTL_MS);
    this.bad.set(sourceKey(source, quality), true, ttl);
    this.logger.debug('Source probe failed', { provider: source.provider, server: source.server, failure: cls, error: err.message });
  }

  async _probe(source, signal, requirements = {}, timeoutMs = PROBE_TIMEOUT_MS) {
    let directSafe = true;
    const hosts = new Set([hostOf(source.url)]);
    const opts = { signal, timeoutMs, onUrl: url => {
      hosts.add(hostOf(url));
      if (!url.startsWith('https://')) directSafe = false;
    } };
    const playlist = async url => {
      const result = await this.proxy.fetchPlaylist(url, source.headers, opts).catch((err) => { throw atUrl(url, err); });
      hosts.add(hostOf(url));
      hosts.add(hostOf(result.finalUrl));
      const absolute = this.proxy.absolutizePlaylist(result.text, result.finalUrl);
      if (/^http:/im.test(absolute) || /URI="http:/i.test(absolute)) directSafe = false;
      return result;
    };
    const { text, finalUrl } = await playlist(source.url);
    hosts.add(hostOf(finalUrl));
    if (requirements.needsBothAudio && !hasOriginalAndEnglish(filterQuality(text, requirements.quality || 'auto'))) throw new IncompatibleSource('no multi-audio in this source');
    let mediaPlaylist = text;
    let mediaUrl = finalUrl;
    if (/#EXT-X-STREAM-INF/.test(text)) {
      // Probe a variant the player will actually get (after the quality cap).
      const capped = filterQuality(text, requirements.quality || 'auto');
      const variant = firstUri(capped);
      if (!variant) throw new Error('master playlist has no variants');
      const variantUrl = new URL(variant, finalUrl).toString();
      // The player asks for the audio rendition right after the variant and
      // it was the slowest request at start; fetch both now, in parallel. A
      // dead audio rendition also fails the probe.
      const audioRef = requirements.audio ? defaultAudioUri(filterAudio(capped, requirements.audio), variant) : null;
      const audioUrl = audioRef ? new URL(audioRef, finalUrl).toString() : null;
      const [media, audio] = await Promise.all([
        playlist(variantUrl),
        audioUrl && audioUrl !== variantUrl ? playlist(audioUrl) : null
      ]);
      ({ text: mediaPlaylist, finalUrl: mediaUrl } = media);
      hosts.add(hostOf(mediaUrl));
      // The player asks for these next; serve them from memory.
      this.proxy.rememberPlaylist(variantUrl, mediaPlaylist, mediaUrl, source.headers);
      if (audio) this.proxy.rememberPlaylist(audioUrl, audio.text, audio.finalUrl, source.headers);
      if (requirements.direct && directSafe) {
        // Every retained rendition must work over Stremio's HTTPS transport.
        const refs = [...new Set(playableRenditions(filterAudio(capped, requirements.audio)))];
        if (refs.length > 16) directSafe = false;
        else for (const ref of refs) {
          const url = new URL(ref, finalUrl).toString();
          if (url === variantUrl || url === audioUrl) continue;
          const child = await playlist(url);
          this.proxy.rememberPlaylist(url, child.text, child.finalUrl, source.headers);
        }
      }
    }
    const segment = firstUri(mediaPlaylist);
    if (!segment) throw Object.assign(new Error('media playlist has no segments'), { failure: 'media' });
    const segmentUrl = new URL(segment, mediaUrl).toString();
    hosts.add(hostOf(segmentUrl));
    // Sources with a separate audio rendition carry no audio in the video
    // segment; read the start of the audio segment alongside for the codec
    // and channel label. Best effort: it never fails the probe.
    const audioInfo = this._audioInfo(text, finalUrl, source.headers, { ...opts, signal }, requirements.audio, requirements.quality);
    const { res } = await this.proxy.fetchUpstream(segmentUrl, source.headers, {
      ...opts, range: `bytes=0-${PROBE_PREFIX_BYTES - 1}`
    }).catch((err) => { throw atUrl(segmentUrl, err); });
    if (res.status !== 200 && res.status !== 206) throw atUrl(segmentUrl, upstreamError(res));
    const media = await probeMedia(res.body, signal || AbortSignal.timeout(timeoutMs)).catch((err) => { throw atUrl(segmentUrl, err); });
    const audio = await audioInfo;
    return { text, finalUrl, ...media,
      audioCodec: media.audioCodec || audio.audioCodec || '', audioChannels: media.audioChannels || audio.audioChannels || '',
      directSafe, hosts: [...hosts].filter(Boolean) };
  }

  /**
   * Codec and channels from the first bytes of the default audio rendition's
   * first segment, only when the master doesn't already say both. Uses the
   * playlist memo, so the probe's prefetched audio playlist costs nothing.
   */
  async _audioInfo(master, masterUrl, headers, opts, audioMode = 'original', quality = 'auto') {
    try {
      if (!/#EXT-X-STREAM-INF/.test(master)) return {};
      const capped = filterQuality(filterAudio(master, audioMode), quality);
      const variant = firstUri(capped);
      const ref = variant ? defaultAudioUri(capped, variant) : null;
      if (!ref) return {};
      const known = audioTags(capped);
      if (/\d\.\d/.test(known) && /[A-Za-z]/.test(known)) return {};
      const audioUrl = new URL(ref, masterUrl).toString();
      const audio = this.proxy._recallPlaylist(audioUrl, headers) || await this.proxy.fetchPlaylist(audioUrl, headers, opts);
      const first = firstUri(audio.text);
      if (!first) return {};
      const { res } = await this.proxy.fetchUpstream(new URL(first, audio.finalUrl).toString(), headers, {
        ...opts, range: `bytes=0-${PROBE_PREFIX_BYTES - 1}`
      });
      if (res.status !== 200 && res.status !== 206) { res.body?.cancel().catch(() => {}); return {}; }
      const info = await probeMedia(res.body, opts.signal || AbortSignal.timeout(PROBE_TIMEOUT_MS));
      return { audioCodec: info.audioCodec, audioChannels: info.audioChannels };
    } catch (_) {
      return {};
    }
  }
}

/** Read a bounded prefix, including TS timestamps split across network chunks. */
async function probeMedia(body, signal) {
  if (!body) throw new Error('segment has no body');
  const reader = body.getReader();
  const prefix = Buffer.allocUnsafe(PROBE_PREFIX_BYTES);
  let size = 0;
  try {
    while (size < prefix.length) {
      signal.throwIfAborted();
      const { done, value } = await withDeadline(reader.read(), signal);
      if (done) break;
      const chunk = value.subarray(0, prefix.length - size);
      prefix.set(chunk, size);
      size += chunk.byteLength;
      const bytes = prefix.subarray(0, size);
      // Some CDNs mislabel valid media as images, so check the bytes instead of MIME.
      const start = bytes.subarray(0, 128).toString('utf8').trimStart().toLowerCase();
      if (/^(?:<!doctype\b|<html\b|<head\b|<body\b|<\?xml\b|\{\s*["}]|\[\s*[{\]"])/.test(start)) {
        // HTML is a block or challenge page; JSON is an API error.
        throw Object.assign(new Error('segment returned an error document'), { failure: looksLikeErrorPage(start) ? 'denied' : 'media' });
      }
    }
    if (!size) throw Object.assign(new Error('segment body empty'), { failure: 'media' });
    const bytes = prefix.subarray(0, size);
    return { pts: firstTsPts(bytes), ...tsAudio(bytes) };
  } finally {
    reader.cancel().catch(() => {});
  }
}

function firstUri(playlist) {
  return playlist.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
}

/**
 * Which options an episode offers, for the stream list.
 * @returns {{ option: string, sources: number, softSubs?: boolean }[]}
 */
function availableOptions(playback, excludedProviders = []) {
  const sources = flattenSources(playback, excludedProviders);
  const count = tracks => sources.filter(s => tracks.includes(s.track)).length;
  const soft = count(['ssub']);
  const hard = count(['sub']);
  const raw = count(['raw']);
  const dub = count(['dub']);
  const options = [];
  if (soft || hard || raw) options.push({ option: 'original', sources: soft + hard + raw, softSubs: soft > 0, hardSubs: hard > 0 });
  if (dub) options.push({ option: 'dub', sources: dub });
  // Candidate only: the click/prewarm decides whether a source carries both.
  if (dub && (soft || hard || raw)) options.push({ option: 'multi', sources: dub + soft + hard, candidate: true });
  return options;
}

module.exports = PlaybackService;
module.exports.flattenSources = flattenSources;
module.exports.candidatesFor = candidatesFor;
module.exports.candidateTiers = candidateTiers;
module.exports.Semaphore = Semaphore;
module.exports.pickHeaders = pickHeaders;
module.exports.headerGroups = headerGroups;
module.exports.headersEqual = headersEqual;
module.exports.availableOptions = availableOptions;
module.exports.softSubSubtitles = softSubSubtitles;
module.exports.subtitleSet = subtitleSet;
module.exports.subtitlesForOption = subtitlesForOption;
module.exports.subtitleHeaders = subtitleHeaders;
module.exports.OPTIONS = OPTIONS;
module.exports.PROVIDER_ORDER = PROVIDER_ORDER;
module.exports.useHealth = useHealth;

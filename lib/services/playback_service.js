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
 * The winner is remembered for a few minutes so player retries and the
 * variant-playlist request that follows are instant; a source that failed is
 * skipped for a while.
 */

const { ProxyError } = require('./hls_proxy');

const PROVIDER_ORDER = ['icarus', 'anikoto', 'aniwaves', 'kickassanime'];
const BATCH_SIZE = 4;
const PROBE_TIMEOUT_MS = 8000;
const CHOICE_TTL_MS = 10 * 60 * 1000;
const BAD_TTL_MS = 10 * 60 * 1000;
const SOFT_BAD_TTL_MS = 60 * 1000;
const SELECTION_TIMEOUT_MS = 40 * 1000;
const MAX_MEMO = 1000;
const MAX_CONCURRENT_SELECTIONS = 6;
const MAX_WAITING_SELECTIONS = 30;

const OPTIONS = {
  // Original audio with burned-in subtitles; falls back to soft-sub encodes,
  // then raw, which all carry the original audio.
  original: { tracks: ['sub', 'ssub', 'raw'] },
  // Original audio, subtitles delivered as selectable tracks.
  softsub: { tracks: ['ssub'] },
  dub: { tracks: ['dub'] }
};

function rank(list, value) {
  const i = list.indexOf(value);
  return i === -1 ? list.length : i;
}

function sourceKey(s) {
  return `${s.track}|${s.provider}|${s.server}|${s.url}`;
}

/** Only these upstream headers are forwarded, by probes and the proxy alike. */
function pickHeaders(headers = {}) {
  const out = {};
  if (typeof headers.Referer === 'string') out.Referer = headers.Referer;
  if (typeof headers.Origin === 'string') out.Origin = headers.Origin;
  return out;
}

/** Flatten /play into playable HLS sources. */
function flattenSources(playback, excludedProviders = []) {
  const sources = [];
  for (const track of playback?.tracks || []) {
    for (const provider of track.providers || []) {
      if (excludedProviders.includes(provider.provider)) continue;
      for (const server of provider.servers || []) {
        for (const stream of server.streams || []) {
          if (!stream?.url || (stream.format && stream.format !== 'hls')) continue;
          sources.push({
            track: track.track,
            provider: provider.provider,
            server: server.server,
            headers: pickHeaders(server.headers),
            url: stream.url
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
function candidateTiers(sources, option, preferredProvider) {
  const tracks = OPTIONS[option]?.tracks || [];
  const tiers = [];
  for (const track of tracks) {
    const inTrack = sources
      .filter(s => s.track === track)
      .sort((a, b) => rank(PROVIDER_ORDER, a.provider) - rank(PROVIDER_ORDER, b.provider));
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
 * Soft-sub subtitles for the stream list: from the preferred soft-sub
 * provider that has any. Its primary server's headers unlock the files.
 * @returns {{ provider: string, headers: object, subtitles: object[] } | null}
 */
function softSubSubtitles(playback, excludedProviders = []) {
  const providers = [];
  for (const track of playback?.tracks || []) {
    if (track.track !== 'ssub') continue;
    for (const provider of track.providers || []) {
      if (excludedProviders.includes(provider.provider)) continue;
      const subtitles = (provider.subtitles || []).filter(s => s?.file);
      const hasStreams = (provider.servers || []).some(s => (s.streams || []).length);
      if (subtitles.length && hasStreams) providers.push({ provider, subtitles });
    }
  }
  providers.sort((a, b) => rank(PROVIDER_ORDER, a.provider.provider) - rank(PROVIDER_ORDER, b.provider.provider));
  const best = providers[0];
  if (!best) return null;
  const primary = (best.provider.servers || []).find(s => s.headers?.Referer);
  return { provider: best.provider.provider, headers: subtitleHeaders(primary?.headers), subtitles: best.subtitles };
}

class BoundedMemo {
  constructor(ttlMs, max = MAX_MEMO) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.until < Date.now()) { this.map.delete(key); return undefined; }
    return hit.value;
  }
  set(key, value, ttlMs = this.ttlMs) {
    this.map.delete(key);
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(key, { value, until: Date.now() + ttlMs });
  }
  delete(key) { this.map.delete(key); }
}

/** Counting semaphore with a cap on waiters; excess waiters get a 503. */
class Semaphore {
  constructor(max, maxWaiting) {
    this.max = max;
    this.maxWaiting = maxWaiting;
    this.active = 0;
    this.waiting = [];
  }
  acquire() {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxWaiting) return Promise.reject(new ProxyError(503, 'Too many playback requests, try again'));
    return new Promise(resolve => this.waiting.push(resolve));
  }
  release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

class PlaybackService {
  /**
   * @param {object} deps - { api, proxy, logger, excludedProviders }
   */
  constructor({ api, proxy, logger, excludedProviders = [] }) {
    this.api = api;
    this.proxy = proxy;
    this.logger = logger;
    this.excludedProviders = excludedProviders;
    // Bounds concurrent source selections (each races up to BATCH_SIZE probes).
    this.slots = new Semaphore(MAX_CONCURRENT_SELECTIONS, MAX_WAITING_SELECTIONS);
    this.choices = new BoundedMemo(CHOICE_TTL_MS);
    this.bad = new BoundedMemo(BAD_TTL_MS);
    this.inflight = new Map();
  }

  /** Token for the /play route. */
  playToken({ id, episode, option, provider }) {
    const payload = { a: id, e: episode, t: option };
    if (provider) payload.p = provider;
    return this.proxy.signPayload(payload);
  }

  playUrl({ base, ...args }) {
    return `${base || this.proxy.baseUrl()}/play/${this.playToken(args)}/index.m3u8`;
  }

  /**
   * Pick a working source and return its rewritten master playlist.
   * Concurrent calls for the same episode/option share one selection.
   */
  async resolve({ a: id, e: episode, t: option, p: preferred }, base) {
    if (!OPTIONS[option]) throw new ProxyError(400, 'Unknown playback option');
    const key = `${id}|${episode}|${option}|${preferred || ''}`;
    let work = this.inflight.get(key);
    if (!work) {
      work = this._resolve(key, id, episode, option, preferred)
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, work);
    }
    const { source, text, finalUrl } = await work;
    return this.proxy.rewritePlaylist(text, finalUrl, source.headers, this.proxy.freshExpiry(), base);
  }

  /**
   * Direct route: rank working sources when the stream list is built, since
   * the player will fetch them itself (through Stremio's own header proxy).
   * Probes every candidate of the first tier that has any working source in
   * parallel and returns up to `count`, fastest first.
   * @returns {Promise<object[]>} sources
   */
  async rankDirect({ id, episode, option, preferred, count = 3, timeoutMs = 6000 }) {
    await this.slots.acquire();
    try {
      const playback = await this.api.getPlayback(id, episode, { now: true });
      const tiers = candidateTiers(flattenSources(playback, this.excludedProviders), option, preferred);
      for (const tier of tiers) {
        const batch = tier.slice(0, 8);
        const controller = new AbortController();
        const winners = [];
        await new Promise((resolve) => {
          let pending = batch.length;
          const timer = setTimeout(resolve, timeoutMs);
          const done = () => { clearTimeout(timer); resolve(); };
          if (!pending) done();
          for (const source of batch) {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
            this._probe(source, signal)
              .then(() => { winners.push(source); if (winners.length >= count) done(); })
              .catch(() => {})
              .finally(() => { pending -= 1; if (pending === 0) done(); });
          }
        });
        controller.abort();
        if (winners.length) return winners.slice(0, count);
      }
      return [];
    } finally {
      this.slots.release();
    }
  }

  async _resolve(key, id, episode, option, preferred) {
    await this.slots.acquire();
    const deadline = AbortSignal.timeout(SELECTION_TIMEOUT_MS);
    try {
      const remembered = this.choices.get(key);
      if (remembered) {
        // Re-probe end to end: a master that still loads can sit on dead segments.
        const again = await this._race([remembered], deadline);
        if (again) return again;
        this.choices.delete(key);
      }

      for (const mode of [{ now: true }, { fresh: true }]) {
        if (deadline.aborted) break;
        const playback = await this.api.getPlayback(id, episode, mode);
        const allTiers = candidateTiers(flattenSources(playback, this.excludedProviders), option, preferred);
        let tiers = allTiers
          .map(tier => tier.filter(s => !this.bad.get(sourceKey(s))))
          .filter(tier => tier.length);
        // If everything is marked bad, the marks are probably our own blip: probe anyway.
        if (!tiers.length) tiers = allTiers;
        for (const tier of tiers) {
          for (let i = 0; i < tier.length && !deadline.aborted; i += BATCH_SIZE) {
            const winner = await this._race(tier.slice(i, i + BATCH_SIZE), deadline);
            if (winner) {
              this.choices.set(key, winner.source);
              this.logger.info('Playback source selected', {
                id, episode, option, track: winner.source.track, provider: winner.source.provider,
                server: winner.source.server, ms: winner.ms
              });
              return winner;
            }
          }
        }
      }
      throw new ProxyError(deadline.aborted ? 504 : 404, 'No working source for this episode right now');
    } finally {
      this.slots.release();
    }
  }



  /** First source in the batch to deliver real media wins; the rest are cancelled. */
  async _race(batch, deadline) {
    const controller = new AbortController();
    const started = Date.now();
    const attempts = batch.map((source) => {
      // One deadline per probe covering headers and bodies, not just headers.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS), ...(deadline ? [deadline] : [])]);
      return this._probe(source, signal)
        .then(result => ({ ...result, source, ms: Date.now() - started }))
        .catch((err) => {
          if (!controller.signal.aborted) {
            // Hard upstream refusals are remembered longer than timeouts.
            const hard = /\b(403|404|410)\b/.test(err.message);
            this.bad.set(sourceKey(source), true, hard ? BAD_TTL_MS : SOFT_BAD_TTL_MS);
            this.logger.debug('Source probe failed', { provider: source.provider, server: source.server, error: err.message });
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

  async _probe(source, signal) {
    const opts = { signal, timeoutMs: PROBE_TIMEOUT_MS };
    const { text, finalUrl } = await this.proxy.fetchPlaylist(source.url, source.headers, opts);
    let mediaPlaylist = text;
    let mediaUrl = finalUrl;
    if (/#EXT-X-STREAM-INF/.test(text)) {
      const variant = firstUri(text);
      if (!variant) throw new Error('master playlist has no variants');
      mediaUrl = new URL(variant, finalUrl).toString();
      ({ text: mediaPlaylist, finalUrl: mediaUrl } = await this.proxy.fetchPlaylist(mediaUrl, source.headers, opts));
    }
    const segment = firstUri(mediaPlaylist);
    if (!segment) throw new Error('media playlist has no segments');
    const { res } = await this.proxy.fetchUpstream(new URL(segment, mediaUrl).toString(), source.headers, { ...opts, range: 'bytes=0-1023' });
    if (res.status !== 200 && res.status !== 206) {
      res.body?.cancel().catch(() => {});
      throw new Error(`segment ${res.status}`);
    }
    // Headers alone don't prove playback: require actual media bytes in time.
    await readFirstBytes(res.body, PROBE_TIMEOUT_MS);
    return { text, finalUrl };
  }
}

/** Resolve once at least one byte arrives; always cancels the rest. */
async function readFirstBytes(body, timeoutMs) {
  if (!body) throw new Error('segment has no body');
  const reader = body.getReader();
  let timer;
  try {
    const first = await Promise.race([
      reader.read(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('segment body timeout')), timeoutMs); })
    ]);
    if (first.done || !first.value?.byteLength) throw new Error('segment body empty');
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
}

function firstUri(playlist) {
  return playlist.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
}

/**
 * Which options an episode offers, for the stream list.
 * @returns {{ option: string, sources: number }[]}
 */
function availableOptions(playback, excludedProviders = []) {
  const sources = flattenSources(playback, excludedProviders);
  const count = tracks => sources.filter(s => tracks.includes(s.track)).length;
  const hard = count(['sub']);
  const soft = count(['ssub']);
  const dub = count(['dub']);
  const raw = count(['raw']);
  const options = [];
  // "Original" needs hard-subbed or raw encodes; soft-sub-only episodes get
  // just the "Original + Subs" entry.
  if (hard || raw) options.push({ option: 'original', sources: hard + soft + raw, hardSubs: hard > 0 });
  if (soft) options.push({ option: 'softsub', sources: soft });
  if (dub) options.push({ option: 'dub', sources: dub });
  return options;
}

module.exports = PlaybackService;
module.exports.flattenSources = flattenSources;
module.exports.candidatesFor = candidatesFor;
module.exports.candidateTiers = candidateTiers;
module.exports.Semaphore = Semaphore;
module.exports.pickHeaders = pickHeaders;
module.exports.availableOptions = availableOptions;
module.exports.softSubSubtitles = softSubSubtitles;
module.exports.subtitleHeaders = subtitleHeaders;
module.exports.OPTIONS = OPTIONS;

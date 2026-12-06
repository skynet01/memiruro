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
 * video flows from the source to the client.
 */

const { ProxyError } = require('./hls_proxy');
const BoundedMemo = require('./bounded_memo');
const { filterAudio, filterQuality, qualityTags, addSubtitleRenditions, firstTsPts, hasOriginalAndEnglish, normalizeLang } = require('./playlist_tools');

const PROVIDER_ORDER = ['icarus', 'anikoto', 'aniwaves', 'kickassanime'];
const BATCH_SIZE = 4;
const PROBE_TIMEOUT_MS = 8000;
const PROBE_PREFIX_BYTES = 4096;
const CHOICE_TTL_MS = 10 * 60 * 1000;
const BAD_TTL_MS = 10 * 60 * 1000;
const SOFT_BAD_TTL_MS = 60 * 1000;
const SELECTION_TIMEOUT_MS = 40 * 1000;
// A winner this recent is served without re-probing (fast start after prewarm).
const FRESH_CHOICE_MS = 60 * 1000;
const MAX_MEMO = 1000;
const WINNER_MEMO_BYTES = 16 * 1024 * 1024;
const MAX_CONCURRENT_SELECTIONS = 6;
const MAX_PREWARMS = 3;
const CUT_CHECK_TIMEOUT_MS = 1800;
const MAX_CUT_CHECKS = 2;
const WAITER_TIMEOUT_MS = 10 * 1000;
const PLAY_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
// Source URLs older than this may have expired (some providers: ~90 s).
const SOURCE_MAX_AGE_MS = 75 * 1000;
const MAX_WAITING_SELECTIONS = 30;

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

function rank(list, value) {
  const i = list.indexOf(value);
  return i === -1 ? list.length : i;
}

function sourceKey(s, quality = 'auto') {
  return `${s.track}|${s.provider}|${s.server}|${s.url}|${quality}`;
}

class IncompatibleSource extends Error {}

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

function subtitleSet(playback, tracks, excludedProviders = [], providerName) {
  const providers = [];
  for (const track of playback?.tracks || []) {
    if (!tracks.includes(track.track)) continue;
    for (const provider of track.providers || []) {
      if (excludedProviders.includes(provider.provider)) continue;
      if (providerName && provider.provider !== providerName) continue;
      const subtitles = (provider.subtitles || []).filter(s => s?.file);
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
 * subtitle timing match. Dub uses its own provider's files when it has any,
 * otherwise the soft-sub set (the player toggle still works).
 */
function subtitlesForOption(playback, option, excludedProviders = []) {
  if (option === 'dub') {
    const own = subtitleSet(playback, ['dub'], excludedProviders);
    if (own) return { ...own, prefer: own.provider };
    const borrowed = subtitleSet(playback, ['ssub'], excludedProviders);
    return borrowed ? { ...borrowed, prefer: null } : null;
  }
  const soft = subtitleSet(playback, ['ssub'], excludedProviders);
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
   * @param {object} deps - { api, proxy, logger, excludedProviders }
   */
  constructor({ api, proxy, logger, excludedProviders = [] }) {
    this.api = api;
    this.proxy = proxy;
    this.logger = logger;
    this.excludedProviders = excludedProviders;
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
  playToken({ id, episode, option, provider, group, quality, subs, duration, skip }) {
    const payload = { a: id, e: episode, t: option };
    if (provider) payload.p = provider;
    if (quality && quality !== 'auto') payload.q = quality;
    if (subs && subs !== 'both') payload.s = subs;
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
  async resolve(payload, { base, absolute = false } = {}) {
    const started = Date.now();
    const winner = await this._select(payload);
    // Original keeps only original-language audio, Dub only English, so a
    // player choosing audio by its own language preference can't pick wrong.
    let text = filterQuality(filterAudio(winner.text, audioMode(payload.t)), payload.q || 'auto');
    const skip = winner.source.skip || {};
    let cuts = (payload.sk === 'intro+outro' ? [skip.intro, skip.outro] : payload.sk === 'intro' ? [skip.intro] : []).filter(Boolean);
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
        cuts, direct: absolute, cutProofs
      });
    if (hasSubtitles) {
      // Subtitle tracks inside the playlist, for players that never see
      // Stremio's subtitle list (external players).
      const tracks = winner.subs.subtitles
        .map(sub => ({
          name: sub.label || sub.language || 'Subtitles',
          lang: String(sub.language || 'und').toLowerCase(),
          uri: this.proxy.subtitlePlaylistUrl(sub.file, winner.subs.headers, {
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
      text = addSubtitleRenditions(text, tracks);
    }
    return text;
  }

  async _alignedCuts(winner, playlist, cuts, mode, budget) {
    winner.cutChecks ??= new Map();
    const signal = AbortSignal.timeout(budget);
    let work = winner.cutChecks.get(mode);
    if (!work) {
      if (this.activeCutChecks >= MAX_CUT_CHECKS) return null;
      this.activeCutChecks++;
      work = this.proxy.alignedCuts(playlist, winner.finalUrl, winner.source.headers, cuts, signal)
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
    return work;
  }

  /** Quality tags for a selection's winner, shaped like the served playlist. */
  static tagsFor(winner, payload) {
    if (!winner?.text) return null;
    return qualityTags(filterQuality(filterAudio(winner.text, audioMode(payload.t)), payload.q || 'auto'));
  }

  _keyFor({ a: id, e: episode, t: option, p: preferred, q: quality, ...rest }) {
    const group = PlaybackService.groupOf(rest);
    return `${id}|${episode}|${option}|${preferred || ''}|${quality || 'auto'}|${group ? JSON.stringify(group) : ''}`;
  }

  /** The remembered winner for a payload, if any (no probing). */
  peek(payload) {
    return this.choices.get(this._keyFor(payload)) || null;
  }

  _select(payload) {
    const { a: id, e: episode, t: option, p: preferred, q: quality = 'auto', ...rest } = payload;
    if (!OPTIONS[option]) return Promise.reject(new ProxyError(400, 'Unknown playback option'));
    const group = PlaybackService.groupOf(rest);
    const key = this._keyFor(payload);
    let work = this.inflight.get(key);
    if (!work) {
      work = this._resolve(key, id, episode, option, preferred, group, quality)
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, work);
    }
    return work;
  }

  async _resolve(key, id, episode, option, preferred, group, quality = 'auto') {
    // A winner chosen moments ago (e.g. by prewarm) is served as-is, as long
    // as its source URLs are young enough not to have expired.
    const recent = this.choices.get(key);
    if (recent && Date.now() - recent.at < FRESH_CHOICE_MS && Date.now() - recent.sourcesAt < SOURCE_MAX_AGE_MS) return recent;

    const waitingSince = Date.now();
    const deadline = AbortSignal.timeout(SELECTION_TIMEOUT_MS);
    await this.slots.acquire();
    const queueMs = Date.now() - waitingSince;
    try {
      if (recent && Date.now() - recent.sourcesAt < SOURCE_MAX_AGE_MS) {
        // Older winner, URLs still young: re-probe end to end; a master that
        // still loads can sit on dead segments.
        const again = await this._race([recent.source], deadline, { ...OPTIONS[option], quality });
        if (again) return this._remember(key, { ...again, subs: recent.subs }, recent.sourcesAt);
      }
      this.choices.delete(key);

      // Direct tokens: Stremio's proxy only fetches https sources.
      const sameGroup = s => !group || (headersEqual(s.headers, group) && s.url.startsWith('https://'));
      let lastFetchedAt = 0;
      for (const mode of [{ now: true }, { fresh: true }]) {
        if (deadline.aborted) break;
        // The 60 s copy was fetched seconds ago: refetching now would just repeat it.
        if (mode.fresh && Date.now() - lastFetchedAt < 10 * 1000) break;
        // The deadline covers the Miruro lookup too (queue + mirror retries).
        const playback = await withDeadline(this.api.getPlayback(id, episode, mode), deadline);
        lastFetchedAt = playback?.__fetchedAt || Date.now();
        const subs = subtitlesForOption(playback, option, this.excludedProviders);
        const allTiers = candidateTiers(flattenSources(playback, this.excludedProviders).filter(sameGroup), option, preferred);
        let tiers = allTiers
          .map(tier => tier.filter(s => !this.bad.get(sourceKey(s, quality))))
          .filter(tier => tier.length);
        // If everything is marked bad, the marks are probably our own blip: probe anyway.
        if (!tiers.length) tiers = allTiers;
        for (const tier of tiers) {
          for (let i = 0; i < tier.length && !deadline.aborted; i += BATCH_SIZE) {
            const winner = await this._race(tier.slice(i, i + BATCH_SIZE), deadline, { ...OPTIONS[option], quality });
            if (winner) {
              this.logger.info('Playback source selected', {
                id, episode, option, direct: !!group, track: winner.source.track, provider: winner.source.provider,
                server: winner.source.server, ms: winner.ms, queueMs
              });
              const matchingSubs = subtitleSet(playback, [winner.source.track], this.excludedProviders, winner.source.provider);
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

  _remember(key, winner, sourcesAt = Date.now()) {
    this.failures.length = 0;
    const entry = {
      source: winner.source, text: winner.text, finalUrl: winner.finalUrl, subs: winner.subs, pts: winner.pts ?? null,
      at: Date.now(), sourcesAt, ms: winner.ms
    };
    this.choices.set(key, entry);
    return entry;
  }

  /** First source in the batch to deliver real media wins; the rest are cancelled. */
  async _race(batch, deadline, requirements = {}) {
    const controller = new AbortController();
    const started = Date.now();
    const attempts = batch.map((source) => {
      // One deadline per probe covering headers and bodies, not just headers.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS), ...(deadline ? [deadline] : [])]);
      return this._probe(source, signal, requirements)
        .then(result => ({ ...result, source, ms: Date.now() - started }))
        .catch((err) => {
          if (!controller.signal.aborted && !deadline?.aborted && !(err instanceof IncompatibleSource)) {
            // Hard upstream refusals are remembered longer than timeouts.
            const hard = /\b(403|404|410)\b/.test(err.message);
            this.bad.set(sourceKey(source, requirements.quality), true, hard ? BAD_TTL_MS : SOFT_BAD_TTL_MS);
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

  async _probe(source, signal, requirements = {}) {
    const opts = { signal, timeoutMs: PROBE_TIMEOUT_MS };
    const { text, finalUrl } = await this.proxy.fetchPlaylist(source.url, source.headers, opts);
    if (requirements.needsBothAudio && !hasOriginalAndEnglish(text)) throw new IncompatibleSource('no multi-audio in this source');
    let mediaPlaylist = text;
    let mediaUrl = finalUrl;
    if (/#EXT-X-STREAM-INF/.test(text)) {
      // Probe a variant the player will actually get (after the quality cap).
      const variant = firstUri(filterQuality(text, requirements.quality || 'auto'));
      if (!variant) throw new Error('master playlist has no variants');
      mediaUrl = new URL(variant, finalUrl).toString();
      const variantUrl = mediaUrl;
      ({ text: mediaPlaylist, finalUrl: mediaUrl } = await this.proxy.fetchPlaylist(mediaUrl, source.headers, opts));
      // The player asks for this variant next; serve it from memory.
      this.proxy.rememberPlaylist(variantUrl, mediaPlaylist, mediaUrl, source.headers);
    }
    const segment = firstUri(mediaPlaylist);
    if (!segment) throw new Error('media playlist has no segments');
    const { res } = await this.proxy.fetchUpstream(new URL(segment, mediaUrl).toString(), source.headers, {
      ...opts, range: `bytes=0-${PROBE_PREFIX_BYTES - 1}`
    });
    if (res.status !== 200 && res.status !== 206) {
      res.body?.cancel().catch(() => {});
      throw new Error(`segment ${res.status}`);
    }
    const pts = await probeMedia(res.body, signal || AbortSignal.timeout(PROBE_TIMEOUT_MS));
    return { text, finalUrl, pts };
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
        throw new Error('segment returned an error document');
      }
      const pts = firstTsPts(bytes);
      if (pts !== null) return pts;
    }
    if (!size) throw new Error('segment body empty');
    return null;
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

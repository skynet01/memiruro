/**
 * Miruro catalog API client.
 *
 * Talks to the same /api/v1 endpoints the miruro.tv web app uses. The API is
 * strict: it rejects ("Unsupported catalog request.") any query shape or page
 * size the website itself does not send, and it sits behind Cloudflare, which
 * only lets HTTP/2 clients with browser-like fetch metadata through.
 *
 * Mirrors: the official mirrors on status.miruro.com share one backend. They
 * are ranked by measured latency (a tiny /health probe every few minutes plus
 * real request timings); a mirror that errors, times out or gets blocked
 * cools down, and when every mirror is cooling down one shared recovery
 * attempt goes out; requests arriving meanwhile wait for it instead of failing.
 *
 * Load: every call goes through a bounded politeness queue (limited
 * concurrency, a minimum gap between starts, a cap on waiting work) and every
 * result is cached by the callers below.
 */

const http2 = require('http2');
const zlib = require('zlib');
const { promisify } = require('util');
const { cacheWrap, cacheSet, cacheGet } = require('../cache');

const gunzip = promisify(zlib.gunzip);

const BROWSER_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"'
};

const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const SYNC_GUNZIP_LIMIT = 256 * 1024;
const RECOVERY_INTERVAL_MS = 15000;
// Anime briefs kept in process (about 200 bytes each).
const MAX_BRIEFS = 5000;
const FINAL_STATUSES = new Set(['FINISHED', 'CANCELLED']);

/** Episodes with sources, per the record's counts (same rule as the meta transformer). */
function availableCount(anime) {
  const counts = anime?.episode_counts || {};
  return Math.max(0, counts.sub || 0, counts.dub || 0, counts.raw || 0);
}

/**
 * Cache lifetime (seconds) for an anime record. Finished titles barely
 * change. Airing ones are kept until their next episode airs (capped), and
 * only briefly around air time or while the last aired episode has no
 * sources yet, so a new episode shows up within minutes, not hours.
 */
function animeTtlSeconds(anime, ttl, now = Date.now()) {
  if (FINAL_STATUSES.has(anime?.status)) return ttl.metaFinished;
  const next = anime?.next_airing;
  const airAt = next?.air_at != null ? Date.parse(next.air_at) : NaN;
  if (!Number.isFinite(airAt)) return ttl.metaAiring;
  const lagging = Number.isSafeInteger(next.episode_number) && next.episode_number - 1 > availableCount(anime);
  const untilAir = Math.floor((airAt - now) / 1000);
  if (lagging || untilAir <= ttl.metaAiring) return ttl.metaAiringSoon;
  return Math.min(untilAir, ttl.metaAiringMax);
}

/** Seconds left of a value cached at `fetchedAt` for `ttlSeconds` (floor 60), or the full TTL when unknown. */
function remainingSeconds(fetchedAt, ttlSeconds, now = Date.now()) {
  if (!Number.isFinite(fetchedAt)) return ttlSeconds;
  return Math.max(60, Math.min(ttlSeconds, Math.floor((fetchedAt + ttlSeconds * 1000 - now) / 1000)));
}

class MiruroApiError extends Error {
  constructor(status, detail, retryAfterSeconds) {
    super(`Miruro API ${status}: ${detail}`);
    this.name = 'MiruroApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// ============================================================================
// HTTP/2 transport
// ============================================================================

const sessions = new Map();

function getSession(origin) {
  let session = sessions.get(origin);
  if (session && !session.closed && !session.destroyed) return session;
  session = http2.connect(origin);
  // Pings don't reset this idle timer, so it must outlast quiet spells:
  // a closed session costs the next click a new TCP and TLS handshake.
  session.setTimeout(15 * 60 * 1000, () => session.close());
  // The ping keeps NAT and Cloudflare from dropping the idle connection, and
  // an unanswered one retires a dead session without treating a slow
  // individual response as a connection failure.
  let pingDeadline;
  const ping = setInterval(() => {
    if (session.closed || session.destroyed) return;
    pingDeadline = setTimeout(() => session.destroy(), 8000);
    pingDeadline.unref();
    session.ping(() => clearTimeout(pingDeadline));
  }, 45000);
  ping.unref();
  const forget = () => {
    clearInterval(ping);
    clearTimeout(pingDeadline);
    if (sessions.get(origin) === session) sessions.delete(origin);
  };
  session.on('close', forget);
  session.on('goaway', forget);
  session.on('error', forget);
  session.unref();
  sessions.set(origin, session);
  return session;
}

/**
 * Minimal HTTP/2 GET. Settles exactly once; rejects on timeout, reset,
 * truncated bodies and bodies over maxBytes.
 * @returns {Promise<{ status: number, headers: object, body: Buffer }>}
 */
function http2Get(url, { headers = {}, timeoutMs = 20000, maxBytes = MAX_WIRE_BYTES } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        if (req && !req.closed) req.close(http2.constants.NGHTTP2_CANCEL);
        reject(err);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => {
      // This deadline belongs to one stream. The session can still be
      // delivering other requests, or the pool can already have replaced it.
      finish(new Error(`HTTP/2 timeout after ${timeoutMs}ms (${target.pathname})`));
    }, timeoutMs);

    try {
      req = getSession(target.origin).request({
        ':method': 'GET',
        ':path': target.pathname + target.search,
        ...headers
      });
    } catch (err) {
      finish(err);
      return;
    }

    const chunks = [];
    let size = 0;
    let responseHeaders = null;
    let ended = false;
    req.on('response', (h) => { responseHeaders = h; });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish(new Error(`HTTP/2 body over ${maxBytes} bytes (${target.pathname})`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { ended = true; });
    req.on('close', () => {
      if (!responseHeaders) return finish(new Error(`HTTP/2 stream closed without response (${target.pathname})`));
      if (!ended || req.rstCode !== http2.constants.NGHTTP2_NO_ERROR) {
        return finish(new Error(`HTTP/2 stream reset (code ${req.rstCode}) (${target.pathname})`));
      }
      const declared = Number(responseHeaders['content-length']);
      if (Number.isFinite(declared) && declared !== size) {
        return finish(new Error(`HTTP/2 body truncated (${size}/${declared} bytes) (${target.pathname})`));
      }
      finish(null, { status: Number(responseHeaders[':status']) || 0, headers: responseHeaders, body: Buffer.concat(chunks) });
    });
    req.on('error', err => finish(err));
    req.end();
  });
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * How to react to a failed request:
 *   mirror - network error, timeout or Cloudflare block: try the next mirror
 *   retry  - transient app error (429/5xx): back off and retry the same mirror
 *   fatal  - our request is wrong (400/404 ...) or unparseable: give up now
 */
function classifyError(err) {
  if (err instanceof MiruroApiError) {
    if (err.mirrorBlocked) return 'mirror';
    if (err.overloaded) return 'fatal';
    if (err.status === 429 || err.status >= 500) return 'retry';
    return 'fatal';
  }
  if (err.code === 'ERR_BUFFER_TOO_LARGE') return 'fatal';
  // Routine connection churn (server GOAWAY, refused stream): retry on a new session.
  if (err.code === 'ERR_HTTP2_GOAWAY_SESSION' || err.code === 'ERR_HTTP2_INVALID_SESSION' ||
      /REFUSED_STREAM|GOAWAY/i.test(err.message)) return 'retry';
  // Truncated or corrupt payloads are usually transient: retry, don't fail over.
  if (err instanceof SyntaxError || /^Z_/.test(err.code || '')) return 'retry';
  return 'mirror';
}

function validEnvelope(path, data) {
  if (/\/episodes\/[^/]+\/play$/.test(path)) return Array.isArray(data?.tracks);
  if (/^\/api\/v1\/anime(?:\/trending)?$/.test(path) || /\/(episodes|characters)$/.test(path)) return Array.isArray(data?.data);
  if (/^\/api\/v1\/anime\/[^/]+$/.test(path)) return !!data?.id;
  return true;
}

/** Only query shapes sent by this addon are contract signals on HTTP 400. */
function whitelistedQuery(relative) {
  const [path, query] = relative.split('?');
  const params = new URLSearchParams(query);
  const only = keys => [...params.keys()].every(key => keys.includes(key));
  if (path === '/api/v1/anime/trending') {
    return only(['season', 'season_year', 'limit']) && params.get('limit') === '200' && params.has('season') && params.has('season_year');
  }
  if (path === '/api/v1/anime') {
    if (params.has('anilist_id_in') || params.has('mal_id_in')) return params.get('limit') === '100' && only(['anilist_id_in', 'mal_id_in', 'limit']);
    return params.get('limit') === '15' && only(['limit', 'cursor', 'sort', 'q', 'is_adult', 'genre_all', 'status', 'format', 'tracks_in', 'season', 'season_year']);
  }
  if (/^\/api\/v1\/anime\/[^/]+\/episodes$/.test(path)) return params.get('limit') === '10000' && only(['limit']);
  return /^\/api\/v1\/anime\/[^/]+(?:\/characters|\/episodes\/[^/]+\/play)?$/.test(path) && ![...params].length;
}

/** XOR with the key, gunzip (size-capped, off the event loop), parse JSON. */
async function decodePayload(buffer, key) {
  const k = Buffer.from(key);
  const out = Buffer.allocUnsafe(buffer.length);
  for (let i = 0; i < buffer.length; i++) out[i] = buffer[i] ^ k[i % k.length];
  // Small payloads (nearly all) decode synchronously in well under 1 ms;
  // the thread pool is kept for large ones, so DNS lookups never queue behind it.
  const json = out.length <= SYNC_GUNZIP_LIMIT
    ? zlib.gunzipSync(out, { maxOutputLength: MAX_DECODED_BYTES })
    : await gunzip(out, { maxOutputLength: MAX_DECODED_BYTES });
  return JSON.parse(json.toString('utf8'));
}

/**
 * Serialise query params in insertion order, skipping undefined/null/''.
 * Arrays are comma-joined, matching the web app.
 */
function buildQuery(params = {}) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    qs.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  return qs.toString();
}

/**
 * Bounded-concurrency queue with two lanes and a rate budget.
 *   - 'high' (playback, stream lists) always starts before 'low' (catalogs,
 *     search, metadata) and has its own waiting cap, so crawling the
 *     catalogs can't delay or fail a click.
 *   - Starts are rate-limited by a token bucket: a short burst (2) goes out
 *     immediately, sustained traffic is spaced by minIntervalMs.
 *   - Waiting work expires after maxWaitMs instead of being sent late.
 *   - reservedHigh slots only ever run high-lane work, so stalled low-lane
 *     calls can't hold every slot while a click waits.
 */
class PoliteQueue {
  constructor({ maxConcurrent, minIntervalMs, maxWaiting = 200, maxWaitMs = 30000, burst = 2, maxWaitingHigh = 50, reservedHigh = 0 }) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.reservedHigh = Math.max(0, Math.min(reservedHigh, this.maxConcurrent - 1));
    this.lowActive = 0;
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.maxWaiting = maxWaiting;
    this.maxWaitingHigh = maxWaitingHigh;
    this.maxWaitMs = maxWaitMs;
    this.burst = Math.max(1, burst);
    this.tokens = this.burst;
    this.lastRefill = Date.now();
    this.active = 0;
    this.lanes = { high: [], low: [] };
    this.timer = null;
  }

  get waiting() {
    return [...this.lanes.high, ...this.lanes.low];
  }

  run(task, { priority = 'low' } = {}) {
    const lane = priority === 'high' ? 'high' : 'low';
    const cap = lane === 'high' ? this.maxWaitingHigh : this.maxWaiting;
    if (this.lanes[lane].length >= cap) {
      const err = new MiruroApiError(503, 'addon upstream queue full');
      err.overloaded = true;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const entry = { task, resolve, reject };
      // Expire while still waiting, not only when a slot frees up.
      entry.timer = setTimeout(() => {
        const queue = this.lanes[lane];
        const index = queue.indexOf(entry);
        if (index === -1) return;
        queue.splice(index, 1);
        const err = new MiruroApiError(503, 'waited too long in addon upstream queue');
        err.overloaded = true;
        reject(err);
      }, this.maxWaitMs);
      entry.timer.unref?.();
      this.lanes[lane].push(entry);
      this._drain();
    });
  }

  _refill() {
    if (!this.minIntervalMs) { this.tokens = this.burst; return; }
    const now = Date.now();
    const earned = (now - this.lastRefill) / this.minIntervalMs;
    if (earned > 0) {
      this.tokens = Math.min(this.burst, this.tokens + earned);
      this.lastRefill = now;
    }
  }

  /** Lane allowed to start next, or null. */
  _nextLane() {
    if (this.active >= this.maxConcurrent) return null;
    if (this.lanes.high.length) return 'high';
    if (this.lanes.low.length && this.lowActive < this.maxConcurrent - this.reservedHigh) return 'low';
    return null;
  }

  _drain() {
    if (this.timer) return;
    while (this._nextLane()) {
      this._refill();
      if (this.tokens < 1) {
        const wait = Math.ceil((1 - this.tokens) * this.minIntervalMs);
        this.timer = setTimeout(() => {
          this.timer = null;
          this._drain();
        }, wait);
        return;
      }
      const lane = this._nextLane();
      const entry = this.lanes[lane].shift();
      clearTimeout(entry.timer);
      this.tokens -= 1;
      this.active++;
      if (lane === 'low') this.lowActive++;
      Promise.resolve()
        .then(entry.task)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.active--;
          if (lane === 'low') this.lowActive--;
          this._drain();
        });
    }
  }
}

// ============================================================================
// Client
// ============================================================================

class MiruroApiClient {
  /**
   * @param {object} config - lib/config
   * @param {object} logger
   * @param {object} [deps] - { fetch, sleep, cacheWrap, cacheGet, cacheSet } for tests
   */
  constructor(config, logger, deps = {}) {
    this.config = config;
    this.api = config.api;
    this.logger = logger;
    this.stats = deps.stats;
    this.index = deps.index;
    this.fetch = deps.fetch || http2Get;
    this.sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    this.cache = deps.cacheWrap || cacheWrap;
    this.cacheGet = deps.cacheGet || cacheGet;
    this.cacheSet = deps.cacheSet || cacheSet;
    this.briefs = new Map();
    this.recovery = null;
    this.mirrorDownUntil = new Map();
    this.mirrorLatency = new Map();
    this.lastSuccess = new Map();
    this.mirrorStrikes = new Map();
    this.recoveryInFlight = false;
    this.lastRecoveryAt = 0;
    this.failures = new Map();
    this.queue = new PoliteQueue({
      maxConcurrent: this.api.maxConcurrent,
      minIntervalMs: this.api.minIntervalMs,
      maxWaiting: this.api.maxWaiting,
      maxWaitMs: this.api.timeoutMs,
      burst: 2,
      reservedHigh: this.api.reservedHighSlots || 0
    });
  }

  // ==========================================================================
  // Mirror ranking
  // ==========================================================================

  /** Probe every mirror's /health (tiny JSON) and record latency. */
  async probeMirrors() {
    await Promise.all(this.api.mirrors.map(async (mirror) => {
      const started = Date.now();
      try {
        const res = await this.fetch(`${mirror}/health`, {
          headers: { ...BROWSER_HEADERS, referer: `${mirror}/` },
          timeoutMs: 8000,
          maxBytes: 64 * 1024
        });
        if (res.status !== 200) throw new Error(`health ${res.status}`);
        this._recordLatency(mirror, Date.now() - started);
        this.mirrorDownUntil.delete(mirror);
      } catch (err) {
        // /health can fail (or be challenged) while the API works, and one
        // failed round (say, at boot before the network is up) must not cool
        // every mirror. Only cool a mirror real traffic has also failed on
        // recently; otherwise just rank it behind the others.
        const strikes = this.mirrorStrikes.get(mirror);
        const realFailures = !!strikes && Date.now() - strikes.last < 2 * 60 * 1000;
        if (realFailures) this.mirrorDownUntil.set(mirror, Date.now() + this.api.mirrorCooldownMs);
        else this._recordLatency(mirror, 8000);
        this.logger.warn('Mirror health probe failed', { mirror, error: err.message, cooledDown: realFailures });
      }
    }));
    this.logger.info('Mirror ranking', { order: this._rankedHealthy().map(m => `${m} ${this.mirrorLatency.get(m) ?? '?'}ms`) });
    this._reportCooling();
  }

  /** Re-probe periodically. The timer does not keep the process alive. */
  startMirrorProbes(intervalMs = this.api.mirrorProbeIntervalMs) {
    this.probeMirrors().catch(() => {});
    const timer = setInterval(() => this.probeMirrors().catch(() => {}), intervalMs);
    timer.unref();
    return timer;
  }

  _recordLatency(mirror, ms) {
    const previous = this.mirrorLatency.get(mirror);
    this.mirrorLatency.set(mirror, previous == null ? ms : Math.round(previous * 0.7 + ms * 0.3));
  }

  /** Healthy mirrors, fastest first (unmeasured ones after measured, in configured order). Pure. */
  _rankedHealthy(now = Date.now()) {
    return this.api.mirrors
      .map((mirror, index) => ({ mirror, index, latency: this.mirrorLatency.get(mirror) }))
      .filter(({ mirror }) => !(this.mirrorDownUntil.get(mirror) > now))
      .sort((a, b) => (a.latency ?? Infinity) - (b.latency ?? Infinity) || a.index - b.index)
      .map(({ mirror }) => mirror);
  }

  /**
   * Mirrors to try for one request. When every mirror is cooling down, one
   * shared recovery attempt is allowed at a time (at most every
   * RECOVERY_INTERVAL_MS); see request() for the requests that wait on it.
   * @returns {{ mirrors: string[], lease: boolean }}
   */
  _claimMirrors() {
    this._reportCooling();
    const now = Date.now();
    const healthy = this._rankedHealthy(now);
    if (healthy.length) return { mirrors: healthy, lease: false };
    if (this.recoveryInFlight || now - this.lastRecoveryAt < RECOVERY_INTERVAL_MS) return { mirrors: [], lease: false };
    const soonest = [...this.api.mirrors].sort((a, b) => this.mirrorDownUntil.get(a) - this.mirrorDownUntil.get(b))[0];
    if (!soonest) return { mirrors: [], lease: false };
    this.lastRecoveryAt = now;
    this.recoveryInFlight = true;
    return { mirrors: [soonest], lease: true };
  }

  // ==========================================================================
  // Raw request
  // ==========================================================================

  /** GET /api/<path>?<params> across mirrors, decoded. */
  async request(path, params, { priority = 'low' } = {}) {
    const query = buildQuery(params);
    const relative = `/api/${path.replace(/^\/+/, '')}${query ? `?${query}` : ''}`;

    // Recently failed requests fail fast instead of re-hitting upstream.
    const remembered = this.failures.get(relative);
    if (remembered && remembered.until > Date.now()) throw remembered.error;

    let { mirrors, lease } = this._claimMirrors();
    if (!mirrors.length && this.recovery) {
      // A burst arriving while every mirror cools down waits for the one
      // recovery attempt, then uses the recovered mirror (or fails).
      await this._waitForRecovery();
      ({ mirrors, lease } = this._claimMirrors());
    }
    const attempt = this._requestVia(mirrors, relative, path, priority);
    if (lease) {
      const settle = () => {
        this.recoveryInFlight = false;
        this.recovery = null;
      };
      this.recovery = attempt.then(settle, settle);
    }
    return attempt;
  }

  _waitForRecovery() {
    let timer;
    return Promise.race([
      this.recovery,
      new Promise((resolve) => { timer = setTimeout(resolve, this.api.timeoutMs); timer.unref?.(); })
    ]).finally(() => clearTimeout(timer));
  }

  async _requestVia(mirrors, relative, path, priority = 'low') {
    if (!mirrors.length) {
      // All mirrors cooling down and a recovery attempt is pending: fail fast,
      // and don't remember this as a per-query failure.
      const err = new MiruroApiError(503, 'all Miruro mirrors are cooling down');
      err.overloaded = true;
      throw err;
    }
    // /play answers 502 when an episode has no sources (e.g. not aired yet):
    // one quick retry, not the full backoff ladder.
    const isPlay = /\/play$/.test(path);
    const maxRetries = isPlay ? Math.min(1, this.api.maxRetries) : this.api.maxRetries;
    let lastError;
    let mirrorHops = 0;
    for (const mirror of mirrors) {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const result = await this.queue.run(() => this._fetchOnce(mirror, relative), { priority });
          this.mirrorDownUntil.delete(mirror);
          this.mirrorStrikes.delete(mirror);
          this.lastSuccess.set(mirror, Date.now());
          this.failures.delete(relative);
          this._reportCooling();
          return result;
        } catch (err) {
          lastError = err;
          const kind = classifyError(err);
          if (err.overloaded) throw err; // our own backpressure: don't remember or fail over
          if (err instanceof MiruroApiError && !err.mirrorBlocked) {
            // Any answer that isn't a Cloudflare block (a 404, a JSON 502 for an
            // episode without sources) proves the mirror is reachable.
            this.mirrorDownUntil.delete(mirror);
            this.mirrorStrikes.delete(mirror);
            this._reportCooling();
          }
          if (kind === 'mirror') {
            this._strike(mirror, err);
            this.logger.warn('Miruro mirror failed, trying next', { mirror, path, error: err.message });
            // A Cloudflare block is about the mirror; a timeout or reset is
            // often about this one endpoint. Try one other mirror, not all.
            mirrorHops++;
            if (!err.mirrorBlocked && mirrorHops >= 2) {
              this._rememberFailure(relative, err);
              throw err;
            }
            break;
          }
          if (kind === 'fatal' || attempt >= maxRetries) {
            this._rememberFailure(relative, err);
            throw err;
          }
          const retryAfterMs = err.retryAfterSeconds != null ? err.retryAfterSeconds * 1000 : null;
          if (retryAfterMs != null && retryAfterMs > 10000) {
            this._rememberFailure(relative, err);
            throw err;
          }
          const backoff = retryAfterMs ?? (isPlay ? 300 : 500 * 2 ** attempt + Math.floor(Math.random() * 250));
          this.logger.warn('Miruro request failed, retrying', { path, attempt: attempt + 1, error: err.message, backoffMs: backoff });
          await this.sleep(backoff);
        }
      }
    }
    lastError = lastError || new MiruroApiError(503, 'no mirrors available');
    this._rememberFailure(relative, lastError);
    throw lastError;
  }

  /**
   * Count a mirror-level failure. A Cloudflare block cools the mirror down
   * at once; timeouts and resets only after 3 within two minutes with no
   * success in between, so one hanging endpoint can't take every mirror
   * out of rotation.
   */
  _strike(mirror, err) {
    const now = Date.now();
    const prev = this.mirrorStrikes.get(mirror);
    const strikes = prev && now - prev.last < 2 * 60 * 1000 ? prev.count + 1 : 1;
    this.mirrorStrikes.set(mirror, { count: strikes, last: now });
    if (err.mirrorBlocked || strikes >= 3) {
      this.mirrorDownUntil.set(mirror, now + this.api.mirrorCooldownMs);
    }
    this._reportCooling();
  }

  _reportCooling() {
    const until = this.api.mirrors.length && !this._rankedHealthy().length
      ? Math.min(...this.api.mirrors.map(mirror => this.mirrorDownUntil.get(mirror))) : 0;
    this.stats?.apiCooling(until);
  }


  _rememberFailure(relative, error) {
    if (this.failures.size >= 1000) {
      const now = Date.now();
      for (const [key, value] of this.failures) if (value.until <= now) this.failures.delete(key);
      if (this.failures.size >= 1000) this.failures.clear();
    }
    this.failures.set(relative, { error, until: Date.now() + this.api.failureCacheMs });
  }

  async _fetchOnce(mirror, relative) {
    let outcome = 'networkErrors';
    let contentMiss = false;
    try {
      const started = Date.now();
      const res = await this.fetch(`${mirror}${relative}`, {
        headers: { ...BROWSER_HEADERS, referer: `${mirror}/` },
        timeoutMs: this.api.timeoutMs
      });
      const contentType = String(res.headers['content-type'] || '').split(';')[0].trim();
      const body = res.body;
      // Wire time only (excludes time spent waiting in our own queue).
      if (res.status > 0 && res.status < 500) this._recordLatency(mirror, Date.now() - started);
      this.logger.debug(`miruro GET ${mirror}${relative} -> ${res.status} (${Date.now() - started}ms)`);

      // A challenge may use HTTP 200, and a plain JSON 403 still blocks a mirror.
      const challenge = res.status === 403 || res.headers['cf-mitigated'] === 'challenge' ||
        (!contentType.includes('json') && /cloudflare|cf-chl-|just a moment/i.test(body.toString('utf8', 0, 8192))) || (res.status >= 520 && res.status < 600);
      if (challenge) {
        outcome = 'blocked';
        const error = new MiruroApiError(res.status === 200 ? 403 : res.status, 'blocked or unreachable (Cloudflare)');
        error.mirrorBlocked = true;
        throw error;
      }

      if (res.status < 200 || res.status >= 300) {
        outcome = res.status === 400 ? 'http400' : res.status >= 500 ? 'http5xx' : 'other4xx';
        let detail = 'error';
        if (contentType.includes('json')) {
          try { detail = JSON.parse(body.toString('utf8')).detail || detail; } catch (_) { /* keep default */ }
        }
        const retryAfter = parseInt(res.headers['retry-after'], 10);
        const error = new MiruroApiError(res.status, detail, Number.isFinite(retryAfter) ? retryAfter : null);
        const path = relative.split('?')[0];
        const play = /\/episodes\/[^/]+\/play$/.test(path);
        const detailPage = /^\/api\/v1\/anime\/[^/]+$/.test(path) && !path.endsWith('/trending');
        if (play && /^no (?:playable )?sources(?: found| available)?[.!]?$/i.test(String(detail).trim())) {
          error.noSourcesAt = Date.now();
        }
        contentMiss = (res.status === 404 && (play || detailPage)) || !!error.noSourcesAt;
        throw error;
      }

      outcome = 'decodeFailures';
      const result = contentType === 'application/octet-stream'
        ? await decodePayload(body, this.api.payloadKey) : JSON.parse(body.toString('utf8'));
      if (!validEnvelope(relative.split('?')[0], result)) {
        outcome = 'malformedEnvelopes';
        throw new MiruroApiError(502, 'malformed API envelope');
      }
      outcome = 'ok';
      return result;
    } catch (err) {
      if (outcome === 'networkErrors' && /timeout|timed out|ETIMEDOUT/i.test(`${err.code || ''} ${err.message}`)) outcome = 'timeouts';
      throw err;
    } finally {
      this.stats?.apiOutcome(relative, outcome, { contract: outcome === 'http400' && whitelistedQuery(relative), contentMiss });
    }
  }

  // ==========================================================================
  // Endpoints (cached)
  // ==========================================================================

  /**
   * One page of /v1/anime for a filter shape. Pages are cursor-linked: page
   * N is cached under the cursor that page N-1 returned, so a refreshed
   * page 0 starts a new, consistent chain instead of mixing old and new.
   * @param {object} [opts] - { priority: 'high' } for lookups behind a click
   * @returns {Promise<{data: object[], has_more: boolean, next_cursor: string|null, fetched_at?: number}>}
   */
  async listAnimePage(filters, pageIndex = 0, { priority = 'low' } = {}) {
    if (pageIndex < 0 || pageIndex >= this.api.maxPages) {
      return { data: [], has_more: false, next_cursor: null };
    }
    let cursor;
    if (pageIndex > 0) {
      const previous = await this.listAnimePage(filters, pageIndex - 1, { priority });
      if (!previous.has_more || !previous.next_cursor) {
        return { data: [], has_more: false, next_cursor: null };
      }
      cursor = previous.next_cursor;
    }
    const shapeKey = buildQuery(filters);
    const page = await this.cache(`list:${shapeKey}:${cursor || 'first'}`, this.config.cache.ttl.catalog, async () => {
      const result = await this.request('v1/anime', { ...filters, limit: this.api.pageSize, cursor }, { priority });
      // A malformed success must not be cached as an empty page.
      if (!Array.isArray(result?.data)) throw new MiruroApiError(502, 'malformed catalog page');
      return {
        data: result.data,
        has_more: !!result?.has_more,
        next_cursor: result?.next_cursor || null,
        fetched_at: Date.now()
      };
    });
    this._rememberBriefs(page.data, page.fetched_at);
    return page;
  }

  /**
   * Items [skip, skip + count) of a filter shape, assembled from cached
   * upstream pages, so any Stremio skip value lands on the right item.
   * fetchedAt is when the oldest page used was fetched (for client max-age).
   * @returns {Promise<{ items: object[], fetchedAt: number|null }>}
   */
  async listAnimeWindowInfo(filters, skip, count = this.api.pageSize) {
    const size = this.api.pageSize;
    const first = Math.floor(skip / size);
    const last = Math.floor((skip + count - 1) / size);
    const items = [];
    let fetchedAt = null;
    for (let page = first; page <= last; page++) {
      const result = await this.listAnimePage(filters, page);
      items.push(...result.data);
      if (Number.isFinite(result.fetched_at)) fetchedAt = Math.min(fetchedAt ?? Infinity, result.fetched_at);
      if (!result.has_more) break;
    }
    const offset = skip - first * size;
    return { items: items.slice(offset, offset + count), fetchedAt };
  }

  async listAnimeWindow(filters, skip, count = this.api.pageSize) {
    return (await this.listAnimeWindowInfo(filters, skip, count)).items;
  }

  /** Seasonal trending list (single page, up to 200 entries). */
  async trendingSeason(season, seasonYear) {
    return (await this.trendingSeasonInfo(season, seasonYear)).data;
  }

  /** Trending list plus when it was fetched. @returns {Promise<{ data: object[], fetchedAt: number|null }>} */
  async trendingSeasonInfo(season, seasonYear) {
    // v2: the value is { data, fetched_at } (older entries were bare arrays).
    const entry = await this.cache(`trending:v2:${season}:${seasonYear}`, this.config.cache.ttl.trending, async () => {
      const result = await this.request('v1/anime/trending', {
        limit: this.api.trendingLimit,
        season,
        season_year: seasonYear
      });
      // A malformed success must not reach clients as an empty shelf cached for hours.
      if (!Array.isArray(result?.data)) throw new MiruroApiError(502, 'malformed trending list');
      return { data: result.data, fetched_at: Date.now() };
    });
    this._rememberBriefs(entry.data, entry.fetched_at);
    return { data: entry.data, fetchedAt: entry.fetched_at ?? null };
  }

  /**
   * Miruro entries for an AniList or MyAnimeList id (the site's own lookup,
   * page size 100). Callers cache the resulting mapping, so a malformed
   * answer throws instead of looking like "not on Miruro".
   * @param {'anilist'|'mal'} kind
   * @param {object} [opts] - { priority }
   */
  async lookupByExternalId(kind, externalId, { priority = 'low' } = {}) {
    if (!['anilist', 'mal'].includes(kind) || !Number.isSafeInteger(externalId)) return [];
    return this.lookupByExternalIds(kind, [externalId], { priority });
  }

  async lookupByExternalIds(kind, ids, { priority = 'low' } = {}) {
    if (!['anilist', 'mal'].includes(kind)) throw new Error('Unsupported ID lookup');
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(id => Number.isSafeInteger(id) && id > 0)) {
      throw new Error('ID lookup requires 1 to 100 positive integers');
    }
    const result = await this.request('v1/anime', { [`${kind}_id_in`]: ids.length === 1 ? ids[0] : ids, limit: 100 }, { priority });
    if (!Array.isArray(result?.data)) throw new MiruroApiError(502, 'malformed lookup result');
    this._rememberBriefs(result.data, Date.now());
    return result.data;
  }

  /**
   * Full anime record. Carries __fetchedAt so handlers can cap client
   * max-age to what is left of the server-side lifetime.
   */
  async getAnime(id, { priority = 'low' } = {}) {
    const ttl = this.config.cache.ttl;
    const anime = await this.cache(`anime:${id}`, a => animeTtlSeconds(a, ttl), async () => {
      const record = await this.request(`v1/anime/${encodeURIComponent(id)}`, undefined, { priority });
      if (!record?.id) throw new MiruroApiError(502, 'malformed anime record');
      record.__fetchedAt = Date.now();
      return record;
    });
    if (anime?.id) this._rememberBriefs([anime], anime.__fetchedAt);
    return anime;
  }

  /** Seconds the cached copy of this record has left (for client max-age). */
  animeTtlLeft(anime, now = Date.now()) {
    const fetchedAt = anime?.__fetchedAt;
    const ttlAtFetch = animeTtlSeconds(anime, this.config.cache.ttl, Number.isFinite(fetchedAt) ? fetchedAt : now);
    return remainingSeconds(fetchedAt, ttlAtFetch, now);
  }

  // ==========================================================================
  // Briefs: the few record fields the stream list needs, kept from any row
  // already fetched (catalog, trending, lookups, detail), so a stream request
  // does not have to fetch /v1/anime/:id first. Never written under anime:<id>.
  // ==========================================================================

  _rememberBriefs(rows, fetchedAt) {
    if (!Array.isArray(rows)) return;
    try { this.index?.ingest(rows); } catch (_) { /* optional indexing never affects API results */ }
    const at = Number.isFinite(fetchedAt) ? fetchedAt : Date.now();
    for (const row of rows) {
      if (!row?.id || !row.episode_counts) continue;
      const previous = this.briefs.get(row.id);
      if (previous && previous.at > at) continue;
      this.briefs.delete(row.id);
      this.briefs.set(row.id, {
        id: row.id,
        title: row.title ?? previous?.title,
        status: row.status,
        episode_counts: row.episode_counts,
        next_airing: row.next_airing || null,
        episode_duration_minutes: row.episode_duration_minutes,
        country_of_origin: row.country_of_origin,
        at
      });
      if (this.briefs.size > MAX_BRIEFS) this.briefs.delete(this.briefs.keys().next().value);
    }
  }

  /**
   * Brief for an id, if one was seen recently enough to trust its episode
   * counts (any age for finished titles).
   * @returns {object|null}
   */
  briefFor(id, maxAgeMs = this.config.cache.ttl.metaAiring * 1000) {
    const brief = this.briefs.get(id);
    if (!brief) return null;
    const lifetimeMs = Math.min(maxAgeMs, animeTtlSeconds(brief, this.config.cache.ttl, brief.at) * 1000);
    if (!FINAL_STATUSES.has(brief.status) && Date.now() - brief.at >= lifetimeMs) return null;
    return brief;
  }

  listCharacters(id) {
    const ttl = this.config.cache.ttl;
    // Upcoming titles often have no cast yet: a confirmed-empty list is cached
    // too (the producer throws on every failure), for a shorter time.
    return this.cache(`characters:${id}`, list => (list.length ? ttl.metaFinished : ttl.charactersEmpty), async () => {
      const result = await this.request(`v1/anime/${encodeURIComponent(id)}/characters`);
      if (!Array.isArray(result?.data)) throw new MiruroApiError(502, 'malformed character list');
      return result.data.map(character => ({
        name: character.name,
        role: character.role,
        voice_actors: (character.voice_actors || []).filter(actor => actor?.language === 'Japanese')
      }));
    }, { allowEmpty: true });
  }

  /**
   * Episode rows of an entry. A confirmed-empty list is cached briefly.
   * @param {object} [opts] - { priority, status } status of the title when the
   *   caller knows it; otherwise the brief or cached record is consulted.
   */
  listEpisodes(id, { priority = 'low', status } = {}) {
    const ttl = this.config.cache.ttl;
    let knownStatus = status;
    // Rows over a month old (or undated) only make a list settled for a
    // title known to be finished: an airing show back from a break would
    // otherwise keep its new episode as a bare "Episode N" for days.
    const settled = eps => eps.every(e => !e.aired_on || Date.now() - Date.parse(e.aired_on) > 30 * 86400000);
    const ttlFor = (eps) => {
      if (!eps.length) return ttl.episodesEmpty;
      if (!settled(eps)) return ttl.metaAiring;
      if (FINAL_STATUSES.has(knownStatus)) return ttl.metaFinished;
      return knownStatus ? ttl.metaAiring : Math.min(ttl.metaFinished, ttl.metaAiringMax);
    };
    return this.cache(`episodes:${id}`, ttlFor, async () => {
      const result = await this.request(`v1/anime/${encodeURIComponent(id)}/episodes`, { limit: 10000 }, { priority });
      if (!Array.isArray(result?.data)) throw new MiruroApiError(502, 'malformed episode list');
      if (!knownStatus) {
        const cached = await Promise.resolve(this.cacheGet(`anime:${id}`)).catch(() => undefined);
        knownStatus = this.briefs.get(id)?.status || cached?.status;
      }
      // Keep only the fields used (rows are large; this goes to shared Redis).
      return result.data.slice(0, 5000).map(e => ({
        episode_number: e.episode_number,
        absolute_number: e.absolute_number,
        aired_season_number: e.aired_season_number,
        kind: e.kind,
        title: e.title,
        synopsis: e.synopsis,
        thumbnail_url: e.thumbnail_url,
        aired_on: e.aired_on,
        duration_seconds: e.duration_seconds
      }));
    }, { allowEmpty: true });
  }

  /**
   * Playback sources for an episode (always the high lane). Every mode
   * returns the raw /play payload plus __fetchedAt (when the URLs were issued).
   *   default (or now: true): at most 60 s old (some providers' URLs expire
   *            ~90 s after issue). Memory only.
   *   fresh:   after every source failed; refetched at most once a minute per
   *            episode, and written over the 60 s copy.
   *   staleOk: if the lookup fails or exceeds foregroundMs, return the last good payload of the last
   *            20 min instead (key `play:<id>:<episode>`, memory only, same
   *            shape plus __stale: true). Its __fetchedAt is the original
   *            one, so callers can judge URL age themselves.
   */
  getPlayback(id, episode, { fresh = false, staleOk = false, foregroundMs = 6000 } = {}) {
    const ttl = this.config.cache.ttl;
    const base = `${id}:${episode}`;
    const load = async () => {
      const data = await this.request(`v1/anime/${encodeURIComponent(id)}/episodes/${encodeURIComponent(episode)}/play`, undefined, { priority: 'high' });
      if (!Array.isArray(data?.tracks)) throw new MiruroApiError(502, 'malformed playback envelope');
      // When these source URLs were issued (some expire ~90 s later).
      data.__fetchedAt = Date.now();
      if (data.tracks.length) {
        Promise.resolve(this.cacheSet(`play:${base}`, ttl.stream, data, { l2: false })).catch(() => {});
      }
      return data;
    };
    const work = fresh
      ? this.cache(`playfresh:${base}`, ttl.playNow, async () => {
        const data = await load();
        await this.cacheSet(`playnow:${base}`, ttl.playNow, data, { l2: false });
        return data;
      }, { l2: false })
      : this.cache(`playnow:${base}`, ttl.playNow, load, { l2: false });
    if (!staleOk) return work;
    const lastGood = Promise.resolve().then(() => this.cacheGet(`play:${base}`, { l2: false })).catch(() => undefined);
    const fallback = async (err) => {
      const last = await lastGood;
      if (!Array.isArray(last?.tracks) || !last.tracks.length) {
        if (err) throw err;
        return work;
      }
      this.logger.warn('Miruro /play lookup delayed or failed, serving the last good sources', { id, episode, error: err?.message });
      return { ...last, __stale: true };
    };
    let timer;
    return Promise.race([
      work.catch(fallback),
      new Promise(resolve => { timer = setTimeout(() => resolve(fallback()), Math.max(0, foregroundMs)); })
    ]).finally(() => clearTimeout(timer));
  }
}

module.exports = MiruroApiClient;
module.exports.MiruroApiError = MiruroApiError;
module.exports.decodePayload = decodePayload;
module.exports.buildQuery = buildQuery;
module.exports.PoliteQueue = PoliteQueue;
module.exports.classifyError = classifyError;
module.exports.http2Get = http2Get;
module.exports.animeTtlSeconds = animeTtlSeconds;
module.exports.remainingSeconds = remainingSeconds;

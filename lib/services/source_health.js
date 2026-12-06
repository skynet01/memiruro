/**
 * Source health: what we have learned about each provider and stream host.
 *
 * Every probe, click and proxied playlist/segment can report a result here.
 * Failures are classified (access denied, rate limited, not found, server
 * error, timeout, bad media). Access-denied and rate-limit answers bench the
 * host at once and the provider after repeated strikes, with a back-off that
 * grows per strike, honors Retry-After, and resets on the first success.
 *
 * Ranking uses an EWMA of success and start time. A provider without history
 * starts from its place in PROVIDER_ORDER (the prior), so a fresh process, an
 * evicted Redis key or a brand-new provider all behave like the static order.
 *
 * State is saved to Redis (own namespace, one key with a TTL) when one is
 * configured, and kept in memory otherwise. Redis is only touched at boot and
 * by a background save timer, so it can never delay playback.
 */

const PROVIDER_ORDER = ['icarus', 'anikoto', 'aniwaves', 'kickassanime'];

const ALPHA = 0.2;
const HOST_BENCH_BASE_MS = 60 * 1000;
const HOST_BENCH_MAX_MS = 30 * 60 * 1000;
// One CDN host refusing us is common; a provider is benched only after
// repeated refusals with no success in between.
const PROVIDER_STRIKES = 3;
const PROVIDER_BENCH_BASE_MS = 2 * 60 * 1000;
const PROVIDER_BENCH_MAX_MS = 60 * 60 * 1000;
const RETRY_AFTER_MAX_MS = 60 * 60 * 1000;
const MAX_HOSTS = 500;
const SAVE_INTERVAL_MS = 60 * 1000;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STORE_TIMEOUT_MS = 500;
const STATE_KEY = 'state:v1';

const BENCHING = new Set(['denied', 'rate']);
const FAILURE_CLASSES = ['denied', 'rate', 'notfound', 'server', 'timeout', 'media', 'network'];

/** Retry-After as milliseconds (seconds or an HTTP date), capped; null if absent. */
function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(value)) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, RETRY_AFTER_MAX_MS);
}

/**
 * Failure class of an upstream error, from structured fields where the
 * thrower set them (`failure`, `upstreamStatus`), else from the error type.
 * @returns {{ cls: string, retryAfterMs: number|null } | null} null = not the source's fault
 */
function classifyFailure(err) {
  if (!err) return null;
  if (err.ignoreForHealth) return null;
  const retry = retryAfterMs(err.retryAfter);
  if (FAILURE_CLASSES.includes(err.failure)) return { cls: err.failure, retryAfterMs: retry };
  const status = Number(err.upstreamStatus);
  if (status === 401 || status === 403 || status === 451) return { cls: 'denied', retryAfterMs: retry };
  if (status === 429) return { cls: 'rate', retryAfterMs: retry };
  if (status === 404 || status === 410) return { cls: 'notfound', retryAfterMs: null };
  if (status >= 500) return { cls: err.challenge ? 'denied' : 'server', retryAfterMs: retry };
  if (status >= 400) return { cls: 'media', retryAfterMs: null };
  if (err.name === 'TimeoutError' || err.status === 504 || /timeout/i.test(err.message || '')) {
    return { cls: 'timeout', retryAfterMs: null };
  }
  const code = err.code || err.cause?.code;
  if (code && /^(E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(code)) return { cls: 'network', retryAfterMs: null };
  return { cls: 'media', retryAfterMs: null };
}

function hostOf(url) {
  try { return new URL(url).host.toLowerCase(); } catch (_) { return null; }
}

function priorRank(provider, order = PROVIDER_ORDER) {
  const i = order.indexOf(provider);
  return i === -1 ? order.length : i;
}

/** Starting success estimate for a provider without history. */
function priorScore(provider, order = PROVIDER_ORDER) {
  return 0.95 - 0.05 * priorRank(provider, order);
}

function freshEntry(ok) {
  return { ok, ms: null, n: 0, strikes: 0, benchedUntil: 0, lastOkAt: 0, lastFailAt: 0, lastFailure: null };
}

class SourceHealth {
  /**
   * @param {object} [opts]
   * @param {object} [opts.logger]
   * @param {{ load: Function, save: Function }} [opts.store] - persistence (Redis adapter or none)
   * @param {Function} [opts.now]
   * @param {string[]} [opts.order] - provider prior
   */
  constructor({ logger, store = null, now = () => Date.now(), order = PROVIDER_ORDER } = {}) {
    this.logger = logger || { debug() {}, info() {}, warn() {} };
    this.store = store;
    this.now = now;
    this.order = order;
    this.providers = new Map();
    this.hosts = new Map();
    // Media hosts seen per provider, so /hls failures (which only know a URL)
    // can be attributed to the provider.
    this.hostProviders = new Map();
    // Daily discovery state (owned by source_discovery.js, persisted here).
    this.discovery = { promoted: [], known: [], streaks: {}, lastRun: null };
    this.dirty = false;
    this.timer = null;
    // Event counter: orders results within the same millisecond.
    this.seq = 0;
  }

  // ==========================================================================
  // Recording
  // ==========================================================================

  _entry(map, name, ok) {
    let entry = map.get(name);
    if (!entry) {
      entry = freshEntry(ok);
      if (map === this.hosts && map.size >= MAX_HOSTS) {
        // Forget the host seen longest ago.
        let oldest = null;
        let oldestAt = Infinity;
        for (const [key, value] of map) {
          const at = Math.max(value.lastOkAt, value.lastFailAt);
          if (at < oldestAt) { oldest = key; oldestAt = at; }
        }
        if (oldest !== null) map.delete(oldest);
      }
      map.set(name, entry);
    }
    return entry;
  }

  /** Remember that `url`'s host serves media for `provider`. */
  noteHost(url, provider) {
    const host = hostOf(url);
    if (!host || !provider) return;
    if (this.hostProviders.size >= MAX_HOSTS && !this.hostProviders.has(host)) {
      this.hostProviders.delete(this.hostProviders.keys().next().value);
    }
    this.hostProviders.set(host, provider);
  }

  providerForHost(host) {
    return this.hostProviders.get(host) || null;
  }

  /**
   * A working source.
   * @param {object} r - { provider, url | host, ms, light }
   *   light: only clear back-off (e.g. a proxied playlist), don't move the averages
   */
  recordSuccess({ provider, url, host, ms, light = false }) {
    const now = this.now();
    host = host || hostOf(url);
    provider = provider || (host && this.providerForHost(host));
    for (const [map, name, prior] of [[this.providers, provider, priorScore(provider, this.order)], [this.hosts, host, 0.9]]) {
      if (!name) continue;
      if (light && !map.has(name)) continue;
      const entry = this._entry(map, name, prior);
      const wasBenched = entry.benchedUntil > now;
      if (!light) {
        entry.ok += ALPHA * (1 - entry.ok);
        if (Number.isFinite(ms)) entry.ms = entry.ms === null ? ms : entry.ms + ALPHA * (ms - entry.ms);
        entry.n++;
      }
      if (entry.strikes || entry.benchedUntil) {
        entry.strikes = 0;
        entry.benchedUntil = 0;
        if (wasBenched) this._log(map === this.providers ? 'info' : 'debug', 'Source recovered', { [map === this.providers ? 'provider' : 'host']: name });
      }
      entry.lastOkAt = now;
      entry.okSeq = ++this.seq;
      this.dirty = true;
    }
  }

  /**
   * A failed source. `error` is an Error (classified here) or a class name.
   * @param {object} r - { provider, url | host, error, retryAfterMs }
   * @returns {string|null} the failure class recorded
   */
  recordFailure({ provider, url, host, error, retryAfterMs: retry = null }) {
    const classified = typeof error === 'string' ? { cls: error, retryAfterMs: retry } : classifyFailure(error);
    if (!classified) return null;
    const now = this.now();
    host = host || hostOf(url);
    provider = provider || (host && this.providerForHost(host));
    const { cls } = classified;
    const wait = classified.retryAfterMs ?? retry;
    for (const [map, name, prior] of [[this.providers, provider, priorScore(provider, this.order)], [this.hosts, host, 0.9]]) {
      if (!name) continue;
      const entry = this._entry(map, name, prior);
      entry.ok += ALPHA * (0 - entry.ok);
      entry.n++;
      entry.lastFailAt = now;
      entry.failSeq = ++this.seq;
      entry.lastFailure = cls;
      if (BENCHING.has(cls)) {
        entry.strikes++;
        const isProvider = map === this.providers;
        let until = 0;
        if (!isProvider) {
          until = now + Math.min(HOST_BENCH_BASE_MS * 2 ** (entry.strikes - 1), HOST_BENCH_MAX_MS);
        } else if (entry.strikes >= PROVIDER_STRIKES) {
          until = now + Math.min(PROVIDER_BENCH_BASE_MS * 2 ** (entry.strikes - PROVIDER_STRIKES), PROVIDER_BENCH_MAX_MS);
        }
        if (until && wait) until = Math.max(until, now + wait);
        if (until > entry.benchedUntil) {
          const wasBenched = entry.benchedUntil > now;
          entry.benchedUntil = until;
          if (!wasBenched) {
            this._log(isProvider ? 'info' : 'debug', 'Source benched', {
              [isProvider ? 'provider' : 'host']: name, reason: cls, seconds: Math.round((until - now) / 1000)
            });
          }
        }
      }
      this.dirty = true;
    }
    return cls;
  }

  // ==========================================================================
  // Queries
  // ==========================================================================

  isBenched(kind, name) {
    const map = kind === 'host' ? this.hosts : this.providers;
    const entry = name && map.get(name);
    return !!entry && entry.benchedUntil > this.now();
  }

  /** A source is benched when its provider or its host is. */
  sourceBenched(source) {
    return this.isBenched('provider', source.provider) || this.isBenched('host', hostOf(source.url));
  }

  /**
   * True when any of these hosts failed (other than a timeout) after event
   * `sinceSeq` (this.seq when a winner was chosen) and has not worked since.
   */
  failedSince(hosts, sinceSeq) {
    return hosts.some(host => {
      const entry = host && this.hosts.get(host);
      return !!entry && (entry.failSeq || 0) > sinceSeq && entry.lastFailure !== 'timeout' &&
        (entry.failSeq || 0) > (entry.okSeq || 0);
    });
  }

  /** Ranking score: higher is better. */
  score(provider) {
    const entry = this.providers.get(provider);
    if (!entry) return priorScore(provider, this.order);
    // Start time breaks near-ties: up to 0.1 for a 10 s start.
    return entry.ok - Math.min(entry.ms ?? 0, 10000) / 100000;
  }

  /**
   * Comparator for sources: unbenched first, then by provider score, then by
   * the static order. Stable sorts keep each provider's server order.
   */
  compareSources(a, b) {
    const benchA = this.sourceBenched(a) ? 1 : 0;
    const benchB = this.sourceBenched(b) ? 1 : 0;
    if (benchA !== benchB) return benchA - benchB;
    if (a.provider === b.provider) return 0;
    const diff = this.score(b.provider) - this.score(a.provider);
    if (Math.abs(diff) > 1e-9) return diff;
    return priorRank(a.provider, this.order) - priorRank(b.provider, this.order);
  }

  /** Env-excluded providers that discovery has not yet shown to be healthy. */
  excludedFor(envExcluded = []) {
    const promoted = new Set(this.discovery.promoted);
    return envExcluded.filter(p => !promoted.has(p));
  }

  benched() {
    const now = this.now();
    const list = (map) => [...map].filter(([, e]) => e.benchedUntil > now).map(([name]) => name).sort();
    return { providers: list(this.providers), hosts: list(this.hosts) };
  }

  /** JSON view for /health/sources. */
  snapshot() {
    const now = this.now();
    const view = ([name, e]) => ({
      name,
      score: Math.round(e.ok * 1000) / 1000,
      startMs: e.ms === null ? null : Math.round(e.ms),
      samples: e.n,
      benchedForSeconds: e.benchedUntil > now ? Math.round((e.benchedUntil - now) / 1000) : 0,
      lastFailure: e.lastFailure,
      lastOkAt: e.lastOkAt ? new Date(e.lastOkAt).toISOString() : null,
      lastFailAt: e.lastFailAt ? new Date(e.lastFailAt).toISOString() : null
    });
    const providers = [...this.providers].map(view);
    for (const name of this.order) {
      if (!this.providers.has(name)) providers.push({ name, score: priorScore(name, this.order), samples: 0, prior: true });
    }
    providers.sort((a, b) => this.score(b.name) - this.score(a.name));
    const hosts = [...this.hosts].map(view)
      .sort((a, b) => (b.benchedForSeconds - a.benchedForSeconds) || (b.samples - a.samples))
      .slice(0, 50);
    return { providers, hosts, discovery: this.discovery };
  }

  // ==========================================================================
  // Persistence
  // ==========================================================================

  toJSON() {
    return {
      v: 1,
      savedAt: this.now(),
      providers: Object.fromEntries(this.providers),
      hosts: Object.fromEntries(this.hosts),
      hostProviders: Object.fromEntries([...this.hostProviders].slice(-200)),
      discovery: this.discovery
    };
  }

  /** Merge saved state; anything already learned in this process wins. */
  restore(state) {
    if (!state || state.v !== 1) return false;
    const valid = e => e && Number.isFinite(e.ok) && e.ok >= 0 && e.ok <= 1;
    for (const [map, saved] of [[this.providers, state.providers], [this.hosts, state.hosts]]) {
      for (const [name, entry] of Object.entries(saved || {})) {
        if (!map.has(name) && valid(entry) && map.size < MAX_HOSTS) {
          // Event sequences only order results in the process that made them.
          const { okSeq, failSeq, ...durable } = entry;
          map.set(name, { ...freshEntry(entry.ok), ...durable });
        }
      }
    }
    for (const [host, provider] of Object.entries(state.hostProviders || {})) {
      if (!this.hostProviders.has(host) && typeof provider === 'string') this.hostProviders.set(host, provider);
    }
    const d = state.discovery;
    if (d && typeof d === 'object') {
      this.discovery = {
        promoted: Array.isArray(d.promoted) ? d.promoted.filter(p => typeof p === 'string') : [],
        known: Array.isArray(d.known) ? d.known.filter(p => typeof p === 'string') : [],
        streaks: d.streaks && typeof d.streaks === 'object' ? d.streaks : {},
        lastRun: d.lastRun || null
      };
    }
    return true;
  }

  async load() {
    if (!this.store) return false;
    try {
      const restored = this.restore(await this.store.load());
      if (restored) this.logger.info('Source health restored', { providers: this.providers.size, hosts: this.hosts.size });
      return restored;
    } catch (err) {
      this.logger.warn('Source health load failed, starting from the default order', { error: err.message });
      return false;
    }
  }

  async save() {
    if (!this.store || !this.dirty) return;
    this.dirty = false;
    try {
      await this.store.save(this.toJSON());
    } catch (err) {
      this.dirty = true;
      this.logger.debug('Source health save failed', { error: err.message });
    }
  }

  /** Periodic background save (unref'd; never on the request path). */
  startAutosave(intervalMs = SAVE_INTERVAL_MS) {
    if (!this.store || this.timer) return;
    this.timer = setInterval(() => { this.save().catch(() => {}); }, intervalMs);
    this.timer.unref?.();
  }

  stopAutosave() {
    clearInterval(this.timer);
    this.timer = null;
  }

  _log(level, message, meta) {
    try { this.logger[level]?.(message, meta); } catch (_) { /* logging must not break recording */ }
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms); timer.unref?.(); })
  ]).finally(() => clearTimeout(timer));
}

/**
 * Redis persistence on the shared instance, own namespace, one key with a
 * TTL (the instance runs allkeys-lru, so eviction must be harmless: the
 * prior order takes over). Returns null without a URL.
 */
function createRedisStore(redisUrl, logger, { namespace = 'miruro-health', ttlMs = STATE_TTL_MS } = {}) {
  if (!redisUrl) return null;
  let keyv;
  const client = () => {
    if (!keyv) {
      const { createKeyv } = require('@keyv/redis');
      keyv = createKeyv(redisUrl, { namespace, throwOnErrors: true, connectionTimeout: 2000 });
      keyv.on('error', (err) => logger?.debug?.('Source health Redis error', { error: err?.message }));
    }
    return keyv;
  };
  return {
    load: () => withTimeout(Promise.resolve().then(() => client().get(STATE_KEY)), STORE_TIMEOUT_MS * 4),
    save: state => withTimeout(Promise.resolve().then(() => client().set(STATE_KEY, state, ttlMs)), STORE_TIMEOUT_MS * 4)
  };
}

module.exports = SourceHealth;
module.exports.PROVIDER_ORDER = PROVIDER_ORDER;
module.exports.classifyFailure = classifyFailure;
module.exports.retryAfterMs = retryAfterMs;
module.exports.hostOf = hostOf;
module.exports.priorScore = priorScore;
module.exports.createRedisStore = createRedisStore;

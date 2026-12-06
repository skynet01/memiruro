/**
 * Cache Module
 * Two-level cache (in-memory L1, optional Redis L2) for catalogs, metas and streams
 * Uses direct store access with write-back pattern: L1 writes are immediate, L2 writes are async
 */

const { createKeyv } = require('cacheable');
const { createKeyv: createKeyvRedis } = require('@keyv/redis');
const config = require('./config');
const logger = require('./logger');

const DEFAULT_TTL = config.cache.ttl.meta * 1000;

const NO_CACHE = !config.cache.enabled;
const MAX_SIZE = config.cache.maxSize;
const pendingOperations = new Map();

// ============================================================================
// Private Functions
// ============================================================================

/**
 * Handle cache store connection errors
 * @private
 * @param {Error} err - Connection error
 */
function _handleConnectionError(err) {
  try {
    // Log as warning instead of error to prevent crashes
    // Redis connection errors are non-fatal - we fall back to in-memory cache
    logger.warn('Cache store connection error (non-fatal, using in-memory cache)', { 
      message: err && err.message ? err.message : String(err),
      code: err && err.code ? err.code : undefined,
      name: err && err.name ? err.name : undefined
    });
  } catch (_) {
    // swallow any errors in error handling
  }
}

/**
 * Create multi-level cache stores
 * Always includes in-memory store (L1), optionally adds Redis (L2)
 * Returns simple object with stores array for direct access
 * @private
 * @returns {Object|null} Cache object with stores array, or null if caching is disabled
 */
function _createMultiCache() {
  if (NO_CACHE) {
    return null;
  }

  const stores = [];

  // Always add in-memory store as L1 (fast access)
  // L1 is small and swept every minute: values are ~30 KB each, so a large
  // count-based LRU without sweeping would fill the container's memory.
  const memoryStore = createKeyv({ ttl: DEFAULT_TTL, lruSize: MAX_SIZE, checkInterval: 60000 });
  stores.push(memoryStore);

  // Add remote store as L2 (persistent) if configured
  if (config.cache.redisUrl) {
    try {
      logger.info(`Using Redis cache store: ${config.cache.redisUrl.replace(/\/\/.*@/, '//***@')}`);
      // throwOnErrors: failed commands reject, so the circuit breaker sees them
      // (otherwise GET quietly returns undefined and every request misses).
      const redisStore = createKeyvRedis(config.cache.redisUrl, { throwOnErrors: true });
      
      // Attach error handler immediately to prevent unhandled errors
      redisStore.on('error', _handleConnectionError);
      
      // Also try to handle errors on the underlying Redis client if accessible
      if (redisStore.store && redisStore.store.client) {
        redisStore.store.client.on('error', _handleConnectionError);
      }
      
      stores.push(redisStore);
      logger.info('Two-level cache enabled: In-memory (L1) + Redis (L2)');
    } catch (err) {
      logger.warn('Failed to initialize Redis cache store, falling back to in-memory only', {
        error: err.message
      });
      logger.debug('Single-level cache enabled: In-memory only (Redis initialization failed)');
    }
  } else {
    logger.debug('Single-level cache enabled: In-memory only');
  }

  // Return simple object with stores array for direct access
  return { stores };
}

// Handler response keys that carry the actual result set. An empty one means
// the lookup produced nothing - which upstream failures and genuine misses
// both look like, so we refuse to cache either.
const RESULT_COLLECTION_KEYS = ['streams', 'metas', 'videos', 'tracks'];

/**
 * Check if data should be cached
 * Prevents caching null, undefined, empty, or "not found" responses
 * @private
 * @param {*} data - Data to check
 * @returns {boolean} True if data should be cached
 */
function _shouldCache(data) {
  // Don't cache null or undefined
  if (data === null || data === undefined) {
    return false;
  }

  // Don't cache empty result sets. A failed stream resolution or catalog fetch
  // degrades to `{ streams: [] }` / `{ metas: [] }`, and caching that for the
  // full TTL turns one transient upstream blip into hours of "nothing found"
  // that never retries. Re-querying upstream is the cheaper failure mode.
  if (Array.isArray(data)) {
    return data.length > 0;
  }

  // Don't cache objects with null meta (represents "not found")
  if (data && typeof data === 'object' && data.meta === null) {
    return false;
  }

  if (data && typeof data === 'object') {
    for (const key of RESULT_COLLECTION_KEYS) {
      if (Array.isArray(data[key]) && data[key].length === 0) {
        return false;
      }
    }
  }

  // Don't cache empty objects
  if (data && typeof data === 'object' && Object.keys(data).length === 0) {
    return false;
  }

  return true;
}

/**
 * Optimized cache wrapper function with write-back pattern
 * - Writes to L1 (memory) immediately (fast)
 * - Writes to L2 (Redis) asynchronously in background (non-blocking)
 * - Reduces Redis command count by ~50%
 * @private
 * @param {Object|null} cache - Cache object with stores array
 * @param {string} key - Cache key
 * @param {Function} method - Async function to cache
 * @param {number} ttl - Time to live in milliseconds
 * @returns {Promise} Cached result
 */
// Redis must never stall a request: L2 reads give up after this long.
const L2_TIMEOUT_MS = 500;

// Circuit breaker: after an L2 timeout or error, skip Redis for a while so
// stalled commands can't pile up behind every request.
const L2_OPEN_MS = 30000;
let l2OpenUntil = 0;
let l2Outstanding = 0;
const L2_MAX_OUTSTANDING = 100;

function _l2Available() {
  return Date.now() >= l2OpenUntil && l2Outstanding < L2_MAX_OUTSTANDING;
}

function _l2Call(fn, ms) {
  l2Outstanding++;
  const op = Promise.resolve().then(fn).finally(() => { l2Outstanding--; });
  return _withTimeout(op, ms).catch((err) => {
    if (Date.now() >= l2OpenUntil) logger.warn('Redis cache unavailable, using memory only for 30s', { error: err.message });
    l2OpenUntil = Date.now() + L2_OPEN_MS;
    throw err;
  });
}

function _withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms); })
  ]).finally(() => clearTimeout(timer));
}

/**
 * Values are stored as { v, exp } so a value promoted from Redis to memory
 * keeps its remaining lifetime instead of getting a fresh full TTL.
 */
function _unwrap(entry) {
  if (entry && typeof entry === 'object' && 'exp' in entry && 'v' in entry) {
    return entry.exp > Date.now() ? entry : undefined;
  }
  return undefined;
}

async function _cacheWrapUncoalesced(cache, key, method, ttl, opts = {}) {
  if (!cache) return method();

  const [l1Store, maybeL2] = cache.stores || [];
  const l2Store = opts.l2 === false ? null : maybeL2;

  if (l1Store) {
    try {
      const hit = _unwrap(await l1Store.get(key));
      if (hit) return hit.v;
    } catch (e) {
      logger.debug(`L1 get failed key=${key} err=${e.message}`);
    }
  }

  if (l2Store && _l2Available()) {
    try {
      const hit = _unwrap(await _l2Call(() => l2Store.get(key), L2_TIMEOUT_MS));
      if (hit) {
        const remaining = hit.exp - Date.now();
        if (l1Store && remaining > 0) {
          l1Store.set(key, hit, remaining).catch(() => {});
        }
        return hit.v;
      }
    } catch (e) {
      logger.debug(`L2 get failed key=${key} err=${e.message}`);
    }
  }

  const data = await method();

  // Never cache null/empty results: one upstream blip must not become hours of "nothing found".
  // Producers that throw on every failure may opt in to caching a confirmed-empty
  // array (allowEmpty); their ttl function picks a short lifetime for it.
  const confirmedEmpty = opts.allowEmpty === true && Array.isArray(data) && data.length === 0;
  if (!confirmedEmpty && !_shouldCache(data)) return data;

  const ttlMs = typeof ttl === 'function' ? ttl(data) : ttl;
  if (!(ttlMs > 0)) return data;
  const entry = { v: data, exp: Date.now() + ttlMs };
  try {
    if (l1Store) await l1Store.set(key, entry, ttlMs);
    if (l2Store && _l2Available()) {
      _l2Call(() => l2Store.set(key, entry, ttlMs), 2000).catch((err) => {
        logger.debug(`L2 write failed key=${key} err=${err.message}`);
      });
    }
  } catch (e) {
    logger.warn(`Cache set failed key=${key} err=${e.message}`);
  }
  return data;
}

/**
 * Share one cache lookup/fill across concurrent requests for the same key.
 * This prevents cold Stremio request bursts from duplicating upstream work.
 * @private
 */
async function _cacheWrap(cache, key, method, ttl, opts) {
  const pending = pendingOperations.get(key);
  if (pending) return pending;

  const operation = _cacheWrapUncoalesced(cache, key, method, ttl, opts);
  pendingOperations.set(key, operation);

  try {
    return await operation;
  } finally {
    if (pendingOperations.get(key) === operation) {
      pendingOperations.delete(key);
    }
  }
}

// ============================================================================
// Cache Initialization
// ============================================================================

const remoteCache = _createMultiCache();

/**
 * Cache an async producer under `key`.
 * Concurrent callers for the same key share one upstream fetch, and empty
 * results are not cached (see _shouldCache) unless the producer opts in.
 * @param {string} key
 * @param {number|Function} ttlSeconds - seconds, or (data) => seconds
 * @param {Function} method
 * @param {object} [opts] - { l2: false } keeps bulky/short-lived values out of Redis;
 *   { allowEmpty: true } caches an empty array (only for producers that throw on failure)
 */
function cacheWrap(key, ttlSeconds, method, opts) {
  const ttl = typeof ttlSeconds === 'function'
    ? data => ttlSeconds(data) * 1000
    : ttlSeconds * 1000;
  return _cacheWrap(remoteCache, `miruro:${key}`, method, ttl, opts);
}

/**
 * Read a cached value without filling it (L1, then L2). Undefined on a miss.
 * @param {string} key
 * @param {object} [opts] - { l2: false } skips Redis
 */
async function cacheGet(key, opts = {}) {
  if (!remoteCache) return undefined;
  const [l1Store, maybeL2] = remoteCache.stores;
  const l2Store = opts.l2 === false ? null : maybeL2;
  const fullKey = `miruro:${key}`;
  try {
    const hit = _unwrap(await l1Store.get(fullKey));
    if (hit) return hit.v;
  } catch (_) { /* miss */ }
  if (l2Store && _l2Available()) {
    try {
      const hit = _unwrap(await _l2Call(() => l2Store.get(fullKey), L2_TIMEOUT_MS));
      if (hit) return hit.v;
    } catch (_) { /* miss */ }
  }
  return undefined;
}

/** Overwrite a cached value (e.g. after a forced refresh). */
async function cacheSet(key, ttlSeconds, data, opts = {}) {
  if (!remoteCache || !_shouldCache(data)) return;
  const [l1Store, l2Store] = remoteCache.stores;
  const ttlMs = ttlSeconds * 1000;
  const entry = { v: data, exp: Date.now() + ttlMs };
  const fullKey = `miruro:${key}`;
  await l1Store.set(fullKey, entry, ttlMs).catch(() => {});
  if (l2Store && opts.l2 !== false && _l2Available()) {
    _l2Call(() => l2Store.set(fullKey, entry, ttlMs), 2000).catch(() => {});
  }
}

/**
 * The connected Redis (L2) client, for maintenance. Null when Redis isn't
 * configured, is in its 30 s back-off, or can't connect. Never throws.
 */
async function getRedisClient() {
  const l2Store = remoteCache?.stores?.[1];
  const adapter = l2Store?.store;
  if (!adapter || !_l2Available()) return null;
  try {
    return typeof adapter.getClient === 'function' ? await _withTimeout(adapter.getClient(), 2000) : adapter.client || null;
  } catch (err) {
    logger.debug(`Redis client unavailable err=${err.message}`);
    return null;
  }
}

module.exports = { cacheWrap, cacheSet, cacheGet, getRedisClient, _shouldCache };

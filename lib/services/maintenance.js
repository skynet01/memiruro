/**
 * Periodic cache upkeep.
 *
 * Every run (6 h by default):
 *   1. Calls prune() on each registered in-process memo that has one.
 *   2. SCANs `miruro:*` in Redis in small batches. A key without a TTL gets
 *      one week; a TTL over a week is clamped to a week. Every value we write
 *      has a TTL, so this only catches strays (old builds, manual writes).
 *   3. Logs one summary line.
 *
 * Nothing here may throw into the process: every step is caught and logged,
 * and a missing or unreachable Redis just skips step 1.
 */

const config = require('../config');

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const SCAN_BATCH = 200;
const FIRST_RUN_DELAY_MS = 60 * 1000;
const REDIS_TIMEOUT_MS = 2000;

/** node-redis v4/v5 answer { cursor, keys }; other clients [cursor, keys]. */
function scanReply(reply) {
  if (Array.isArray(reply)) return { cursor: String(reply[0]), keys: reply[1] || [] };
  return { cursor: String(reply?.cursor ?? '0'), keys: reply?.keys || [] };
}

function usedMemory(info) {
  const match = /^used_memory_human:(\S+)/m.exec(String(info || ''));
  return match ? match[1] : null;
}

/**
 * Cap every miruro:* key's TTL at maxTtlSeconds.
 * @returns {Promise<{ keys: number, fixed: number, byKind: object, memory: string|null }>}
 */
async function capRedisTtls(client, { maxTtlSeconds = WEEK_SECONDS, batch = SCAN_BATCH, isStopped = () => false } = {}) {
  const byKind = {};
  let keys = 0;
  let fixed = 0;
  let cursor = '0';
  do {
    if (isStopped()) break;
    const page = scanReply(await client.scan(cursor, { MATCH: 'miruro:*', COUNT: batch }));
    if (isStopped()) break;
    cursor = page.cursor;
    // Concurrent commands are pipelined by the client: one round trip per batch.
    const ttls = await Promise.all(page.keys.map(key => client.ttl(key)));
    if (isStopped()) break;
    const fixes = [];
    page.keys.forEach((key, i) => {
      const ttl = Number(ttls[i]);
      if (ttl === -2) return; // expired between SCAN and TTL
      keys++;
      const kind = String(key).split(':')[1] || '?';
      byKind[kind] = (byKind[kind] || 0) + 1;
      // Redis 7 treats a persistent key as infinite for LT. A replacement
      // with a shorter TTL must never be lengthened by this maintenance run.
      if (ttl === -1 || ttl > maxTtlSeconds) fixes.push(client.expire(key, maxTtlSeconds, 'LT'));
    });
    fixed += (await Promise.all(fixes)).filter(Boolean).length;
  } while (cursor !== '0');

  let memory = null;
  if (!isStopped() && typeof client.info === 'function') {
    try { memory = usedMemory(await client.info('memory')); } catch (_) { /* optional */ }
  }
  return { keys, fixed, byKind, memory };
}

/** prune() every memo that has one; sums numeric results. */
function pruneAll(prunables, logger) {
  let pruned = 0;
  for (const memo of prunables || []) {
    if (!memo || typeof memo.prune !== 'function') continue;
    try {
      const result = memo.prune();
      if (Number.isFinite(result)) pruned += result;
    } catch (err) {
      logger.warn('Memo prune failed', { error: err.message });
    }
  }
  return pruned;
}

/**
 * Start periodic maintenance. Does nothing under NODE_ENV=test or with a
 * non-positive interval.
 * @param {object} opts
 * @param {object} [opts.cache] - module with getRedisClient() (lib/cache)
 * @param {object} opts.logger
 * @param {object[]} [opts.prunables] - memos; prune() is called when present
 * @param {number} [opts.intervalMs] - default config.cache.maintenanceIntervalMs (6 h)
 * @param {number} [opts.firstRunMs] - delay before the first run (1 min)
 * @returns {{ stop: () => void, runOnce: () => Promise<object|null> }}
 */
function startMaintenance({
  cache = require('../cache'),
  logger,
  prunables = [],
  intervalMs = config.cache.maintenanceIntervalMs,
  firstRunMs = FIRST_RUN_DELAY_MS,
  maxTtlSeconds = WEEK_SECONDS,
  redisTimeoutMs = REDIS_TIMEOUT_MS,
  force = false
} = {}) {
  let stopped = false;
  let redisRun = null;
  const timers = [];

  const runOnce = async () => {
    if (stopped) return null;
    const started = Date.now();
    const summary = { keys: 0, fixed: 0, byKind: {}, memory: null,
      pruned: pruneAll(prunables, logger), redis: redisRun ? 'busy' : 'absent' };
    if (!redisRun) {
      let retired = false;
      let timer;
      const work = Promise.resolve().then(async () => {
        const client = await cache.getRedisClient?.();
        if (!client || stopped || retired) return;
        return { ...await capRedisTtls(client, { maxTtlSeconds, isStopped: () => stopped || retired }), redis: 'ok' };
      });
      // Keep ownership until the underlying command settles, even after the
      // deadline. Later ticks still prune memory but cannot pile up scans.
      redisRun = work;
      const release = () => { if (redisRun === work) redisRun = null; };
      work.then(release, release);
      try {
        Object.assign(summary, await Promise.race([
          work,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              retired = true;
              reject(new Error('Redis maintenance timed out'));
            }, redisTimeoutMs);
          })
        ]));
      } catch (err) {
        summary.redis = 'error';
        logger.warn('Redis maintenance failed', { error: err.message });
      } finally {
        clearTimeout(timer);
      }
    }
    logger.info('Cache maintenance', { ...summary, ms: Date.now() - started });
    return summary;
  };

  const disabled = !force && (process.env.NODE_ENV === 'test' || !(intervalMs > 0));
  if (!disabled) {
    const first = setTimeout(runOnce, Math.max(0, firstRunMs));
    const every = setInterval(runOnce, intervalMs);
    first.unref?.();
    every.unref?.();
    timers.push(first, every);
  }

  return {
    stop() {
      stopped = true;
      for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    },
    runOnce
  };
}

module.exports = { startMaintenance, capRedisTtls, pruneAll, WEEK_SECONDS };

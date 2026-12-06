const test = require('node:test');
const assert = require('node:assert/strict');
process.env.LOG_LEVEL = 'silent';
const { startMaintenance, capRedisTtls, WEEK_SECONDS } = require('../lib/services/maintenance');
const logger = { warn() {}, info() {}, debug() {}, error() {} };

test('finding 23: a stalled Redis scan cannot block local pruning on later ticks', async () => {
  let finish;
  let reads = 0;
  let prunes = 0;
  const job = startMaintenance({ logger, intervalMs: 0, redisTimeoutMs: 15,
    cache: { getRedisClient: async () => ({ scan: async () => {
      reads++;
      return new Promise(resolve => { finish = resolve; });
    } }) }, prunables: [{ prune: () => ++prunes }] });
  const one = job.runOnce();
  await new Promise(setImmediate);
  const two = job.runOnce();
  await new Promise(setImmediate);
  try {
    assert.deepEqual([reads, prunes], [1, 2]);
    const summary = await Promise.race([one, new Promise(resolve => setTimeout(() => resolve(null), 100))]);
    assert.equal(summary?.redis, 'error', 'the foreground run has a bounded deadline');
    await two;
    await job.runOnce();
    assert.deepEqual([reads, prunes], [1, 3], 'the unresolved Redis operation is not duplicated');
  } finally {
    finish({ cursor: '1', keys: [] });
    job.stop();
    await Promise.all([one, two]);
  }
  assert.equal(reads, 1, 'a retired scan cannot continue paging after it settles');
});

test('finding 24: the TTL cap cannot extend a concurrently replaced key', async () => {
  let ttl = -1;
  const client = {
    scan: async () => ({ cursor: '0', keys: ['miruro:anime:fixture'] }),
    ttl: async () => { const sampled = ttl; ttl = 600; return sampled; },
    expire: async (key, requested, mode) => {
      if (mode === 'LT' && ttl !== -1 && ttl <= requested) return false;
      ttl = requested;
      return true;
    }
  };
  const summary = await capRedisTtls(client);
  assert.equal(ttl, 600);
  assert.equal(summary.fixed, 0, 'only successful caps count');
});

test('finding 24: persistent and overly long keys are still capped atomically', async () => {
  const ttls = new Map([['miruro:a', -1], ['miruro:b', WEEK_SECONDS + 1]]);
  const client = {
    scan: async () => ({ cursor: '0', keys: [...ttls.keys()] }), ttl: async key => ttls.get(key),
    expire: async (key, seconds, mode) => {
      assert.equal(mode, 'LT');
      ttls.set(key, seconds);
      return true;
    }
  };
  assert.equal((await capRedisTtls(client)).fixed, 2);
  assert.deepEqual([...ttls.values()], [WEEK_SECONDS, WEEK_SECONDS]);
});

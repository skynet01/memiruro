const test = require('node:test');
const assert = require('node:assert');
process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';
const { startMaintenance, capRedisTtls, WEEK_SECONDS } = require('../lib/services/maintenance');

function quietLogger() {
  const lines = [];
  return { lines, debug() {}, info: (msg, data) => lines.push([msg, data]), warn: (msg, data) => lines.push([msg, data]), error() {} };
}

/** Fake node-redis v5 client: keys -> ttl seconds (-1 = none). */
function fakeRedis(entries, { batchLimit = 2 } = {}) {
  const ttls = new Map(Object.entries(entries));
  const calls = { scan: 0, expire: [] };
  return {
    ttls,
    calls,
    async scan(cursor, { MATCH, COUNT }) {
      calls.scan++;
      assert.strictEqual(MATCH, 'miruro:*');
      assert.ok(COUNT > 0);
      const all = [...ttls.keys()].filter(k => k.startsWith('miruro:'));
      const start = Number(cursor);
      const keys = all.slice(start, start + batchLimit);
      const next = start + batchLimit >= all.length ? '0' : String(start + batchLimit);
      return { cursor: next, keys };
    },
    async ttl(key) { return ttls.has(key) ? ttls.get(key) : -2; },
    async expire(key, seconds) { calls.expire.push([key, seconds]); ttls.set(key, seconds); return 1; },
    async info() { return '# Memory\r\nused_memory:1048576\r\nused_memory_human:1.00M\r\n'; }
  };
}

test('keys without a TTL or over a week are capped at a week', async () => {
  const client = fakeRedis({
    'miruro:anime:a': 3600,
    'miruro:anime:b': -1,
    'miruro:list:q=x:first': 30 * 86400,
    'miruro:idmap:anilist:1': WEEK_SECONDS,
    'other:key': -1
  });
  const result = await capRedisTtls(client);
  assert.deepStrictEqual(client.calls.expire.sort(), [['miruro:anime:b', WEEK_SECONDS], ['miruro:list:q=x:first', WEEK_SECONDS]]);
  assert.deepStrictEqual(result, { keys: 4, fixed: 2, byKind: { anime: 2, list: 1, idmap: 1 }, memory: '1.00M' });
  assert.strictEqual(client.ttls.get('other:key'), -1, 'keys outside miruro:* untouched');
  assert.ok(client.calls.scan >= 2, 'scanned in batches');
});

test('a run caps Redis TTLs, prunes memos that support it and logs one summary', async () => {
  const client = fakeRedis({ 'miruro:anime:a': -1 });
  const logger = quietLogger();
  const memos = [{ prune: () => 3 }, { size: 1 }, { prune: () => { throw new Error('boom'); } }, null];
  const job = startMaintenance({ cache: { getRedisClient: async () => client }, logger, prunables: memos });
  const summary = await job.runOnce();
  job.stop();
  assert.strictEqual(summary.fixed, 1);
  assert.strictEqual(summary.pruned, 3);
  assert.strictEqual(summary.redis, 'ok');
  const info = logger.lines.filter(([msg]) => msg === 'Cache maintenance');
  assert.strictEqual(info.length, 1);
  assert.deepStrictEqual(info[0][1].byKind, { anime: 1 });
});

test('no Redis, or a failing one, is skipped without throwing', async () => {
  const logger = quietLogger();
  const absent = startMaintenance({ cache: { getRedisClient: async () => null }, logger, prunables: [{ prune: () => 1 }] });
  assert.strictEqual((await absent.runOnce()).redis, 'absent');
  const broken = startMaintenance({
    cache: { getRedisClient: async () => ({ scan: async () => { throw new Error('READONLY'); } }) }, logger
  });
  const summary = await broken.runOnce();
  assert.strictEqual(summary.redis, 'error');
  assert.strictEqual((await startMaintenance({ cache: {}, logger }).runOnce()).redis, 'absent');
});

test('timers are off in tests, run when forced, and stop cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let runs = 0;
  const cache = { getRedisClient: async () => { runs++; return null; } };
  const logger = quietLogger();
  const idle = startMaintenance({ cache, logger, intervalMs: 1000, firstRunMs: 10 });
  t.mock.timers.tick(5000);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(runs, 0, 'NODE_ENV=test keeps it off');
  idle.stop();

  const job = startMaintenance({ cache, logger, intervalMs: 1000, firstRunMs: 10, force: true });
  t.mock.timers.tick(10);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(runs, 1);
  job.stop();
  t.mock.timers.tick(5000);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(runs, 1, 'no runs after stop');
  assert.strictEqual(await job.runOnce(), null);
});

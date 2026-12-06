const test = require('node:test');
const assert = require('node:assert');

// Memory-only cache for these tests.
process.env.CACHE_ENABLED = 'true';
delete process.env.CACHE_REDIS_URL;
delete process.env.REDIS_URL;
process.env.LOG_LEVEL = 'silent';
const { cacheWrap, cacheGet } = require('../lib/cache');

test('empty arrays are not cached by default', async () => {
  let calls = 0;
  const produce = async () => { calls++; return []; };
  await cacheWrap('t:empty-default', 60, produce);
  await cacheWrap('t:empty-default', 60, produce);
  assert.strictEqual(calls, 2);
});

test('allowEmpty caches a confirmed-empty array with the ttl function result', async () => {
  let calls = 0;
  const ttls = [];
  const produce = async () => { calls++; return []; };
  const ttl = (list) => { const s = list.length ? 3600 : 30; ttls.push(s); return s; };
  assert.deepStrictEqual(await cacheWrap('t:empty-allowed', ttl, produce, { allowEmpty: true }), []);
  assert.deepStrictEqual(await cacheWrap('t:empty-allowed', ttl, produce, { allowEmpty: true }), []);
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(ttls, [30]);
});

test('allowEmpty still never caches failures or null', async () => {
  let calls = 0;
  const failing = async () => { calls++; throw new Error('upstream down'); };
  await assert.rejects(cacheWrap('t:empty-fail', 60, failing, { allowEmpty: true }));
  await assert.rejects(cacheWrap('t:empty-fail', 60, failing, { allowEmpty: true }));
  assert.strictEqual(calls, 2);

  let nulls = 0;
  const nothing = async () => { nulls++; return null; };
  await cacheWrap('t:empty-null', 60, nothing, { allowEmpty: true });
  await cacheWrap('t:empty-null', 60, nothing, { allowEmpty: true });
  assert.strictEqual(nulls, 2);
});

test('cacheGet reads without filling', async () => {
  assert.strictEqual(await cacheGet('t:get'), undefined);
  await cacheWrap('t:get', 60, async () => ({ ok: 1 }));
  assert.deepStrictEqual(await cacheGet('t:get'), { ok: 1 });
});

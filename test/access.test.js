const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createAccess, configFromPath, AttemptLimiter } = require('../lib/middleware/access');

function app(access) {
  const a = express();
  a.post('/unlock', express.json(), access.unlock);
  a.use(access.guard);
  a.get(/.*/, (req, res) => res.json({ ok: true }));
  return a;
}
async function serve(a, run) {
  const s = await new Promise(r => { const x = a.listen(0, () => r(x)); });
  try { return await run(`http://127.0.0.1:${s.address().port}`); } finally { s.close(); }
}
const cfg = c => encodeURIComponent(JSON.stringify(c));

test('configFromPath splits the config segment', () => {
  assert.deepStrictEqual(configFromPath(`/${cfg({ key: 'k' })}/stream/anime/x.json`), { config: { key: 'k' }, rest: 'stream/anime/x.json' });
  assert.deepStrictEqual(configFromPath('/manifest.json'), { config: null, rest: 'manifest.json' });
  assert.deepStrictEqual(configFromPath('/%7Bbroken/manifest.json').config, {});
});

test('no password: everything passes', async () => {
  const access = createAccess({ password: null, secret: 's' });
  await serve(app(access), async (base) => {
    assert.strictEqual((await fetch(`${base}/manifest.json`)).status, 200);
  });
});

test('password: Stremio routes need the key, other routes do not', async () => {
  const access = createAccess({ password: 'hunter2', secret: 's' });
  await serve(app(access), async (base) => {
    assert.strictEqual((await fetch(`${base}/manifest.json`)).status, 401);
    assert.strictEqual((await fetch(`${base}/subtitles/series/tt123:1:1.json`)).status, 401);
    assert.strictEqual((await fetch(`${base}/${cfg({ audio: 'dub' })}/stream/anime/x.json`)).status, 401);
    assert.strictEqual((await fetch(`${base}/${cfg({ key: 'nope' })}/catalog/anime/a.json`)).status, 401);
    assert.strictEqual((await fetch(`${base}/${cfg({ key: access.accessKey })}/manifest.json`)).status, 200);
    assert.strictEqual((await fetch(`${base}/configure`)).status, 200);
    assert.strictEqual((await fetch(`${base}/hls/token/x`)).status, 200);
    // The SDK accepts any first segment as config: these must not bypass the lock.
    for (const p of ['/x/stream/anime/a.json', '/null/manifest.json', '/x/catalog/anime/a.json', '/%7B%7D/meta/anime/a.json', '/x/subtitles/series/tt123:1:1.json']) {
      assert.strictEqual((await fetch(`${base}${p}`)).status, 401, p);
    }
    const wrong = await fetch(`${base}/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'x' }) });
    assert.strictEqual(wrong.status, 401);
    const right = await (await fetch(`${base}/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'hunter2' }) })).json();
    assert.strictEqual(right.key, access.accessKey);
  });
});

test('password guard matches Stremio routes in any case', async () => {
  const access = createAccess({ password: 'hunter2', secret: 's' });
  await serve(app(access), async (base) => {
    for (const p of ['/MANIFEST.JSON', '/x/Manifest.json', '/Catalog/anime/a.json']) {
      assert.strictEqual((await fetch(`${base}${p}`)).status, 401, p);
    }
  });
});

test('changing the password changes the key', () => {
  assert.notStrictEqual(createAccess({ password: 'a', secret: 's' }).accessKey, createAccess({ password: 'b', secret: 's' }).accessKey);
});

test('only wrong unlock attempts count, per client and globally', () => {
  const limiter = new AttemptLimiter({ perClient: 2, global: 3 });
  limiter.fail('a'); limiter.fail('a');
  assert.ok(limiter.blocked('a'));
  assert.ok(!limiter.blocked('b'));
  limiter.fail('b');
  assert.ok(limiter.blocked('c'), 'global ceiling');
});

test('rate limits skip private-network clients but apply to public ones', async () => {
  const { createGeneralRateLimiter } = require('../lib/middleware/rate_limit_middleware');
  const config = require('../lib/config');
  const saved = config.rateLimit.general.max;
  config.rateLimit.general.max = 2;
  const a = express();
  a.set('trust proxy', 'loopback');
  a.use(createGeneralRateLimiter());
  a.get('/x', (req, res) => res.send('ok'));
  config.rateLimit.general.max = saved;
  await serve(a, async (base) => {
    for (let i = 0; i < 4; i++) assert.strictEqual((await fetch(`${base}/x`)).status, 200, 'localhost is never limited');
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(`${base}/x`, { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status);
    assert.deepStrictEqual(codes, [200, 200, 429, 429]);
  });
});

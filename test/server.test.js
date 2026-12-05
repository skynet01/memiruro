const test = require('node:test');
const assert = require('node:assert');
process.env.LOG_LEVEL = 'silent';
process.env.HLS_PROXY_SECRET = 'test';
process.env.CACHE_ENABLED = 'false';
const { createApp } = require('../server');

test('manifest lists only the configured shelves', async () => {
  const app = createApp();
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const def = await (await fetch(`${base}/manifest.json`)).json();
    assert.deepStrictEqual(def.catalogs.map(c => c.id), ['miruro_trending', 'miruro_popular', 'miruro_top_rated', 'miruro_newest', 'miruro_airing', 'miruro_movies']);
    const cfg = encodeURIComponent(JSON.stringify({ shelves: 'updated,popular' }));
    const custom = await (await fetch(`${base}/${cfg}/manifest.json`)).json();
    assert.deepStrictEqual(custom.catalogs.map(c => c.id), ['miruro_popular', 'miruro_updated']);
    const bad = await fetch(`${base}/notjson/manifest.json`);
    assert.strictEqual(bad.status, 200);
  } finally {
    server.close();
  }
});

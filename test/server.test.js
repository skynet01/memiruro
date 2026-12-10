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
    const LIB = ['miruro_calendar', 'miruro_last_videos'];
    assert.deepStrictEqual(def.catalogs.map(c => c.id), ['miruro_trending', 'miruro_popular', 'miruro_top_rated', 'miruro_newest', 'miruro_airing', 'miruro_movies', ...LIB]);
    assert.strictEqual(def.behaviorHints.newEpisodeNotifications, true);
    for (const name of ['stream', 'meta', 'subtitles']) {
      const resource = def.resources.find(r => r.name === name);
      for (const prefix of ['tmdb:', 'tvdb:', 'anidb:']) assert.ok(resource.idPrefixes.includes(prefix));
    }
    assert.deepStrictEqual(def.catalogs.find(c => c.id === 'miruro_last_videos').extra, [{ name: 'lastVideosIds', isRequired: true, optionsLimit: 100 }]);
    const cfg = encodeURIComponent(JSON.stringify({ shelves: 'updated,popular' }));
    const custom = await (await fetch(`${base}/${cfg}/manifest.json`)).json();
    assert.deepStrictEqual(custom.catalogs.map(c => c.id), ['miruro_popular', 'miruro_updated', ...LIB]);
    // Hiding Most Popular keeps search through a search-only catalog.
    const noSearch = await (await fetch(`${base}/${encodeURIComponent(JSON.stringify({ shelves: 'trending' }))}/manifest.json`)).json();
    assert.deepStrictEqual(noSearch.catalogs.map(c => c.id), ['miruro_trending', 'miruro_search', ...LIB]);
    assert.deepStrictEqual(noSearch.catalogs[1].extra[0], { name: 'search', isRequired: true });
    const bad = await fetch(`${base}/notjson/manifest.json`);
    assert.strictEqual(bad.status, 200);
  } finally {
    server.close();
  }
});

test('/play serves absolute URLs only when Stremio\'s proxy headers are present', async () => {
  const addon = require('../addon');
  const svc = addon.playbackService;
  svc._select = async () => ({ source: { headers: { Referer: 'https://u/' } }, text: '#EXTM3U\n#EXTINF:6,\nseg.ts\n', finalUrl: 'https://cdn.example/v/index.m3u8' });
  const token = svc.playToken({ id: 'x', episode: 1, option: 'original', group: { Referer: 'https://u/' } });
  const app = createApp();
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const viaStremio = await (await fetch(`${base}/play/${token}/index.m3u8`, { headers: { Referer: 'https://u/' } })).text();
    assert.match(viaStremio, /^https:\/\/cdn\.example\/v\/seg\.ts$/m);
    const noProxy = await (await fetch(`${base}/play/${token}/index.m3u8`)).text();
    assert.match(noProxy, /\/hls\/[^/]+\/seg\.ts$/m, 'falls back to proxying without the headers');
  } finally {
    server.close();
  }
});

test('/health/sources reports provider health as JSON', async () => {
  const addon = require('../addon');
  addon.sourceHealth.recordFailure({ provider: 'icarus', url: 'https://blocked.cdn/x', error: 'denied' });
  const app = createApp();
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/health/sources`);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.ok(body.providers.some(p => p.name === 'anikoto' && p.prior), 'providers without history show their prior');
    assert.ok(body.hosts.some(h => h.name === 'blocked.cdn' && h.benchedForSeconds > 0));
    assert.ok(Array.isArray(body.discovery.promoted));
    assert.ok(body.playback.window.selections);
    assert.ok(body.idIndex);
    assert.deepStrictEqual(body.idIndex.unmapped, {});
    assert.ok(Object.hasOwn(body.idIndex, 'loadedAt'));
    assert.ok(Object.hasOwn(body.idIndex, 'fribbVersion'));
    assert.ok(body.playback.lifetime.selections);
    assert.equal(body.playback.window.api.decodeFailures, 0);
    assert.ok(Array.isArray(body.playback.lifetime.api.topErrors));
    assert.equal(body.playback.fallbackCap.limitBytes, 214748364800);
    assert.equal(body.playback.fallbackCap.hit, false);
    assert.equal(body.persistence.enabled, false);
    assert.equal(body.persistence.lastLoad.outcome, 'disabled');
    assert.equal(body.persistence.lastLoadedAt, null);
    assert.doesNotMatch(JSON.stringify(body), /HLS_PROXY_SECRET|installKey|signedUrl/);
  } finally {
    server.close();
  }
});

test('/play falls back to a proxied playlist when the Direct group has no working source', async () => {
  const addon = require('../addon');
  const svc = addon.playbackService;
  const original = svc._select;
  const winner = { source: { headers: { Referer: 'https://other/' } }, text: '#EXTM3U\n#EXTINF:6,\nseg.ts\n', finalUrl: 'https://cdn.example/v/index.m3u8' };
  svc._select = async (payload) => {
    if (payload.d) throw Object.assign(new Error('No working source for this episode right now'), { status: 404 });
    return winner;
  };
  const token = svc.playToken({ id: 'x', episode: 2, option: 'original', group: { Referer: 'https://u/' } });
  const app = createApp();
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/play/${token}/index.m3u8`, { headers: { Referer: 'https://u/' } });
    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /\/hls\/[^/]+\/seg\.ts$/m);
  } finally {
    svc._select = original;
    server.close();
  }
});

test('strict FFmpeg detection by libavformat version', () => {
  const { strictFfmpeg } = require('../server');
  assert.ok(strictFfmpeg('Lavf/61.7.100'));
  assert.ok(strictFfmpeg('Lavf/62.3.100'));
  assert.ok(!strictFfmpeg('Lavf/61.1.100'));
  assert.ok(!strictFfmpeg('libmpv'));
  assert.ok(!strictFfmpeg(undefined));
});

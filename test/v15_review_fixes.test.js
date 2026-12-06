const test = require('node:test');
const assert = require('node:assert/strict');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const SourceHealth = require('../lib/services/source_health');
const Api = require('../lib/clients/miruro_api_client');
const { StreamHandler, SubtitlesHandler } = require('../lib/handlers');
const express = require('express');
const config = require('../lib/config');
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sourceProvider = (provider, host) => ({ provider, servers: [{ server: 'a', headers: {}, streams: [{ url: `https://${host}/master.m3u8`, format: 'hls' }] }] });
const payload = { a: 'a', e: 1, t: 'original' };
const sources = providers => ({ tracks: [{ track: 'ssub', providers }], __fetchedAt: Date.now() });
function world(api, health = new SourceHealth(), excludedProviders = [], fetch) {
  const calls = [];
  const proxy = new HlsProxy({ secret: 'probe', ttlSeconds: 600, baseUrl: () => 'https://addon.example', logger,
    health, assertPublicUrl: async () => {}, fetch: fetch || (async url => {
      calls.push(url);
      if (url.includes('dead.example')) return new Response('gone', { status: 404 });
      if (url.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXTINF:6,\nhttps://segment.example/a.ts\n#EXT-X-ENDLIST\n');
      return new Response(Buffer.alloc(188, 1), { status: 206 });
    }) });
  return { proxy, calls, service: new PlaybackService({ api, proxy, health, excludedProviders, logger }) };
}

test('benched sources recover after eligible sources fail without retrying failed candidates', async () => {
  const health = new SourceHealth();
  for (let i = 0; i < 3; i++) health.recordFailure({ provider: 'icarus', url: 'https://other.example/a', error: 'denied' });
  const data = sources([sourceProvider('icarus', 'good.example'), sourceProvider('anikoto', 'dead.example')]);
  const { service, calls } = world({ getPlayback: async () => data }, health);
  assert.match(await service.resolve(payload), /EXTM3U/);
  assert(calls.some(url => url.includes('good.example')));
  assert.equal(calls.filter(url => url.includes('dead.example')).length, 1);
});

for (const route of ['server', 'cloudflare', 'direct']) {
  test(`discovery promotion restores ${route} streams only when the route proxies video`, async () => {
    const health = new SourceHealth();
    health.discovery.promoted = ['kickassanime'];
    const provider = sourceProvider('kickassanime', 'good.example');
    provider.subtitles = [{ language: 'en', file: 'https://subs.example/en.vtt' }];
    const data = sources([provider]);
    const api = { getPlayback: async () => data, getAnime: async () => ({}) };
    const { service, proxy } = world(api, health, ['kickassanime']);
    service.prewarm = () => null;
    const cfg = { ...config, streams: { ...config.streams, excludedProviders: ['kickassanime'] } };
    const handler = new StreamHandler({ api, logger, config: cfg, proxy, playback: service,
      resolver: { resolve: async () => ({ id: 'a', episode: 1 }) } });
    const result = await handler.handle({ type: 'anime', id: 'miruro:a:1', config: { route, subs: 'stremio' } });
    assert.equal(result.streams.length, route === 'direct' ? 0 : 1);
    if (route !== 'direct') assert.equal(result.streams[0].subtitles.length, 1);
  });
}

test('discovery promotion restores the proxied subtitle resource', async () => {
  const health = new SourceHealth();
  health.discovery.promoted = ['kickassanime'];
  const provider = sourceProvider('kickassanime', 'good.example');
  provider.subtitles = [{ language: 'en', file: 'https://subs.example/en.vtt' }];
  const api = { getPlayback: async () => sources([provider]) };
  const { proxy } = world(api, health, ['kickassanime']);
  const handler = new SubtitlesHandler({ api, logger, proxy,
    config: { ...config, streams: { ...config.streams, excludedProviders: ['kickassanime'] } },
    resolver: { resolve: async () => ({ id: 'a', episode: 1 }) } });
  const result = await handler.handle({ type: 'anime', id: 'kitsu:1:1' });
  assert.equal(result.subtitles.length, 1);
});

test('incompatible sources do not lock out a benched multi-audio source', async () => {
  const health = new SourceHealth();
  for (let i = 0; i < 3; i++) health.recordFailure({ provider: 'icarus', url: 'https://other.example/a', error: 'denied' });
  const data = sources([sourceProvider('icarus', 'dual.example'), sourceProvider('anikoto', 'single.example')]);
  const calls = [];
  const { service } = world({ getPlayback: async () => data }, health, [], async url => {
    calls.push(url);
    if (url.endsWith('master.m3u8')) {
      return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",NAME="Japanese",URI="ja.m3u8"\n' +
        (url.includes('dual.example') ? '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",URI="en.m3u8"\n' : '') +
        '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n');
    }
    return url.endsWith('.m3u8') ? new Response('#EXTM3U\n#EXTINF:6,\na.ts\n#EXT-X-ENDLIST\n')
      : new Response(Buffer.alloc(188, 1), { status: 206 });
  });
  for (let i = 0; i < 3; i++) {
    assert.match(await service.resolve({ ...payload, t: 'multi' }), /EXTM3U/);
    service.choices.delete(service._keyFor({ ...payload, t: 'multi' }));
  }
  assert(calls.some(url => url.includes('dual.example')));
  assert.equal(health.providers.get('anikoto'), undefined, 'incompatibility is not a health failure');
});

test('click-time selection probes the shared stale copy and preserves its source age', async () => {
  const memo = new Map();
  const api = new Api(config, logger, {
    cacheWrap: async (key, ttl, producer) => {
      if (memo.has(key)) return memo.get(key);
      const value = await producer(); memo.set(key, value); return value;
    },
    cacheGet: async key => memo.get(key),
    cacheSet: async (key, ttl, value) => memo.set(key, value)
  });
  api.request = async () => sources([sourceProvider('icarus', 'good.example')]);
  const listed = await api.getPlayback('a', 1); // No prewarm filled the service-local memo.
  listed.__fetchedAt = Date.now() - 90_000;
  memo.delete('playnow:a:1'); // Its 60-second TTL expires; the 20-minute play:a:1 remains.
  api.request = async () => { throw Object.assign(new Error('Miruro down'), { status: 503 }); };
  assert.equal((await api.getPlayback('a', 1, { staleOk: true })).__stale, true);
  const { service, calls } = world(api);
  assert.match(await service.resolve(payload), /EXTM3U/);
  assert(calls.length > 0);
  assert.equal(service.peek(payload).sourcesAt, listed.__fetchedAt);
});

test('proxied media body resets record a health failure before closing the response', async () => {
  const health = new SourceHealth();
  const { proxy } = world({}, health, [], async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(188));
      setTimeout(() => controller.error(new Error('upstream reset mid-body')), 20);
    }
  }), { status: 200 }));
  const app = express();
  app.get('/hls/:token/:name', proxy.middleware());
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const token = proxy.sign('https://segment.example/a.ts', {}, undefined, 'media');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/hls/${token}/seg.ts`);
    assert.equal(response.status, 200);
    await assert.rejects(response.arrayBuffer());
    assert.equal(health.hosts.get('segment.example')?.lastFailure, 'media');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('a segment-host failure after restore forces a fresh winner probe', async () => {
  const previous = new SourceHealth();
  for (let i = 0; i < 30; i++) previous.recordSuccess({ provider: 'icarus', url: 'https://segment.example/a.ts' });
  const health = new SourceHealth();
  health.restore(previous.toJSON());
  const { service, calls } = world({ getPlayback: async () => sources([sourceProvider('icarus', 'good.example')]) }, health);
  await service.resolve(payload);
  health.recordFailure({ url: 'https://segment.example/b.ts', error: 'denied' });
  const before = calls.length;
  await service.resolve(payload);
  assert(calls.length > before, 'the remembered winner must be rechecked');
});

for (const cache of ['shared', 'local']) {
  test(`failed probes of ${cache} stale sources still allow a genuine refresh`, async () => {
    const memo = new Map();
    const api = new Api(config, logger, {
      cacheWrap: async (key, ttl, producer) => {
        if (memo.has(key)) return memo.get(key);
        const value = await producer(); memo.set(key, value); return value;
      },
      cacheGet: async key => memo.get(key),
      cacheSet: async (key, ttl, value) => memo.set(key, value)
    });
    api.request = async () => sources([sourceProvider('icarus', 'dead.example')]);
    const listed = await api.getPlayback('a', 1);
    memo.delete('playnow:a:1');
    if (cache === 'local') memo.delete('play:a:1');
    let requests = 0;
    api.request = async () => {
      if (++requests === 1) throw Object.assign(new Error('temporary outage'), { status: 503 });
      return sources([sourceProvider('icarus', 'good.example')]);
    };
    const { service, calls } = world(api);
    if (cache === 'local') service.keptPlayback.set('a|1', listed);
    assert.match(await service.resolve(payload), /EXTM3U/);
    assert.equal(requests, 2, 'fresh lookup must run even though stale data is only milliseconds old');
    assert(calls.some(url => url.includes('dead.example')));
    assert(calls.some(url => url.includes('good.example')));
  });
}

test('restore clears saved sequences but retains durable health and current-process events', () => {
  const previous = new SourceHealth();
  previous.recordSuccess({ provider: 'icarus', url: 'https://segment.example/a.ts', ms: 150 });
  for (let i = 0; i < 3; i++) {
    previous.recordFailure({ provider: 'icarus', url: 'https://segment.example/a.ts', error: 'denied' });
  }
  previous.recordFailure({ provider: 'anikoto', url: 'https://current.example/a.ts', error: 'denied' });
  const saved = JSON.parse(JSON.stringify(previous.toJSON()));
  const health = new SourceHealth();
  health.recordSuccess({ provider: 'anikoto', url: 'https://current.example/a.ts', ms: 100 });
  const current = { ...health.hosts.get('current.example') };
  const seq = health.seq;
  health.restore(saved);
  for (const [map, key, entry] of [
    [health.hosts, 'segment.example', saved.hosts['segment.example']],
    [health.providers, 'icarus', saved.providers.icarus]
  ]) {
    const { okSeq, failSeq, ...durable } = map.get(key);
    const { okSeq: oldOk, failSeq: oldFail, ...expected } = entry;
    assert.equal(okSeq || 0, 0);
    assert.equal(failSeq || 0, 0);
    assert.deepEqual(durable, expected);
  }
  assert.equal(health.seq, seq);
  assert.deepEqual(health.hosts.get('current.example'), current);
});

for (const outcome of ['idle', 'viewer']) {
  test(`media ${outcome === 'idle' ? 'idle timeout records health' : 'viewer cancellation leaves health unchanged'}`, async t => {
    const { Writable } = require('node:stream');
    const health = new SourceHealth();
    const controller = new AbortController();
    let received;
    const firstBytes = new Promise(resolve => { received = resolve; });
    const res = new Writable({ write(chunk, encoding, done) { received(); done(); } });
    res.status = () => res;
    res.setHeader = () => {};
    res.removeHeader = () => {};
    const { proxy } = world({}, health, [], async (url, init) => new Response(new ReadableStream({
      start(body) {
        body.enqueue(new Uint8Array(188));
        init.signal.addEventListener('abort', () => body.error(init.signal.reason), { once: true });
      }
    })));
    let idle;
    const realSetTimeout = global.setTimeout;
    t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
      if (ms === 30000) idle = fn;
      return realSetTimeout(fn, ms, ...args);
    });
    const target = { url: 'https://segment.example/a.ts', headers: {}, kind: 'm' };
    const piping = proxy._pipeMedia({ headers: {}, method: 'GET' }, res, target, controller);
    await firstBytes;
    if (outcome === 'idle') idle();
    else { controller.abort(); res.destroy(); }
    await piping;
    assert.equal(health.hosts.get('segment.example')?.lastFailure, outcome === 'idle' ? 'timeout' : undefined);
    if (outcome === 'idle') assert.equal(health.hosts.get('segment.example').n, 1, 'count once despite the abort error');
  });
}

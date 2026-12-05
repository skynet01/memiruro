const test = require('node:test');
const assert = require('node:assert');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const { availableOptions, candidatesFor, flattenSources, softSubSubtitles } = PlaybackService;

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const server = (name, url, headers = { Referer: 'https://r/' }) => ({ server: name, headers, streams: [{ url, format: 'hls' }] });
const playback = {
  tracks: [
    { track: 'dub', providers: [{ provider: 'anikoto', servers: [server('HD-1', 'https://dub-slow/m.m3u8'), server('HD-2', 'https://dub-fast/m.m3u8')] }] },
    { track: 'ssub', providers: [
      { provider: 'kickassanime', servers: [server('Vid', 'https://kaa/m.m3u8')] },
      { provider: 'anikoto', subtitles: [{ language: 'en', file: 'https://s/a.vtt', label: 'English' }], servers: [server('V1', 'https://ss-anikoto/m.m3u8', { Referer: 'https://megaplay.buzz/' })] },
      { provider: 'icarus', subtitles: [{ language: 'en', file: 'https://s/i.jpeg', label: 'English (ASS)' }], servers: [server('c1', 'https://ss-icarus/m.m3u8', { Referer: 'https://u/', Origin: 'https://u' })] }
    ] },
    { track: 'sub', providers: [{ provider: 'icarus', servers: [server('h1', 'https://hard-broken/m.m3u8'), server('h2', 'https://hard-ok/m.m3u8')] }] }
  ]
};

test('options: original (hard subs), soft subs and dub', () => {
  assert.deepStrictEqual(availableOptions(playback, ['kickassanime']).map(o => o.option), ['original', 'softsub', 'dub']);
  const softOnly = { tracks: [playback.tracks[1]] };
  assert.deepStrictEqual(availableOptions(softOnly).map(o => o.option), ['softsub']);
});

test('original prefers hard subs, then soft subs; preferred provider first', () => {
  const sources = flattenSources(playback, ['kickassanime']);
  assert.deepStrictEqual(candidatesFor(sources, 'original').map(s => s.url),
    ['https://hard-broken/m.m3u8', 'https://hard-ok/m.m3u8', 'https://ss-icarus/m.m3u8', 'https://ss-anikoto/m.m3u8']);
  assert.deepStrictEqual(candidatesFor(sources, 'softsub', 'anikoto').map(s => s.provider), ['anikoto', 'icarus']);
});

test('soft-sub subtitles come from the best provider with matching headers', () => {
  const subs = softSubSubtitles(playback, ['kickassanime']);
  assert.strictEqual(subs.provider, 'icarus');
  assert.deepStrictEqual(subs.headers, { Referer: 'https://u/', Origin: 'https://u' });
});

function cdn({ delays = {}, broken = [], emptyBody = [] } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(url);
    const host = new URL(url).host;
    await new Promise((r, j) => {
      const t = setTimeout(r, delays[host] || 1);
      init.signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); });
    });
    if (broken.includes(host)) return new Response('nope', { status: 403 });
    if (url.endsWith('m.m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n', { status: 200 });
    if (url.endsWith('v.m3u8')) return new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n', { status: 200 });
    if (emptyBody.includes(host)) return new Response(new ReadableStream({ start() {} }), { status: 206 });
    return new Response('x', { status: 206 });
  };
  return { fetch, calls };
}

function service(fetch, getPlayback) {
  const proxy = new HlsProxy({ secret: 'k', baseUrl: () => 'https://pub', ttlSeconds: 600, fetch, assertPublicUrl: async u => new URL(u), logger });
  return new PlaybackService({
    api: { getPlayback: getPlayback || (async () => playback) },
    proxy, logger, excludedProviders: ['kickassanime']
  });
}

test('picks the fastest working source and serves its rewritten playlist', async () => {
  const { fetch } = cdn({ delays: { 'dub-slow': 200, 'dub-fast': 5 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 1, t: 'dub' });
  assert.match(playlist, /^#EXTM3U/);
  const token = playlist.match(/\/hls\/([^/]+)\//)[1];
  assert.strictEqual(svc.proxy.verify(token).url, 'https://dub-fast/v.m3u8');
});

test('falls back past broken sources, and remembers the winner', async () => {
  const { fetch, calls } = cdn({ broken: ['hard-broken'], delays: { 'hard-broken': 1 } });
  const svc = service(fetch);
  const first = await svc.resolve({ a: 'x', e: 1, t: 'original' });
  const winner = svc.proxy.verify(first.match(/\/hls\/([^/]+)\//)[1]).url;
  assert.ok(!winner.includes('hard-broken'));
  const before = calls.length;
  await svc.resolve({ a: 'x', e: 1, t: 'original' });
  assert.strictEqual(calls.length - before, 3, 'second click re-probes only the remembered source (master, variant, segment)');
});

test('refetches sources once when every cached source fails', async () => {
  const { fetch } = cdn({ broken: ['dub-slow', 'dub-fast'] });
  const freshPlayback = { tracks: [{ track: 'dub', providers: [{ provider: 'anikoto', servers: [server('new', 'https://dub-new/m.m3u8')] }] }] };
  const seen = [];
  const svc = service(fetch, async (id, ep, { fresh } = {}) => { seen.push(!!fresh); return fresh ? freshPlayback : playback; });
  const playlist = await svc.resolve({ a: 'x', e: 1, t: 'dub' });
  assert.deepStrictEqual(seen, [false, true]);
  assert.match(playlist, /#EXTM3U/);
});

test('no working source -> 404 ProxyError', async () => {
  const { fetch } = cdn({ broken: ['dub-slow', 'dub-fast'] });
  const svc = service(fetch);
  await assert.rejects(svc.resolve({ a: 'x', e: 1, t: 'dub' }), e => e.status === 404);
});

test('a slower working hard-sub source beats a faster soft-sub one for "original"', async () => {
  const { fetch } = cdn({ delays: { 'hard-broken': 80, 'hard-ok': 80, 'ss-icarus': 1, 'ss-anikoto': 1 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 2, t: 'original' });
  const url = svc.proxy.verify(playlist.match(/\/hls\/([^/]+)\//)[1]).url;
  assert.match(url, /^https:\/\/hard-/);
});

test('soft-sub option stays on the provider whose subtitles were attached', async () => {
  const { fetch } = cdn({ delays: { 'ss-icarus': 1, 'ss-anikoto': 60 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 3, t: 'softsub', p: 'anikoto' });
  assert.match(svc.proxy.verify(playlist.match(/\/hls\/([^/]+)\//)[1]).url, /ss-anikoto/);
});

test('a source that sends headers but no bytes cannot win', async () => {
  const { fetch } = cdn({ emptyBody: ['dub-fast'], delays: { 'dub-fast': 1, 'dub-slow': 40 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 4, t: 'dub' });
  assert.match(svc.proxy.verify(playlist.match(/\/hls\/([^/]+)\//)[1]).url, /dub-slow/);
});

test('semaphore caps concurrent work and rejects excess waiters', async () => {
  const { Semaphore } = PlaybackService;
  const sem = new Semaphore(1, 1);
  await sem.acquire();
  const waiter = sem.acquire();
  await assert.rejects(sem.acquire(), e => e.status === 503);
  sem.release();
  await waiter;
  sem.release();
  assert.strictEqual(sem.active, 0);
});

test('a probe whose playlist body stalls is abandoned at the probe deadline', async () => {
  const fetch = async (url, init) => {
    const host = new URL(url).host;
    if (host === 'dub-slow') {
      // headers, part of a playlist, then nothing
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('#EXTM3U\n')); } }), { status: 200 });
    }
    return cdn().fetch(url, init);
  };
  const svc = service(async (url, init) => {
    if (new URL(url).host === 'dub-fast') return new Response('nope', { status: 403 });
    return fetch(url, init);
  });
  // AbortSignal.timeout timers are unref'd; in production the HTTP server keeps the loop alive.
  const keepAlive = setInterval(() => {}, 1000);
  const started = Date.now();
  try {
    await assert.rejects(svc.resolve({ a: 'stall', e: 1, t: 'dub' }), e => e.status === 404 || e.status === 504);
  } finally {
    clearInterval(keepAlive);
  }
  assert.ok(Date.now() - started < 30000, `took ${Date.now() - started}ms`);
});

test('when every source is marked bad they are probed again instead of 404ing', async () => {
  const { fetch } = cdn();
  const svc = service(fetch);
  for (const s of flattenSources(playback)) svc.bad.set(`${s.track}|${s.provider}|${s.server}|${s.url}`, true);
  const playlist = await svc.resolve({ a: 'x', e: 9, t: 'dub' });
  assert.match(playlist, /#EXTM3U/);
});

test('only Referer and Origin are forwarded from upstream headers', () => {
  const { pickHeaders } = PlaybackService;
  assert.deepStrictEqual(pickHeaders({ Referer: 'r', Origin: 'o', Cookie: 'c', 'X-Evil': 'e' }), { Referer: 'r', Origin: 'o' });
});

test('rankDirect returns working sources fastest first, skipping broken ones', async () => {
  const { fetch } = cdn({ broken: ['hard-broken'], delays: { 'hard-ok': 5 } });
  const svc = service(fetch);
  const ranked = await svc.rankDirect({ id: 'x', episode: 1, option: 'original' });
  assert.deepStrictEqual(ranked.map(s => s.url), ['https://hard-ok/m.m3u8']);
  const dub = await svc.rankDirect({ id: 'x', episode: 1, option: 'dub' });
  assert.deepStrictEqual(dub.map(s => s.url).sort(), ['https://dub-fast/m.m3u8', 'https://dub-slow/m.m3u8']);
});

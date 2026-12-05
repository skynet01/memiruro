const test = require('node:test');
const assert = require('node:assert');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const { availableOptions, candidatesFor, flattenSources, softSubSubtitles } = PlaybackService;

const logger = { debug() {}, info() {}, warn() {}, error() {} };
// Token of the first variant/segment line (subtitle renditions come first in the playlist).
const firstToken = text => text.split('\n').find(l => l && !l.startsWith('#')).match(/\/hls\/([^/]+)\//)[1];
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

test('options: original and dub', () => {
  assert.deepStrictEqual(availableOptions(playback, ['kickassanime']).map(o => o.option), ['original', 'dub', 'multi']);
  assert.ok(availableOptions(playback, ['kickassanime'])[2].candidate, 'multi-audio is only a candidate until a source proves it');
  const softOnly = { tracks: [playback.tracks[1]] };
  assert.deepStrictEqual(availableOptions(softOnly).map(o => o.option), ['original']);
  assert.strictEqual(availableOptions(softOnly)[0].softSubs, true);
});

test('original prefers soft-sub encodes, then burned-in; preferred provider first', () => {
  const sources = flattenSources(playback, ['kickassanime']);
  assert.deepStrictEqual(candidatesFor(sources, 'original').map(s => s.url),
    ['https://ss-icarus/m.m3u8', 'https://ss-anikoto/m.m3u8', 'https://hard-broken/m.m3u8', 'https://hard-ok/m.m3u8']);
  assert.deepStrictEqual(candidatesFor(sources, 'original', 'anikoto').map(s => s.provider).slice(0, 2), ['anikoto', 'icarus']);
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
  const token = firstToken(playlist);
  assert.strictEqual(svc.proxy.verify(token).url, 'https://dub-fast/v.m3u8');
});

test('falls back past broken sources, and a fresh winner is reused without probing', async () => {
  const { fetch, calls } = cdn({ broken: ['ss-icarus', 'ss-anikoto', 'hard-broken'] });
  const svc = service(fetch);
  const first = await svc.resolve({ a: 'x', e: 1, t: 'original' });
  const winner = svc.proxy.verify(firstToken(first)).url;
  assert.match(winner, /hard-ok/);
  const before = calls.length;
  await svc.resolve({ a: 'x', e: 1, t: 'original' });
  assert.strictEqual(calls.length - before, 0, 'served from the fresh choice');
});

test('refetches sources once when every cached source fails', async () => {
  const { fetch } = cdn({ broken: ['dub-slow', 'dub-fast'] });
  const freshPlayback = { tracks: [{ track: 'dub', providers: [{ provider: 'anikoto', servers: [server('new', 'https://dub-new/m.m3u8')] }] }] };
  const seen = [];
  const svc = service(fetch, async (id, ep, { fresh } = {}) => { seen.push(!!fresh); return fresh ? freshPlayback : { ...playback, __fetchedAt: Date.now() - 30000 }; });
  const playlist = await svc.resolve({ a: 'x', e: 1, t: 'dub' });
  assert.deepStrictEqual(seen, [false, true]);
  assert.match(playlist, /#EXTM3U/);
});

test('no working source -> 404 ProxyError', async () => {
  const { fetch } = cdn({ broken: ['dub-slow', 'dub-fast'] });
  const svc = service(fetch);
  await assert.rejects(svc.resolve({ a: 'x', e: 1, t: 'dub' }), e => e.status === 404);
});

test('a slower working soft-sub source beats a faster burned-in one for "original"', async () => {
  const { fetch } = cdn({ delays: { 'hard-broken': 1, 'hard-ok': 1, 'ss-icarus': 80, 'ss-anikoto': 80 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 2, t: 'original' });
  const url = svc.proxy.verify(firstToken(playlist)).url;
  assert.match(url, /^https:\/\/ss-/);
});

test('soft-sub option stays on the provider whose subtitles were attached', async () => {
  const { fetch } = cdn({ delays: { 'ss-icarus': 1, 'ss-anikoto': 60 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 3, t: 'softsub', p: 'anikoto' });
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /ss-anikoto/);
});

test('a source that sends headers but no bytes cannot win', async () => {
  const { fetch } = cdn({ emptyBody: ['dub-fast'], delays: { 'dub-fast': 1, 'dub-slow': 40 } });
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 4, t: 'dub' });
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /dub-slow/);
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

test('direct tokens only pick sources with the same headers, and return absolute URLs', async () => {
  const { fetch } = cdn({ delays: { 'ss-icarus': 1, 'ss-anikoto': 40 } });
  const svc = service(fetch);
  const payload = svc.proxy.verifyPayload(svc.playToken({ id: 'x', episode: 5, option: 'original', group: { Referer: 'https://megaplay.buzz/' } }));
  const absolute = await svc.resolve(payload, { absolute: true });
  assert.match(absolute, /^#EXTM3U/);
  assert.match(absolute, /^https:\/\/ss-anikoto\/v\.m3u8$/m, 'only the megaplay-header source is eligible; URLs absolute');
  assert.ok(absolute.split('\n').filter(l => l && !l.startsWith('#')).every(l => !l.includes('/hls/')), 'video lines are absolute source URLs');
  const proxied = await svc.resolve(payload, { base: 'https://srv' });
  assert.match(proxied, /^https:\/\/srv\/hls\//m, 'same selection can be served proxied as a fallback');
});

test('headerGroups splits an option by required headers, best first', () => {
  const { headerGroups } = PlaybackService;
  const groups = headerGroups(playback, 'original', undefined, ['kickassanime']);
  assert.deepStrictEqual(groups.map(g => [g.headers.Referer, g.providers.join(), g.sources]), [
    ['https://u/', 'icarus', 1],
    ['https://megaplay.buzz/', 'anikoto', 1],
    ['https://r/', 'icarus', 2]
  ]);
});

test('subtitles: original uses the soft-sub set, dub its own provider or borrows', () => {
  const { subtitlesForOption } = PlaybackService;
  const orig = subtitlesForOption(playback, 'original', ['kickassanime']);
  assert.deepStrictEqual([orig.provider, orig.prefer], ['icarus', 'icarus']);
  const borrowed = subtitlesForOption(playback, 'dub', ['kickassanime']);
  assert.deepStrictEqual([borrowed.provider, borrowed.prefer], ['icarus', null]);
  const withDubSubs = { tracks: [...playback.tracks, { track: 'dub', providers: [{ provider: 'aniwaves', subtitles: [{ language: 'en', file: 'https://s/d.vtt' }], servers: [server('x', 'https://dub-aw/m.m3u8')] }] }] };
  const own = subtitlesForOption(withDubSubs, 'dub', ['kickassanime']);
  assert.deepStrictEqual([own.provider, own.prefer], ['aniwaves', 'aniwaves']);
});

test('multi-audio only picks a source whose playlist carries both audio languages', async () => {
  const multiMaster = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",NAME="Japanese",DEFAULT=YES,URI="ja.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",URI="en.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="de",NAME="German",URI="de.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n';
  const base = cdn({ delays: { 'dub-fast': 1, 'dub-slow': 30 } });
  const fetch = async (url, init) => (url === 'https://dub-slow/m.m3u8' ? new Response(multiMaster, { status: 200 }) : base.fetch(url, init));
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 7, t: 'multi' });
  assert.deepStrictEqual([...playlist.matchAll(/TYPE=AUDIO[^\n]*LANGUAGE="(\w+)"/g)].map(m => m[1]), ['ja', 'en'], 'German dropped, both kept');
});

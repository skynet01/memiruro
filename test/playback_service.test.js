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

test('cached playback winners evict old entries under a byte budget', () => {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger });
  const text = '#EXTM3U\n' + 'x'.repeat(3 * 1024 * 1024);
  const payload = a => ({ a, e: 1, t: 'original' });
  for (const id of ['first', 'second', 'third']) {
    service._remember(service._keyFor(payload(id)), { text, source: { url: 'https://cdn.example/playlist.m3u8' } });
  }
  assert.strictEqual(service.peek(payload('first')), null);
  assert.strictEqual(service.peek(payload('second'))?.text, text);
  assert.strictEqual(service.peek(payload('third'))?.text, text);
});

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

test('a fast HTTP 200 error page loses to a working backup', async () => {
  const { fetch } = cdn({ delays: { 'dub-fast': 2, 'dub-slow': 30 } });
  const svc = service((url, init) => url === 'https://dub-fast/seg0.ts'
    ? new Response('<html><title>CDN unavailable</title></html>') : fetch(url, init));
  const body = await svc.resolve({ a: 'backup', e: 1, t: 'dub' });
  assert.match(svc.proxy.verify(firstToken(body)).url, /dub-slow/);
});

test('playback probe reads the MPEG timestamp across network chunks', async () => {
  const head = Buffer.alloc(188, 0xff);
  head.set([0x47, 0x40, 0x00, 0x10]);
  const pes = Buffer.alloc(188, 0xff);
  pes.set([0x47, 0x41, 0, 0x10, 0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21, 0, 7, 0xd8, 0x61]);
  const { fetch } = cdn();
  const svc = service((url, init) => !url.endsWith('/seg0.ts') ? fetch(url, init) : Promise.resolve(new Response(new ReadableStream({
    start(controller) { controller.enqueue(head); controller.enqueue(pes); controller.close(); }
  }))));
  const args = { a: 'pts', e: 1, t: 'dub' };
  await svc.resolve(args);
  assert.strictEqual(svc.peek(args)?.pts, require('../lib/services/playlist_tools').firstTsPts(pes));
  assert.notStrictEqual(svc.peek(args)?.pts, null);
});

test('a multi-audio capability miss does not penalize the same source for Original', async () => {
  const { fetch } = cdn();
  const sources = { tracks: [
    { track: 'ssub', providers: [{ provider: 'icarus', servers: [server('soft', 'https://soft/m.m3u8')] }] },
    { track: 'raw', providers: [{ provider: 'anikoto', servers: [server('raw', 'https://raw/m.m3u8')] }] }
  ] };
  const svc = service(fetch, async () => sources);
  await assert.rejects(svc.resolve({ a: 'capability', e: 1, t: 'multi' }), /No working source/);
  const result = await svc.resolve({ a: 'capability', e: 1, t: 'original' });
  assert.match(svc.proxy.verify(firstToken(result)).url, /https:\/\/soft\//);
});

test('speculative selections leave slots available for simultaneous watch requests', async () => {
  const { fetch } = cdn();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Set();
  const svc = service(fetch, async id => {
    started.add(id);
    if (id.startsWith('warm')) await held;
    return playback;
  });
  const warm = Array.from({ length: 8 }, (_, i) => svc.prewarm({ a: 'warm-' + i, e: 1, t: 'dub' })).filter(Boolean);
  const clicks = Array.from({ length: 3 }, (_, i) => svc.resolve({ a: 'click-' + i, e: 1, t: 'dub' }));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual([...started].filter(id => id.startsWith('click')).length, 3);
    await Promise.all(clicks);
  } finally {
    release();
    await Promise.allSettled([...warm, ...clicks]);
  }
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
  for (const s of flattenSources(playback)) svc.bad.set(`${s.track}|${s.provider}|${s.server}|${s.url}|auto`, true);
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
  const fetch = async (url, init) => (url === 'https://dub-slow/m.m3u8' ? new Response(multiMaster, { status: 200 })
    // The probe also loads the audio rendition the player starts with.
    : /\/(ja|en|de)\.m3u8$/.test(url) ? new Response('#EXTM3U\n#EXTINF:6,\naudio0.ts\n', { status: 200 })
      : base.fetch(url, init));
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'x', e: 7, t: 'multi' });
  assert.deepStrictEqual([...playlist.matchAll(/TYPE=AUDIO[^\n]*LANGUAGE="(\w+)"/g)].map(m => m[1]), ['ja', 'en'], 'German dropped, both kept');
});

test('skip ranges belong to the selected provider and encode', () => {
  const { flattenSources } = PlaybackService;
  const item = { tracks: [{
    track: 'ssub',
    provider_skip_times: [
      { provider: 'icarus', track: 'dub', kind: 'outro', start: 60, end: 80 },
      { provider: 'icarus', track: 'ssub', kind: 'intro', start: 1, end: 10 }
    ],
    providers: [
      { provider: 'icarus', intro: { start: 0, end: 5 }, servers: [server('a', 'https://a/m.m3u8')] },
      { provider: 'anikoto', intro: { start: 12, end: 25 }, servers: [server('b', 'https://b/m.m3u8')] }
    ]
  }] };
  assert.deepStrictEqual(flattenSources(item).map(s => s.skip), [
    { intro: [1, 10] }, { intro: [12, 25] }
  ]);
});

test('Direct auto-skip signs aligned media playlists and keeps segments on the CDN', async () => {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://addon.example/miruro', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger });
  const source = { url: 'https://cdn.example/main.m3u8', headers: {}, skip: { intro: [0, 6], outro: [12, 18] } };
  const media = '#EXTM3U\n#EXTINF:6,\nfirst.jpg\n#EXTINF:6,\nnext.jpg\n#EXT-X-ENDLIST';
  proxy.fetchPlaylist = async url => ({ text: media, finalUrl: url });
  service._select = async () => ({
    finalUrl: source.url, source,
    text: '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",URI="a.m3u8"\n' +
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="en",URI="s.m3u8"\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a",SUBTITLES="s"\nv.m3u8\n'
  });
  const master = await service.resolve({ t: 'original', sk: 'intro' }, { absolute: true });
  assert.match(master, /TYPE=SUBTITLES[^\n]+URI="https:\/\/cdn.example\/s.m3u8"/);
  const signed = [...master.matchAll(/\/hls\/([^/]+)\//g)].map(m => proxy.verify(m[1]));
  assert.deepStrictEqual(signed.map(s => [s.url, s.direct, s.cuts]), [
    ['https://cdn.example/a.m3u8', true, [[0, 6]]],
    ['https://cdn.example/v.m3u8', true, [[0, 6]]]
  ]);
  const child = proxy.rewritePlaylist(media, signed[1].url, {}, undefined, undefined, signed[1]);
  assert.match(child, /#EXTINF:6,\nhttps:\/\/cdn.example\/next.jpg/);
  assert.doesNotMatch(child, /first\.jpg|\/hls\//);
  const changed = media.replace('#EXTINF:6,\nfirst.jpg', '#EXTINF:6,\n#EXT-X-BYTERANGE:40@0\nfirst.jpg');
  assert.throws(() => proxy.rewritePlaylist(changed, signed[1].url, {}, undefined, undefined, signed[1]), /skip timing changed/);
});

test('auto-skip preserves the complete master when an audio rendition cannot be cut', async () => {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://addon.example', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger });
  const url = 'https://cdn.example/main.m3u8';
  const media = '#EXTM3U\n#EXTINF:6,\nfirst.ts\n#EXTINF:6,\nnext.ts\n#EXT-X-ENDLIST';
  proxy.fetchPlaylist = async url => ({
    finalUrl: url,
    text: url.endsWith('/audio.m3u8') ? media.replace('first.ts', '#EXT-X-BYTERANGE:40@0\nfirst.ts') : media
  });
  service._select = async () => ({
    finalUrl: url, source: { url, headers: {}, skip: { intro: [0, 6] } },
    text: '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",URI="audio.m3u8"\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nvideo.m3u8\n'
  });
  const master = await service.resolve({ t: 'original', sk: 'intro' }, { absolute: true });
  assert.match(master, /https:\/\/cdn.example\/audio.m3u8/);
  assert.match(master, /https:\/\/cdn.example\/video.m3u8/);
  assert.doesNotMatch(master, /\/hls\//);
});

test('playlist subtitles wrap a media-only winner in a master', async () => {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://addon.example', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger });
  const url = 'https://cdn.example/video.m3u8';
  service._select = async () => ({
    finalUrl: url, source: { url, headers: {} },
    text: '#EXTM3U\n#EXTINF:6,\nsegment.jpg\n#EXT-X-ENDLIST\n',
    subs: { subtitles: [{ file: 'https://cdn.example/sub.vtt', language: 'en' }], headers: {} }
  });
  const master = await service.resolve({ t: 'original', s: 'playlist' }, { absolute: true });
  assert.match(master, /TYPE=SUBTITLES/);
  assert.match(master, /#EXT-X-STREAM-INF:[^\n]+\nhttps:\/\/cdn.example\/video.m3u8/);
});

test('telemetry counts served plays once, with Direct and fallback paths, excluding prewarms', async () => {
  const Stats = require('../lib/services/playback_stats');
  const svc = service(cdn().fetch);
  svc.stats = new Stats();
  const payload = { a: 'x', e: 1, t: 'dub' };
  await svc.prewarm(payload);
  assert.equal(svc.stats.snapshot().window.selections.ok, 0);
  await svc.resolve(payload);
  const direct = { ...payload, d: 1, r: 'https://r/' };
  await svc.resolve(direct, { absolute: true });
  // No Stremio proxy headers: proxied by design, not a fallback.
  const noProxy = await svc.resolve(direct);
  assert.equal(svc.proxy.verify(firstToken(noProxy)).fallback, false);
  assert.deepEqual(svc.stats.snapshot().window.paths, { direct: 1, fallback: 0, directNoProxy: 1, proxied: 1 });
  assert.equal(svc.stats.snapshot().window.selections.ok, 3);
});

test('telemetry counts a Direct play whose own group fails as a fallback', async () => {
  const Stats = require('../lib/services/playback_stats');
  const svc = service(cdn().fetch);
  svc.stats = new Stats();
  // No source needs these headers, so the Direct group has nothing that works.
  const direct = { a: 'x', e: 1, t: 'dub', d: 1, r: 'https://no-such-group.example/' };
  const text = await svc.resolve(direct, { absolute: true });
  assert.equal(svc.proxy.verify(firstToken(text)).fallback, true);
  assert.deepEqual(svc.stats.snapshot().window.paths, { direct: 0, fallback: 1, directNoProxy: 0, proxied: 0 });
  assert.equal(svc.stats.snapshot().fallbackCap.bytes, Buffer.byteLength(text));
});

test('a HEAD fallback playlist does not consume the daily byte budget', async () => {
  const Stats = require('../lib/services/playback_stats');
  const svc = service(cdn().fetch);
  svc.stats = new Stats();
  await svc.resolve({ a: 'x', e: 1, t: 'dub', d: 1, r: 'https://no-such-group.example/' }, { absolute: true, head: true });
  assert.equal(svc.stats.snapshot().fallbackCap.bytes, 0);
});

test('daily cap rejects Direct group failures, preserves their error, and leaves other routes working until UTC reset', async () => {
  const Stats = require('../lib/services/playback_stats');
  let now = Date.parse('2026-12-05T23:59:59Z');
  const svc = service(cdn().fetch);
  svc.stats = new Stats({ now: () => now, fallbackDailyCapBytes: 10 });
  svc.stats.mediaBytes(10, true);
  const payload = { a: 'x', e: 1, t: 'dub' };
  const direct = { ...payload, d: 1, r: 'https://no-such-group.example/' };
  let original;
  try { await svc._select(direct); } catch (err) { original = err; }
  assert.ok(original);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(svc.resolve(direct, { absolute: true }), err => err.status === original.status && err.message === original.message);
  }
  assert.match(await svc.resolve(payload), /#EXTM3U/);
  assert.match(await svc.resolve(direct), /#EXTM3U/);
  assert.match(await svc.resolve({ ...direct, r: 'https://r/' }, { absolute: true }), /#EXTM3U/);
  now += 1000;
  const fallback = await svc.resolve(direct, { absolute: true });
  assert.equal(svc.proxy.verify(firstToken(fallback)).fallback, true);
});

test('telemetry counts final selection errors and stale playback copies', async () => {
  const Stats = require('../lib/services/playback_stats');
  const svc = service(cdn().fetch, async () => ({ ...playback, __stale: true }));
  svc.stats = new Stats();
  await svc.resolve({ a: 'x', e: 1, t: 'dub' });
  assert.equal(svc.stats.snapshot().window.stale.playCopies, 1);
  svc._pick = async () => { throw Object.assign(new Error('busy'), { status: 503 }); };
  await assert.rejects(svc.resolve({ a: 'x', e: 2, t: 'original' }));
  assert.equal(svc.stats.snapshot().window.selections.byStatus[503], 1);
});

test('an unused background stale lookup does not count as stale playback reuse', async () => {
  const Stats = require('../lib/services/playback_stats');
  const svc = service(cdn().fetch);
  svc.stats = new Stats();
  const payload = { a: 'x', e: 1, t: 'dub' };
  await svc.resolve(payload);
  svc.peek(payload).sourcesAt -= 100000;
  svc.api.getPlayback = async () => ({ ...playback, __stale: true });
  await svc.resolve(payload);
  assert.equal(svc.stats.snapshot().window.stale.playCopies, 0);
});

// Source health in selection, Direct fallback, kept winners and startup work.
const test = require('node:test');
const assert = require('node:assert');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const SourceHealth = require('../lib/services/source_health');

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const firstToken = text => text.split('\n').find(l => l && !l.startsWith('#')).match(/\/hls\/([^/]+)\//)[1];
const server = (name, url, headers = { Referer: 'https://r/' }) => ({ server: name, headers, streams: [{ url, format: 'hls' }] });
const playback = {
  tracks: [
    { track: 'dub', providers: [{ provider: 'anikoto', servers: [server('HD-1', 'https://dub-slow/m.m3u8'), server('HD-2', 'https://dub-fast/m.m3u8')] }] },
    { track: 'ssub', providers: [
      { provider: 'anikoto', servers: [server('V1', 'https://ss-anikoto/m.m3u8', { Referer: 'https://megaplay.buzz/' })] },
      { provider: 'icarus', servers: [server('c1', 'https://ss-icarus/m.m3u8', { Referer: 'https://u/', Origin: 'https://u' })] }
    ] },
    { track: 'sub', providers: [{ provider: 'icarus', servers: [server('h1', 'https://hard-broken/m.m3u8'), server('h2', 'https://hard-ok/m.m3u8')] }] }
  ]
};

function cdn({ delays = {}, broken = [] } = {}) {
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
    return new Response('x', { status: 206 });
  };
  return { fetch, calls };
}

function service(fetch, getPlayback, health = new SourceHealth()) {
  const proxy = new HlsProxy({ secret: 'k', baseUrl: () => 'https://pub', ttlSeconds: 600, fetch, assertPublicUrl: async u => new URL(u), logger });
  return new PlaybackService({ api: { getPlayback: getPlayback || (async () => playback) }, proxy, logger, excludedProviders: ['kickassanime'], health });
}

test('benched providers are skipped, but probed when every candidate is benched', async () => {
  const { fetch, calls } = cdn();
  const health = new SourceHealth();
  for (let i = 0; i < 3; i++) health.recordFailure({ provider: 'icarus', url: 'https://elsewhere/x', error: 'denied' });
  const svc = service(fetch, null, health);
  const playlist = await svc.resolve({ a: 'bench', e: 1, t: 'original' });
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /ss-anikoto/);
  assert.ok(!calls.some(u => u.includes('ss-icarus') || u.includes('hard-')), 'benched provider not probed');

  const onlyIcarus = { tracks: [playback.tracks[2]] };
  const svc2 = service(fetch, async () => onlyIcarus, health);
  const fallback = await svc2.resolve({ a: 'bench-all', e: 1, t: 'original' });
  assert.match(svc2.proxy.verify(firstToken(fallback)).url, /hard-/, 'all benched -> probe anyway');
});

test('probe failures are classified by upstream status and recorded per host', async () => {
  const { fetch } = cdn({ broken: ['dub-fast'] });
  const svc = service(fetch);
  await svc.resolve({ a: 'classify', e: 1, t: 'dub' });
  assert.ok(svc.health.isBenched('host', 'dub-fast'), '403 benches the host');
  assert.strictEqual(svc.health.hosts.get('dub-fast').lastFailure, 'denied');
  const until = svc.bad.entries.get('dub|anikoto|HD-2|https://dub-fast/m.m3u8|auto').until - Date.now();
  assert.ok(until > 5 * 60 * 1000, 'hard refusals keep the long bad mark');
  assert.ok(svc.health.providers.get('anikoto').n >= 1, 'the winner is recorded');
});

test('a Direct entry whose header group has no working source falls back to a proxied playlist', async () => {
  const { fetch } = cdn({ broken: ['ss-anikoto'] });
  const svc = service(fetch);
  const payload = svc.proxy.verifyPayload(svc.playToken({ id: 'fb', episode: 1, option: 'original', group: { Referer: 'https://megaplay.buzz/' } }));
  const playlist = await svc.resolve(payload, { absolute: true, base: 'https://srv' });
  assert.match(playlist, /^https:\/\/srv\/hls\//m, 'proxied, not absolute');
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /ss-icarus/);
  let groupProbes = 0;
  const original = svc._select.bind(svc);
  svc._select = (p) => { if (p.d) groupProbes++; return original(p); };
  await svc.resolve(payload, { absolute: true, base: 'https://srv' });
  assert.strictEqual(groupProbes, 0, 'a group that just failed is not raced again');
});

test('a proxied Direct play is not restricted to its header group', async () => {
  const { fetch } = cdn({ delays: { 'ss-icarus': 1, 'ss-anikoto': 60 } });
  const svc = service(fetch);
  const payload = svc.proxy.verifyPayload(svc.playToken({ id: 'any', episode: 1, option: 'original', group: { Referer: 'https://megaplay.buzz/' } }));
  const playlist = await svc.resolve(payload, { absolute: false, base: 'https://srv' });
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /ss-icarus/, 'fastest source of any group');
});

test('a late click re-checks the remembered winner instead of racing again', async () => {
  const { fetch, calls } = cdn();
  let lookups = 0;
  const svc = service(fetch, async () => { lookups++; return playback; });
  const args = { a: 'late', e: 1, t: 'dub' };
  await svc.resolve(args);
  const entry = svc.peek(args);
  entry.at -= 70 * 1000;
  entry.sourcesAt -= 70 * 1000;
  const before = calls.length;
  await svc.resolve(args);
  const probed = calls.slice(before).filter(u => u.endsWith('/m.m3u8'));
  assert.deepStrictEqual(probed, [entry.source.url], 'only the old winner was probed');
  assert.strictEqual(lookups, 1, 'young source URLs need no new lookup');
});

test('a Miruro failure at click time keeps a working winner', async () => {
  const { fetch } = cdn();
  let down = false;
  const svc = service(fetch, async () => {
    if (down) throw Object.assign(new Error('Miruro API 503: all Miruro mirrors are cooling down'), { status: 503 });
    return { ...playback, __fetchedAt: Date.now() };
  });
  const args = { a: 'keep', e: 1, t: 'dub' };
  await svc.resolve(args);
  const entry = svc.peek(args);
  entry.at -= 2 * 60 * 1000;
  entry.sourcesAt -= 2 * 60 * 1000;
  down = true;
  const playlist = await svc.resolve(args);
  assert.match(playlist, /#EXTM3U/);
  assert.ok(svc.peek(args), 'winner still remembered');
});

test('without a winner, a Miruro failure falls back to the last known sources', async () => {
  const { fetch } = cdn();
  let down = false;
  const svc = service(fetch, async () => {
    if (down) throw Object.assign(new Error('Miruro API 503'), { status: 503 });
    return { ...playback, __fetchedAt: Date.now() };
  });
  await svc.resolve({ a: 'kept', e: 1, t: 'dub' });
  down = true;
  const playlist = await svc.resolve({ a: 'kept', e: 1, t: 'original' });
  assert.match(playlist, /#EXTM3U/);
  await assert.rejects(svc.resolve({ a: 'never-seen', e: 1, t: 'dub' }), e => e.status === 503);
});

test('a playback-time failure on the winner host stops it being reused unchecked', async () => {
  const { fetch, calls } = cdn();
  const svc = service(fetch);
  const args = { a: 'mid', e: 1, t: 'dub' };
  await svc.resolve(args);
  const host = new URL(svc.peek(args).source.url).host;
  let before = calls.length;
  await svc.resolve(args);
  assert.strictEqual(calls.length, before, 'fresh winner served without probing');
  svc.health.recordFailure({ url: `https://${host}/seg9.ts`, error: 'notfound' });
  before = calls.length;
  await svc.resolve(args);
  assert.ok(calls.length > before, 're-probed after the failure');
});

test('the probe loads and remembers the audio rendition the player starts with', async () => {
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",URI="en.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",NAME="Japanese",DEFAULT=YES,URI="ja.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n';
  const base = cdn();
  const fetch = async (url, init) => (url.endsWith('/m.m3u8') ? new Response(master)
    : /\/(ja|en)\.m3u8$/.test(url) ? new Response('#EXTM3U\n#EXTINF:6,\na0.ts\n') : base.fetch(url, init));
  const svc = service(fetch, async () => ({ tracks: [playback.tracks[0]] }));
  await svc.resolve({ a: 'audio', e: 1, t: 'dub' });
  const winner = svc.peek({ a: 'audio', e: 1, t: 'dub' });
  const at = ref => new URL(ref, winner.finalUrl).toString();
  assert.ok(svc.proxy._recallPlaylist(at('en.m3u8'), winner.source.headers), 'Dub keeps English audio, so English is prefetched');
  assert.ok(!svc.proxy._recallPlaylist(at('ja.m3u8'), winner.source.headers));
});

test('a dead audio rendition fails the probe', async () => {
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",DEFAULT=YES,URI="ja.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n';
  const base = cdn();
  const fetch = async (url, init) => (url === 'https://ss-icarus/m.m3u8' ? new Response(master)
    : url.endsWith('/ja.m3u8') ? new Response('gone', { status: 404 }) : base.fetch(url, init));
  const svc = service(fetch);
  const playlist = await svc.resolve({ a: 'dead-audio', e: 1, t: 'original' });
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /ss-anikoto/);
});

test('cut proofs stay on the winner, so a second click skips the cut check', async () => {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://addon.example', ttlSeconds: 60 });
  const svc = new PlaybackService({ api: {}, proxy, logger });
  let checks = 0;
  proxy.alignedCuts = async () => { checks++; return new Map([['https://cdn.example/v.m3u8', [[0, 6]]]]); };
  const winner = {
    finalUrl: 'https://cdn.example/m.m3u8', source: { url: 'https://cdn.example/m.m3u8', headers: {}, skip: { intro: [0, 6] } },
    text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n'
  };
  svc._select = async () => winner;
  await svc.resolve({ t: 'original', sk: 'intro' });
  await svc.resolve({ t: 'original', sk: 'intro' });
  assert.strictEqual(checks, 1);
});

test('stream-list header groups follow health when one is installed', () => {
  const health = new SourceHealth();
  PlaybackService.useHealth(health);
  try {
    for (let i = 0; i < 3; i++) health.recordFailure({ provider: 'icarus', url: 'https://ss-icarus/x', error: 'denied' });
    const groups = PlaybackService.headerGroups(playback, 'original', undefined, ['kickassanime']);
    assert.strictEqual(groups[0].providers[0], 'anikoto', 'benched provider no longer leads');
  } finally {
    PlaybackService.useHealth(null);
  }
});

test('providers promoted by discovery serve proxied plays only', async () => {
  const withKaa = { tracks: [{ track: 'dub', providers: [{ provider: 'kickassanime', servers: [server('k', 'https://kaa/m.m3u8')] }] }] };
  const { fetch } = cdn();
  const health = new SourceHealth();
  const svc = service(fetch, async () => withKaa, health);
  await assert.rejects(svc.resolve({ a: 'kaa', e: 1, t: 'dub' }), e => e.status === 404, 'env exclusion holds');
  health.discovery.promoted = ['kickassanime'];
  const playlist = await svc.resolve({ a: 'kaa', e: 2, t: 'dub' });
  assert.match(svc.proxy.verify(firstToken(playlist)).url, /kaa/);
  const direct = svc.proxy.verifyPayload(svc.playToken({ id: 'kaa', episode: 3, option: 'dub', group: { Referer: 'https://r/' } }));
  // Direct: the group has no eligible source; the fallback proxies the promoted one.
  const fallback = await svc.resolve(direct, { absolute: true, base: 'https://srv' });
  assert.match(fallback, /^https:\/\/srv\/hls\//m);
});

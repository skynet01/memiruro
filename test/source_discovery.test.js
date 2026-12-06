const test = require('node:test');
const assert = require('node:assert');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const SourceHealth = require('../lib/services/source_health');
const SourceDiscovery = require('../lib/services/source_discovery');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const server = (name, url) => ({ server: name, headers: { Referer: 'https://r/' }, streams: [{ url, format: 'hls' }] });

function world({ deadHosts = [] } = {}) {
  const requests = [];
  const probed = [];
  const api = {
    listAnimePage: async (filters) => ({
      data: filters.status === 'RELEASING'
        ? [{ id: 'air1', episode_counts: { sub: 7 } }, { id: 'air2', episode_counts: { sub: 3 } }, { id: 'pop1' }]
        : [{ id: 'pop1', episode_counts: { sub: 12 } }, { id: 'pop2' }]
    }),
    request: async (path, params, opts) => {
      requests.push({ path, priority: opts?.priority });
      return { tracks: [{ track: 'sub', providers: [
        { provider: 'icarus', servers: [server('a', 'https://icarus.cdn/m.m3u8'), server('b', 'https://icarus.cdn/b.m3u8')] },
        { provider: 'kickassanime', servers: [server('k', 'https://kaa.cdn/m.m3u8')] },
        { provider: 'brandnew', servers: [server('n', 'https://new.cdn/m.m3u8')] }
      ] }] };
    }
  };
  const fetch = async (url) => {
    probed.push(url);
    const host = new URL(url).host;
    if (deadHosts.includes(host)) return new Response('no', { status: 403 });
    if (/\/(m|b)\.m3u8$/.test(url)) return new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n');
    return new Response('x', { status: 206 });
  };
  const health = new SourceHealth({ logger: quiet });
  const proxy = new HlsProxy({ secret: 'k', baseUrl: () => 'https://pub', ttlSeconds: 60, fetch, assertPublicUrl: async u => new URL(u), logger: quiet });
  const playback = new PlaybackService({ api, proxy, logger: quiet, excludedProviders: ['kickassanime'], health });
  const lines = [];
  const logger = { ...quiet, info: (msg, meta) => lines.push([msg, meta]) };
  const discovery = new SourceDiscovery({ api, playback, health, logger, envExcluded: ['kickassanime'], titles: 3, promoteAfter: 4, demoteAfter: 2 });
  return { discovery, health, requests, probed, lines };
}

test('discovery probes every provider and server, excluded ones included, on the low lane', async () => {
  const { discovery, requests, probed, lines, health } = world();
  const summary = await discovery.runOnce();
  assert.deepStrictEqual(requests.map(r => r.path), [
    'v1/anime/air1/episodes/7/play', 'v1/anime/pop1/episodes/12/play', 'v1/anime/air2/episodes/3/play'
  ], 'airing and popular titles interleaved, latest episode');
  assert.ok(requests.every(r => r.priority === 'low'));
  for (const url of ['https://icarus.cdn/m.m3u8', 'https://icarus.cdn/b.m3u8', 'https://kaa.cdn/m.m3u8', 'https://new.cdn/m.m3u8']) {
    assert.ok(probed.includes(url), url);
  }
  assert.deepStrictEqual(summary.newProviders, ['brandnew']);
  assert.strictEqual(lines.filter(([msg]) => msg === 'Source discovery finished').length, 1, 'one summary line');
  assert.deepStrictEqual(health.discovery.promoted, [], 'three samples are not enough yet');
  assert.strictEqual(health.discovery.lastRun.probes, 12);
});

test('an env-excluded provider is promoted after enough healthy samples and dropped after failures', async () => {
  const healthy = world();
  await healthy.discovery.runOnce();
  const second = await healthy.discovery.runOnce();
  assert.deepStrictEqual(second.promoted, ['kickassanime']);
  assert.equal(healthy.lines.filter(([msg]) => msg.startsWith('NOTICE provider-change:')).length, 1);
  assert.match(healthy.lines.find(([msg]) => msg.startsWith('NOTICE provider-change:'))[0], /kickassanime promoted/);
  await healthy.discovery.runOnce();
  assert.equal(healthy.lines.filter(([msg]) => msg.startsWith('NOTICE provider-change:')).length, 1);
  assert.deepStrictEqual(healthy.health.excludedFor(['kickassanime']), []);

  const failing = world({ deadHosts: ['kaa.cdn'] });
  failing.health.discovery.promoted = ['kickassanime'];
  const summary = await failing.discovery.runOnce();
  assert.deepStrictEqual(summary.demoted, ['kickassanime']);
  assert.match(failing.lines.find(([msg]) => msg.startsWith('NOTICE provider-change:'))[0], /kickassanime demoted/);
  assert.deepStrictEqual(failing.health.snapshot().discovery.lastRun.changes.demoted, ['kickassanime']);
  assert.ok(failing.health.snapshot().discovery.lastRun.changes.benched.includes('kaa.cdn'));
  assert.ok(failing.health.snapshot().discovery.lastRun.at);
  assert.equal(failing.health.snapshot().discovery.lastRun.titles.length, 3);
  assert.ok(summary.benched.includes('kaa.cdn'));
});

test('discovery is not scheduled under tests or with a zero interval', () => {
  const { discovery } = world();
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    assert.strictEqual(discovery.start(), false);
  } finally {
    process.env.NODE_ENV = env;
  }
  discovery.options.intervalMs = 0;
  assert.strictEqual(discovery.start(), false);
});

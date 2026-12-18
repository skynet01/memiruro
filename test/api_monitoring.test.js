const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const util = require('node:util');
process.env.CACHE_ENABLED = 'false';
process.env.LOG_LEVEL = 'info';
const config = require('../lib/config');
const Client = require('../lib/clients/miruro_api_client');
const Stats = require('../lib/services/playback_stats');
const logger = require('../lib/logger');
const quiet = { info() {}, debug() {}, warn() {} };
const response = (status, value, type = 'application/json') => ({ status, headers: { 'content-type': type },
  body: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)) });
function client(stats, fetch) {
  return new Client({ ...config, api: { ...config.api, mirrors: ['https://mirror.example'], maxRetries: 0, failureCacheMs: 0, minIntervalMs: 0 } }, quiet,
    { stats, fetch, cacheWrap: (key, ttl, fn) => fn(), sleep: async () => {} });
}

test('API wire calls classify all outcomes once and use endpoint templates', async () => {
  const stats = new Stats();
  const cases = [
    ['ok', response(200, { tracks: [] })],
    ['decodeFailures', response(200, 'not gzip', 'application/octet-stream')],
    ['decodeFailures', response(200, '{bad json')],
    ['http400', response(400, {})],
    ['blocked', response(403, {})],
    ['blocked', response(200, '<html>Cloudflare challenge</html>', 'text/html')],
    ['other4xx', response(404, {})],
    ['http5xx', response(502, {})],
    ['timeouts', new Error('HTTP/2 timeout after 100ms')],
    ['networkErrors', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })],
    ['malformedEnvelopes', response(200, {})]
  ];
  for (const [outcome, answer] of cases) {
    const api = client(stats, async () => { if (answer instanceof Error) throw answer; return answer; });
    const work = api.request('v1/anime/private-id/episodes/123/play');
    if (outcome === 'ok') await work; else await assert.rejects(work);
  }
  const api = stats.snapshot().lifetime.api;
  assert.equal(api.ok, 1);
  assert.equal(api.decodeFailures, 2);
  assert.equal(api.blocked, 2);
  for (const key of ['http400', 'other4xx', 'http5xx', 'timeouts', 'networkErrors', 'malformedEnvelopes']) assert.equal(api[key], 1);
  assert.deepEqual(api.topErrors, [{ name: '/api/v1/anime/:id/episodes/:episode/play', count: 10 }]);
});

test('valid encrypted responses count ok, malformed list/detail/episode/character/play responses count contract events', async () => {
  const lines = [];
  const stats = new Stats({ logger: { warn: line => lines.push(line) } });
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ data: [] })));
  const key = Buffer.from('miruro/catalog');
  const body = Buffer.from(gz.map((b, i) => b ^ key[i % key.length]));
  await client(stats, async () => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body })).listAnimePage({ sort: '-popularity' });
  for (const path of ['v1/anime', 'v1/anime/trending', 'v1/anime/id', 'v1/anime/id/episodes', 'v1/anime/id/characters', 'v1/anime/id/episodes/1/play']) {
    await assert.rejects(client(stats, async () => response(200, {})).request(path, path === 'v1/anime' ? { limit: 15 } : undefined));
  }
  assert.equal(stats.snapshot().lifetime.api.ok, 1);
  assert.equal(stats.snapshot().lifetime.api.malformedEnvelopes, 6);
  assert.equal(lines.filter(line => line.startsWith('ALERT api-contract:')).length, 1);
});

test('400s signal contract changes only on supported query shapes; cached errors are not wire calls', async () => {
  const lines = [];
  const stats = new Stats({ logger: { warn: line => lines.push(line) } });
  for (let i = 0; i < 5; i++) await assert.rejects(client(stats, async () => response(400, {})).request('v1/anime', { limit: 99 }));
  assert.equal(lines.length, 0);
  for (let i = 0; i < 5; i++) await assert.rejects(client(stats, async () => response(400, {})).listAnimePage({ sort: '-popularity' }));
  assert.equal(lines.filter(line => line.startsWith('ALERT api-contract:')).length, 1);
  const api = client(stats, async () => response(400, {}));
  api.api = { ...api.api, failureCacheMs: 60000 };
  await assert.rejects(api.request('v1/anime', { limit: 15 }));
  await assert.rejects(api.request('v1/anime', { limit: 15 }));
  assert.equal(stats.snapshot().lifetime.api.http400, 11);
});

test('mirror cooling reaches telemetry and does not treat an ordinary JSON 403 as reachable', async () => {
  const stats = new Stats();
  const api = client(stats, async () => response(403, {}));
  await assert.rejects(api.request('v1/anime', { limit: 15 }));
  assert.equal(api._rankedHealthy().length, 0);
  assert.ok(stats.coolingUntil > Date.now());
  await api.probeMirrors();
  assert.ok(stats.coolingUntil > Date.now());
});

test('real logger alert lines obey the watcher regex, levels and private-data-free summaries', async () => {
  const lines = [];
  const savedLog = console.log;
  const savedWarn = console.warn;
  console.log = console.warn = (...args) => lines.push(util.format(...args));
  try {
    let now = Date.parse('2026-12-05T23:59:00Z');
    const stats = new Stats({ logger, now: () => now, fallbackWarnBytes: 1, fallbackDailyCapBytes: 1 });
    stats.mediaBytes(2, true);
    for (let i = 0; i < 5; i++) stats.apiOutcome('v1/anime/install-key/episodes/secret/play?token=hidden', 'decodeFailures');
    for (let i = 0; i < 20; i++) stats.apiOutcome('v1/anime', 'blocked');
    for (let i = 0; i < 4; i++) stats.bench('host', 'https://private/signed/path?token=hidden');
    for (let i = 0; i < 10; i++) stats.selection({ status: 404 });
    stats.flush();
    stats.selection({ status: 200 });
    stats.flush();
    for (let i = 0; i < 5; i++) stats.apiOutcome('v1/anime', 'ok');
    assert.equal(lines.some(line => line.includes('RECOVERED api-blocked')), false);
    for (let i = 0; i < 20; i++) stats.apiOutcome('v1/anime', 'ok');
    now += 3600000;
    stats.tick();
    const Health = require('../lib/services/source_health');
    const Discovery = require('../lib/services/source_discovery');
    const health = new Health({ logger });
    const providers = ['icarus', 'https://private/install-key?token=hidden\nALERT injected: bad'];
    const discovery = new Discovery({ logger, health, envExcluded: providers,
      api: { listAnimePage: async () => ({ data: [] }) }, playback: {}, promoteAfter: 1, demoteAfter: 1 });
    for (const provider of providers) health.discovery.streaks[provider] = 1;
    await discovery.runOnce();
    await discovery.runOnce();
    for (const provider of providers) health.discovery.streaks[provider] = -1;
    await discovery.runOnce();
    const regex = /^\[[^\]]+\] \[(WARN|INFO)\] (ALERT|RECOVERED|NOTICE) ([a-z-]+): (.+)$/;
    const events = lines.filter(line => /\] (ALERT|RECOVERED|NOTICE) /.test(line));
    assert.equal(events.length, 16);
    for (const line of events) {
      const match = line.match(regex);
      assert.ok(match, line);
      assert.equal(match[1], match[2] === 'ALERT' ? 'WARN' : 'INFO');
      assert.doesNotMatch(match[4], /https?:|\/|token|install-key|hidden|secret|[\r\n]/i);
    }
  } finally { console.log = savedLog; console.warn = savedWarn; }
});

test('episode absence does not count as API downtime or hide a real gateway error', async () => {
  const lines = [];
  const stats = new Stats({ logger: { warn: line => lines.push(line) } });
  for (const answer of [response(404, {}), response(502, { detail: 'no sources' })]) {
    const api = client(stats, async () => answer);
    for (let i = 0; i < 20; i++) await assert.rejects(api.request('v1/anime/a/episodes/' + i + '/play'),
      err => !!err.noSourcesAt === (answer.status === 502));
  }
  assert.equal(lines.filter(l => l.startsWith('ALERT api-blocked')).length, 0);
  assert.equal(stats.snapshot().lifetime.api.http5xx, 20);
  for (let i = 0; i < 20; i++) stats.apiOutcome('v1/anime', 'http5xx');
  assert.equal(lines.filter(l => l.startsWith('ALERT api-blocked')).length, 1);
});

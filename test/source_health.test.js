const test = require('node:test');
const assert = require('node:assert');
const SourceHealth = require('../lib/services/source_health');
const { classifyFailure, retryAfterMs } = SourceHealth;

function clock(start = 1_000_000) {
  const c = { t: start, now: () => c.t, advance: ms => { c.t += ms; } };
  return c;
}

test('failures are classified from structured fields, not messages', () => {
  const err = (fields, message = 'x') => Object.assign(new Error(message), fields);
  assert.strictEqual(classifyFailure(err({ upstreamStatus: 403 })).cls, 'denied');
  assert.strictEqual(classifyFailure(err({ upstreamStatus: 451 })).cls, 'denied');
  assert.strictEqual(classifyFailure(err({ upstreamStatus: 503, challenge: true })).cls, 'denied');
  assert.strictEqual(classifyFailure(err({ upstreamStatus: 503 })).cls, 'server');
  assert.deepStrictEqual(classifyFailure(err({ upstreamStatus: 429, retryAfter: '7' })), { cls: 'rate', retryAfterMs: 7000 });
  assert.strictEqual(classifyFailure(err({ upstreamStatus: 410 })).cls, 'notfound');
  assert.strictEqual(classifyFailure(err({ failure: 'denied' })).cls, 'denied');
  assert.strictEqual(classifyFailure(err({ name: 'TimeoutError' })).cls, 'timeout');
  assert.strictEqual(classifyFailure(err({ code: 'ECONNRESET' })).cls, 'network');
  // A message that merely mentions 403 is not an access refusal.
  assert.strictEqual(classifyFailure(err({}, 'segment 403 bytes')).cls, 'media');
  assert.strictEqual(classifyFailure(err({ ignoreForHealth: true, upstreamStatus: 403 })), null);
  assert.strictEqual(retryAfterMs('Thu, 01 Jan 1970 00:00:10 GMT', 4000), 6000);
  assert.strictEqual(retryAfterMs(null), null);
});

test('access refusals bench the host at once and the provider after repeated strikes, with growing back-off', () => {
  const c = clock();
  const h = new SourceHealth({ now: c.now });
  const fail = host => h.recordFailure({ provider: 'icarus', url: `https://${host}/m.m3u8`, error: 'denied' });
  fail('a.cdn');
  assert.ok(h.isBenched('host', 'a.cdn'));
  assert.ok(!h.isBenched('provider', 'icarus'), 'one host refusing is not the provider');
  c.advance(61 * 1000);
  assert.ok(!h.isBenched('host', 'a.cdn'), 'first host back-off is a minute');
  fail('a.cdn');
  c.advance(61 * 1000);
  assert.ok(h.isBenched('host', 'a.cdn'), 'second strike doubles the back-off');
  fail('b.cdn');
  assert.ok(h.isBenched('provider', 'icarus'), 'third strike benches the provider');
  h.recordSuccess({ provider: 'icarus', url: 'https://a.cdn/x', ms: 100 });
  assert.ok(!h.isBenched('provider', 'icarus'), 'a success resets the provider');
  assert.ok(!h.isBenched('host', 'a.cdn'), 'and the host');
  assert.ok(h.isBenched('host', 'b.cdn'), 'other hosts keep their own back-off');
});

test('rate limits honor Retry-After; not-found and timeouts never bench', () => {
  const c = clock();
  const h = new SourceHealth({ now: c.now });
  h.recordFailure({ provider: 'anikoto', url: 'https://r.cdn/x', error: 'rate', retryAfterMs: 10 * 60 * 1000 });
  c.advance(5 * 60 * 1000);
  assert.ok(h.isBenched('host', 'r.cdn'), 'Retry-After outlasts the base back-off');
  for (let i = 0; i < 5; i++) {
    h.recordFailure({ provider: 'aniwaves', url: 'https://n.cdn/x', error: 'notfound' });
    h.recordFailure({ provider: 'aniwaves', url: 'https://n.cdn/x', error: 'timeout' });
  }
  assert.ok(!h.isBenched('host', 'n.cdn'));
  assert.ok(!h.isBenched('provider', 'aniwaves'));
  assert.ok(h.score('aniwaves') < h.score('kickassanime'), 'failures still lower the ranking');
});

test('ranking starts from PROVIDER_ORDER and follows observed results', () => {
  const h = new SourceHealth();
  const src = (provider, host = provider) => ({ provider, url: `https://${host}/m.m3u8` });
  const order = list => [...list].sort((a, b) => h.compareSources(a, b)).map(s => s.provider);
  const all = [src('kickassanime'), src('newcomer'), src('anikoto'), src('icarus')];
  assert.deepStrictEqual(order(all), ['icarus', 'anikoto', 'kickassanime', 'newcomer'], 'prior order, unknown providers last');
  for (let i = 0; i < 3; i++) h.recordFailure({ provider: 'icarus', url: 'https://icarus/x', error: 'timeout' });
  for (let i = 0; i < 3; i++) h.recordSuccess({ provider: 'anikoto', url: 'https://anikoto/x', ms: 200 });
  assert.deepStrictEqual(order(all).slice(0, 2), ['anikoto', 'kickassanime']);
  h.recordFailure({ provider: 'anikoto', url: 'https://anikoto/x', error: 'denied' });
  assert.strictEqual(order(all).at(-1), 'anikoto', 'a benched host sorts last');
});

test('playback-time failures are attributed to the provider that owns the host', () => {
  const h = new SourceHealth();
  h.noteHost('https://seg.cdn/a.ts', 'icarus');
  h.recordFailure({ url: 'https://seg.cdn/b.ts', error: 'denied' });
  assert.strictEqual(h.providers.get('icarus').lastFailure, 'denied');
  assert.ok(h.failedSince(['seg.cdn'], 0));
  assert.ok(!h.failedSince(['seg.cdn'], h.seq), 'only failures after the given event count');
  h.recordSuccess({ url: 'https://seg.cdn/index.m3u8', light: true });
  assert.ok(!h.isBenched('host', 'seg.cdn'), 'a served playlist clears the back-off');
  assert.ok(!h.failedSince(['seg.cdn'], 0));
});

test('state round-trips through the store; store trouble never throws', async () => {
  let saved = null;
  const store = { load: async () => saved, save: async (state) => { saved = JSON.parse(JSON.stringify(state)); } };
  const a = new SourceHealth({ store });
  a.recordFailure({ provider: 'icarus', url: 'https://x.cdn/m', error: 'denied' });
  a.discovery.promoted = ['kickassanime'];
  await a.save();
  const b = new SourceHealth({ store });
  assert.strictEqual(await b.load(), true);
  assert.ok(b.isBenched('host', 'x.cdn'));
  assert.deepStrictEqual(b.excludedFor(['kickassanime', 'other']), ['other']);

  const broken = new SourceHealth({ store: { load: async () => { throw new Error('down'); }, save: async () => { throw new Error('down'); } } });
  assert.strictEqual(await broken.load(), false);
  broken.recordSuccess({ provider: 'icarus', url: 'https://x/' });
  await broken.save();
  assert.ok(broken.dirty, 'kept dirty for the next attempt');
  assert.strictEqual(new SourceHealth().restore({ v: 1, providers: { evil: { ok: 'NaN' } } }), true);
  assert.strictEqual(new SourceHealth().restore({ v: 2 }), false);
});

test('Redis store fails open quickly when Redis is unreachable', async () => {
  assert.strictEqual(SourceHealth.createRedisStore(null), null);
  const store = SourceHealth.createRedisStore('redis://127.0.0.1:1', { debug() {} });
  const h = new SourceHealth({ store, logger: { info() {}, warn() {}, debug() {} } });
  const started = Date.now();
  assert.strictEqual(await h.load(), false);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);
});

test('health status tracks Redis attempts, outcomes and last successful load/save times', async () => {
  const Stats = require('../lib/services/playback_stats');
  let now = 1000000;
  let state = null;
  let failLoad = false;
  let failSave = false;
  const h = new SourceHealth({ now: () => now, stats: new Stats(), store: {
    load: async () => { if (failLoad) throw new Error('redis://secret@host'); return state; },
    save: async value => { if (failSave) throw new Error('secret'); state = value; }
  } });
  assert.equal(h.snapshot().persistence.lastLoad.outcome, 'not_attempted');
  await h.load();
  assert.equal(h.snapshot().persistence.lastLoad.outcome, 'missing');
  h.recordFailure({ provider: 'icarus', url: 'https://cdn.example/a?token=secret', error: 'denied' });
  assert.deepEqual(h.snapshot().playback.window.benches.hosts, [{ name: 'cdn.example', count: 1 }]);
  h.recordFailure({ provider: 'icarus', url: 'https://cdn.example/b', error: 'denied' });
  h.recordFailure({ provider: 'icarus', url: 'https://cdn.example/c', error: 'denied' });
  assert.deepEqual(h.snapshot().playback.window.benches.providers, [{ name: 'icarus', count: 1 }]);
  assert.equal(h.snapshot().playback.window.benches.hosts[0].count, 1, 'extending an active bench is not a new bench');
  await h.save();
  const savedAt = new Date(now).toISOString();
  assert.equal(h.snapshot().persistence.lastSave.outcome, 'saved');
  assert.equal(h.snapshot().persistence.lastSavedAt, savedAt);
  now += 1000;
  await h.load();
  const loadedAt = new Date(now).toISOString();
  assert.equal(h.snapshot().persistence.lastLoad.outcome, 'restored');
  assert.equal(h.snapshot().persistence.lastLoadedAt, loadedAt);
  now += 1000;
  failLoad = true; failSave = true; h.dirty = true;
  await h.load(); await h.save();
  const p = h.snapshot().persistence;
  assert.equal(p.lastLoad.outcome, 'error');
  assert.equal(p.lastSave.outcome, 'error');
  assert.equal(p.lastLoadedAt, loadedAt);
  assert.equal(p.lastSavedAt, savedAt);
  assert.doesNotMatch(JSON.stringify(h.snapshot()), /secret|token=/);
  assert.equal(new SourceHealth().snapshot().persistence.lastLoad.outcome, 'disabled');
});

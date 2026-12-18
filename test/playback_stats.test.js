const test = require('node:test');
const assert = require('node:assert/strict');
const PlaybackStats = require('../lib/services/playback_stats');

function setup(options = {}) {
  let now = 1000000;
  const logs = [];
  const stats = new PlaybackStats({ now: () => now, logger: {
    info: line => logs.push(['info', line]), warn: line => logs.push(['warn', line])
  }, ...options });
  return { stats, logs, advance: ms => { now += ms; } };
}

test('stats count outcomes, options, paths, bytes, stale reuse and approximate percentiles', () => {
  const { stats } = setup();
  for (let i = 1; i <= 100; i++) stats.selection({ option: 'original', status: 200, path: 'direct', ms: i * 10 });
  stats.selection({ option: 'dub', status: 404, ms: 100 });
  stats.selection({ option: 'multi', status: 503, ms: 200 });
  stats.selection({ option: 'original', status: 504, ms: 300 });
  stats.selection({ option: 'dub', status: 200, path: 'fallback', ms: 400 });
  stats.selection({ option: 'multi', status: 200, path: 'proxied', ms: 500 });
  stats.mediaBytes(123, true);
  stats.mediaBytes(456, false);
  stats.stalePlay(); stats.staleList();
  const { window: w, lifetime } = stats.snapshot();
  assert.equal(w.selections.ok, 102);
  assert.equal(w.selections.failed, 3);
  assert.deepEqual(w.selections.byStatus, { 200: 102, 404: 1, 503: 1, 504: 1 });
  assert.deepEqual(w.selections.byOption.dub, { ok: 1, failed: 1 });
  assert.deepEqual(w.paths, { direct: 100, fallback: 1, directNoProxy: 0, proxied: 1 });
  assert.equal(w.fallbackBytes, 123);
  assert.equal(w.proxiedMediaBytes, 579);
  assert.deepEqual(w.stale, { playCopies: 1, streamLists: 1 });
  assert.ok(w.selectionMs.p50 >= 450 && w.selectionMs.p50 <= 550);
  assert.ok(w.selectionMs.p95 >= 900 && w.selectionMs.p95 <= 1050);
  assert.equal(lifetime.selections.ok, 102);
  w.selections.ok = -1;
  assert.equal(stats.snapshot().window.selections.ok, 102, 'snapshot is detached');
});

test('summary is one JSON line and resets only the window', () => {
  const { stats, logs, advance } = setup();
  stats.selection({ option: 'dub', status: 200, path: 'fallback', ms: 20 });
  advance(3600000);
  stats.flush();
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'info');
  assert.equal(logs[0][1].split('\n').length, 1);
  assert.equal(JSON.parse(logs[0][1].slice('Playback stats '.length)).selections.ok, 1);
  assert.equal(stats.snapshot().window.selections.ok, 0);
  assert.equal(stats.snapshot().window.selectionMs.p95, null);
  assert.equal(stats.snapshot().lifetime.selections.ok, 1);
});

for (const reason of ['failure rate', 'fallback bytes', 'host benches']) {
  test(`summary warns strictly above threshold: ${reason}`, () => {
    const { stats, logs } = setup({ fallbackWarnBytes: 100 });
    for (let i = 0; i < 9; i++) stats.selection({ option: 'original', status: 200, ms: 1 });
    stats.selection({ option: 'original', status: 404, ms: 1 });
    stats.mediaBytes(100, true);
    for (let i = 0; i < 3; i++) stats.bench('host', 'cdn.example');
    stats.flush();
    assert.equal(logs.at(-1)[0], 'info');
    if (reason === 'failure rate') for (let i = 0; i < 10; i++) stats.selection({ option: 'original', status: i < 2 ? 504 : 200, ms: 1 });
    if (reason === 'fallback bytes') stats.mediaBytes(101, true);
    if (reason === 'host benches') for (let i = 0; i < 4; i++) stats.bench('host', 'cdn.example');
    stats.flush();
    assert.equal(logs.at(-1)[0], 'warn');
  });
}

test('title/episode warning needs three failures within ten minutes and is rate limited', () => {
  const { stats, logs, advance } = setup();
  const fail = (episode = 1) => stats.selection({ id: 'show', episode, option: 'dub', status: 404, ms: 1 });
  fail(); fail(); fail(2);
  assert.equal(logs.length, 0);
  fail();
  assert.match(logs[0][1], /"id":"show","episode":1/);
  fail(); stats.flush(); fail();
  assert.equal(logs.filter(([level, line]) => level === 'warn' && line.startsWith('Playback selection repeatedly failed')).length, 1);
  advance(600001);
  fail(); fail();
  assert.equal(logs.length, 2);
  fail();
  assert.equal(logs.length, 3);
});

test('host/provider maps and title trackers stay bounded and show top hosts', () => {
  const { stats } = setup();
  for (let i = 0; i < 2000; i++) {
    stats.hlsFailure('denied', `https://h${i}.example/path?token=secret`);
    stats.bench('host', `h${i}.example`);
    stats.bench('provider', `provider${i}`);
    stats.selection({ id: `show${i}`, episode: 1, option: 'dub', status: 404, ms: 1 });
  }
  for (let i = 0; i < 20; i++) stats.hlsFailure('denied', 'https://h0.example/secret');
  const w = stats.snapshot().window;
  assert.equal(w.benches.hostTotal, 2000);
  assert.equal(w.benches.providerTotal, 2000);
  assert.equal(w.hlsFailures.total, 2020);
  assert.equal(w.hlsFailures.byClass.denied, 2020);
  assert.ok(w.hlsFailures.byHost.length <= 10);
  assert.equal(w.hlsFailures.byHost[0].name, 'h0.example');
  assert.ok(w.hlsFailures.otherHosts > 0);
  assert.doesNotMatch(JSON.stringify(w), /token=|\/path|secret/);
  assert.ok(stats.titles.size <= 500);
});

test('summary scheduling can be disabled and never runs in tests', t => {
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  process.env.NODE_ENV = 'test';
  const { stats } = setup();
  assert.equal(stats.start(1), false);
  assert.equal(stats.timer, null);
  process.env.NODE_ENV = 'production';
  delete process.env.NODE_TEST_CONTEXT;
  assert.equal(stats.start(0), false);
  assert.equal(stats.start(1000), true);
  assert.equal(stats.start(1000), false);
  assert.equal(stats.timer.hasRef(), false);
  stats.stop();
  assert.equal(stats.timer, null);
});

test('unmapped requests remain diagnostic counters and never send notices', () => {
  const { stats, logs, advance } = setup();
  stats.unmapped('series', 'tt38201910:1:16');
  stats.unmapped('series', 'tt38201910:1:25');
  assert.equal(logs.length, 0);
  stats.unmapped('series', 'tt38201910:1:16');
  stats.unmapped('series', 'tt38201910:1:20');
  assert.equal(logs.length, 0);
  stats.unmapped('series', 'tvdb:467753:1:16');
  assert.deepEqual(stats.snapshot().window.unmapped, { imdb: 4, tvdb: 1 });
  stats.flush();
  assert.deepEqual(JSON.parse(logs.at(-1)[1].slice('Playback stats '.length)).unmapped, { imdb: 4, tvdb: 1 });
  assert.deepEqual(stats.snapshot().window.unmapped, {});
  advance(86400001);
  for (let i = 0; i < 3; i++) stats.unmapped('series', 'tt38201910:1:16');
  assert.equal(logs.filter(([, line]) => line.startsWith('NOTICE')).length, 0);
  stats.unmapped('series', 'https://private/token:1:2');
  assert.ok(logs.every(([, line]) => !line.includes('https:')));
});

test('only three independent empty checks on the same episode trigger a notice', () => {
  const { stats, logs, advance } = setup();
  let at = 1000000;
  const check = (episode = 1, empty = true, ms = 60000) => {
    advance(ms);
    at += ms;
    stats.sourceResult('a', episode, 'Example\nhttps://private/token', at, empty);
  };
  check();
  check(1, true, 0);
  check(1, true, 5000);
  check(2);
  check();
  assert.equal(logs.length, 0);
  check(1, false);
  check(); check();
  assert.equal(logs.length, 0);
  check();
  assert.match(logs[0][1], /^NOTICE no-sources: Example, episode 1.*retry later/);
  check(); check(); check();
  assert.equal(logs.length, 1);
  check(1, true, 86400001);
  check();
  assert.equal(logs.length, 1);
  check();
  assert.equal(logs.length, 2);
});

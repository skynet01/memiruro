const test = require('node:test');
const assert = require('node:assert/strict');
const PlaybackStats = require('../lib/services/playback_stats');

const MINUTE = 60000;
function world(options = {}) {
  let now = Date.parse('2026-12-05T23:50:00Z');
  const lines = [];
  const stats = new PlaybackStats({ ...options, now: () => now, logger: {
    warn: message => lines.push(['WARN', message]), info: message => lines.push(['INFO', message])
  } });
  return { stats, lines, advance(ms) { now += ms; stats.tick(); },
    events(kind) { return lines.filter(([, line]) => new RegExp(`^(ALERT|RECOVERED) ${kind}:`).test(line)); } };
}

test('API contract needs three events on two endpoints or five on one, then quiet time and five successes', () => {
  for (const diverse of [false, true]) {
    const w = world();
    const count = diverse ? 3 : 5;
    for (let i = 0; i < count - 1; i++) w.stats.apiOutcome('v1/anime/a/episodes/1/play', 'decodeFailures');
    assert.equal(w.events('api-contract').length, 0);
    w.stats.apiOutcome(diverse ? 'v1/anime' : 'v1/anime/b/episodes/2/play', 'malformedEnvelopes');
    assert.equal(w.events('api-contract').length, 1);
    w.stats.apiOutcome('v1/anime', 'decodeFailures');
    w.advance(30 * MINUTE - 1);
    for (let i = 0; i < 4; i++) w.stats.apiOutcome('v1/anime', 'ok');
    w.advance(1);
    assert.equal(w.events('api-contract').length, 1);
    w.stats.apiOutcome('v1/anime', 'ok');
    assert.equal(w.events('api-contract').length, 2);
    assert.match(w.events('api-contract')[1][1], /^RECOVERED /);
  }
});

test('API contract expires old signals and excludes unsupported query 400s', () => {
  const w = world();
  for (let i = 0; i < 5; i++) w.stats.apiOutcome('v1/anime', 'http400');
  assert.equal(w.events('api-contract').length, 0);
  w.stats.apiOutcome('v1/anime', 'http400', { contract: true });
  w.stats.apiOutcome('v1/anime', 'http400', { contract: true });
  w.advance(10 * MINUTE);
  w.stats.apiOutcome('v1/anime/x/episodes/1/play', 'decodeFailures');
  assert.equal(w.events('api-contract').length, 0);
});

test('API blocked needs more than five minutes of all mirrors cooling and recovers on success', () => {
  const w = world();
  w.stats.apiCooling(Date.parse('2026-12-06T00:10:00Z'));
  w.advance(5 * MINUTE);
  assert.equal(w.events('api-blocked').length, 0);
  w.advance(1);
  w.advance(1);
  assert.equal(w.events('api-blocked').length, 1);
  w.stats.apiOutcome('v1/anime', 'ok');
  assert.equal(w.events('api-blocked').length, 2);
});

test('an expired mirror cooldown breaks the five-minute blocked interval', () => {
  const w = world();
  w.stats.apiCooling(Date.parse('2026-12-05T23:54:00Z'));
  w.advance(4 * MINUTE);
  w.stats.apiCooling(Date.parse('2026-12-06T00:10:00Z'));
  w.advance(4 * MINUTE);
  assert.equal(w.events('api-blocked').length, 0);
  w.advance(MINUTE + 1);
  assert.equal(w.events('api-blocked').length, 1);
});

test('a fresh contract failure restarts quiet time and successful-call recovery count', () => {
  const w = world();
  for (let i = 0; i < 5; i++) w.stats.apiOutcome('v1/anime', 'decodeFailures');
  for (let i = 0; i < 5; i++) w.stats.apiOutcome('v1/anime', 'ok');
  w.advance(29 * MINUTE);
  w.stats.apiOutcome('v1/anime', 'decodeFailures');
  w.advance(30 * MINUTE);
  assert.equal(w.events('api-contract').length, 1);
  for (let i = 0; i < 5; i++) w.stats.apiOutcome('v1/anime', 'ok');
  assert.equal(w.events('api-contract').length, 2);
});

test('API blocked ratio requires twenty calls and strictly more than half failing, with rolling expiry', () => {
  const w = world();
  for (let i = 0; i < 10; i++) w.stats.apiOutcome('v1/anime', 'ok');
  for (let i = 0; i < 10; i++) w.stats.apiOutcome('v1/anime', 'http5xx');
  assert.equal(w.events('api-blocked').length, 0);
  w.stats.apiOutcome('v1/anime', 'blocked');
  assert.equal(w.events('api-blocked').length, 1);
  w.stats.apiOutcome('v1/anime', 'ok');
  assert.equal(w.events('api-blocked').length, 2);
  w.advance(10 * MINUTE);
  for (let i = 0; i < 19; i++) w.stats.apiOutcome('v1/anime', 'timeouts');
  assert.equal(w.events('api-blocked').length, 2);
  w.stats.apiOutcome('v1/anime', 'timeouts');
  assert.equal(w.events('api-blocked').length, 3);
});

test('playback failure alert requires ten plays, deduplicates, and clears on a clean window', () => {
  const w = world();
  for (let i = 0; i < 9; i++) w.stats.selection({ status: 404 });
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 0);
  for (let i = 0; i < 10; i++) w.stats.selection({ status: i < 2 ? 404 : 200 });
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 1);
  for (let i = 0; i < 10; i++) w.stats.selection({ status: 404 });
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 1);
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 1, 'idle window');
  w.stats.selection({ status: 404 });
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 1, 'only failures');
  w.stats.selection({ status: 200 });
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 2);
});

test('three distinct warned titles trigger playback failure; episodes of one title do not', () => {
  const w = world();
  const fail = (id, episode) => { for (let i = 0; i < 3; i++) w.stats.selection({ id, episode, status: 404 }); };
  fail('one', 1); fail('one', 2); fail('two', 1);
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 0);
  w.advance(10 * MINUTE);
  fail('one', 1); fail('two', 1); fail('three', 1);
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 1);
  assert.ok(w.lines.filter(([, line]) => line.startsWith('Playback selection repeatedly failed')).length >= 6);
  w.stats.selection({ status: 200 });
  w.stats.flush();
  assert.equal(w.events('playback-failures').length, 2);
});

test('fallback traffic alerts strictly above window threshold and clears after a clean window', () => {
  const w = world({ fallbackWarnBytes: 100 });
  w.stats.mediaBytes(100, true);
  assert.equal(w.events('fallback-traffic').length, 0);
  w.stats.fallbackBodyBytes(1);
  assert.equal(w.events('fallback-traffic').length, 1);
  w.stats.flush();
  w.stats.mediaBytes(101, true);
  w.stats.flush();
  assert.equal(w.events('fallback-traffic').length, 1);
  w.stats.flush();
  assert.equal(w.events('fallback-traffic').length, 2);
});

test('fallback cap counts only fallback bodies, survives window flush and resets at UTC midnight', () => {
  const w = world({ fallbackDailyCapBytes: 100 });
  w.stats.mediaBytes(1000, false);
  w.stats.mediaBytes(90, true);
  w.stats.flush();
  assert.equal(w.stats.fallbackAllowed(), true);
  w.stats.fallbackBodyBytes(10);
  assert.equal(w.stats.fallbackAllowed(), false);
  assert.equal(w.events('fallback-cap').length, 1);
  w.stats.mediaBytes(1, true);
  assert.equal(w.events('fallback-cap').length, 1);
  assert.deepEqual(w.stats.snapshot().fallbackCap, { day: '2026-12-05', bytes: 101, limitBytes: 100, hit: true });
  w.advance(10 * MINUTE);
  assert.equal(w.stats.fallbackAllowed(), true);
  assert.deepEqual(w.stats.snapshot().fallbackCap, { day: '2026-12-06', bytes: 0, limitBytes: 100, hit: false });
  assert.equal(w.events('fallback-cap').length, 2);
  const disabled = world({ fallbackDailyCapBytes: 0 });
  disabled.stats.mediaBytes(1e15, true);
  assert.equal(disabled.stats.fallbackAllowed(), true);
  assert.equal(disabled.events('fallback-cap').length, 0);
});

test('daily cap environment accepts zero and byte counts and defaults invalid values to 200 GiB', t => {
  const saved = process.env.FALLBACK_DAILY_CAP_BYTES;
  t.after(() => { if (saved === undefined) delete process.env.FALLBACK_DAILY_CAP_BYTES; else process.env.FALLBACK_DAILY_CAP_BYTES = saved; });
  for (const [raw, limit] of [['0', 0], ['42', 42], ['', 214748364800], ['-1', 214748364800], ['NaN', 214748364800], ['Infinity', 214748364800]]) {
    process.env.FALLBACK_DAILY_CAP_BYTES = raw;
    const { stats } = world();
    stats.fallbackBodyBytes(42);
    assert.equal(stats.snapshot().fallbackCap.limitBytes, limit);
    assert.equal(stats.fallbackAllowed(), raw !== '42');
  }
});

test('host bench alert uses a rolling hour per host and recovers when the burst ages out', () => {
  const w = world();
  for (let i = 0; i < 3; i++) w.stats.bench('host', 'cdn.example');
  w.stats.bench('host', 'other.example');
  w.stats.bench('provider', 'icarus');
  assert.equal(w.events('host-benched').length, 0);
  w.stats.flush();
  w.advance(30 * MINUTE);
  w.stats.bench('host', 'cdn.example');
  assert.equal(w.events('host-benched').length, 1);
  w.advance(30 * MINUTE);
  assert.equal(w.events('host-benched').length, 2);
});

test('API counters expose sanitized templates, reset windows and keep lifetime totals', () => {
  const w = world();
  const outcomes = ['ok', 'decodeFailures', 'http400', 'blocked', 'other4xx', 'http5xx', 'timeouts', 'malformedEnvelopes', 'networkErrors'];
  for (const outcome of outcomes) w.stats.apiOutcome('v1/anime/secret/episodes/123/play?token=hidden', outcome);
  w.stats.apiOutcome('v1/anime', 'http5xx');
  const api = w.stats.snapshot().window.api;
  for (const outcome of outcomes) assert.equal(api[outcome], outcome === 'http5xx' ? 2 : 1);
  assert.deepEqual(api.topErrors[0], { name: '/api/v1/anime/:id/episodes/:episode/play', count: 8 });
  assert.doesNotMatch(JSON.stringify(api), /secret|hidden|123|token/);
  w.stats.flush();
  assert.equal(w.stats.snapshot().window.api.ok, 0);
  assert.equal(w.stats.snapshot().lifetime.api.ok, 1);
  assert.equal(JSON.parse(w.lines.find(([, line]) => line.startsWith('Playback stats '))[1].slice(15)).api.http5xx, 2);
});

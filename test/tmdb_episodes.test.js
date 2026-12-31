const test = require('node:test');
const assert = require('node:assert/strict');
const TmdbEpisodes = require('../lib/services/tmdb_episodes');
const IdResolver = require('../lib/services/id_resolver');
const IdAudit = require('../lib/services/id_audit');

function fixture() {
  const row = { id: 'show', format: 'TV', external_ids: { tmdb_tv: ['42'] }, hints: [] };
  const eps = [{ episode_number: 579, kind: 'regular', aired_on: '2020-02-01', aired_season_number: 16 }];
  const remote = [{ season_number: 3, episode_number: 9, air_date: '2020-02-01' }];
  const api = { listEpisodes: async () => eps, listAnimePage: async () => ({ data: [row] }) };
  const index = { lookup: async () => [row], snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {} };
  let calls = 0;
  const tmdbEpisodes = new TmdbEpisodes({ key: 'private', cacheWrap: async (key, ttl, load) => {
    assert.ok(!key.includes('private'));
    return load();
  }, request: async url => {
    calls++;
    assert.equal(url.hostname, 'api.themoviedb.org');
    return { ok: true, json: async () => url.pathname.endsWith('/season/3')
      ? { season_number: 3, episodes: remote } : { seasons: [{ season_number: 0 }, { season_number: 3 }] } };
  } });
  const resolver = new IdResolver({ api, index, tmdbEpisodes });
  return { resolver, api, index, row, eps, remote, tmdbEpisodes, calls: () => calls };
}

test('TVDB episode links require a unique record, matching air date, absolute number and compatible title', async () => {
  const f = fixture();
  f.row.external_ids.tvdb = ['5'];
  Object.assign(f.eps[0], { absolute_number: 580, title: 'The last stand part two' });
  Object.assign(f.remote[0], { air_date: '2020-02-10', name: 'The last stand part 2' });
  const request = f.tmdbEpisodes.request;
  f.tmdbEpisodes.request = async url => url.pathname === '/3/tv/42/season/3/episode/9/external_ids'
    ? { ok: true, json: async () => ({ tvdb_id: 77 }) } : request(url);
  const record = { season: 16, absolute: 580, date: '2020-02-01', tvdbEpisode: 77, title: f.eps[0].title };
  let rows = [record];
  f.tmdbEpisodes.aniZip = { list: async () => rows };
  const resolve = () => f.resolver.resolve('series', 'tmdb:42:3:9');
  assert.deepEqual(await resolve(), { id: 'show', episode: 579 });
  for (const change of [{ absolute: 581 }, { date: '2020-02-02' }, { tvdbEpisode: 78 }, { season: 17 }]) {
    rows = [{ ...record, ...change }];
    assert.equal(await resolve(), null);
  }
  rows = [record, record];
  assert.equal(await resolve(), null);
  rows = [record];
  for (const name of ['The last stand part one', 'A different story part two']) {
    f.remote[0].name = name;
    assert.equal(await resolve(), null);
  }
});

test('TMDB uses its own numbering and the audit checks the reverse coordinate', async () => {
  const f = fixture();
  assert.deepEqual(await f.resolver.resolve('series', 'tmdb:42:3:9'), { id: 'show', episode: 579 });
  const audit = new IdAudit({ ...f, logger: { info() {} } });
  const result = await audit.runOnce();
  assert.equal(result.recoveredTmdb, 1);
  assert.equal(result.failed, 0);
  f.eps[0].aired_on = null;
  const undated = await audit.runOnce();
  assert.equal(undated.failed, 0);
  assert.equal(undated.unplaced, 1);
});

test('only an exact direct series link and unique regular episode date qualify', async () => {
  const f = fixture();
  const resolve = () => f.resolver.resolve('series', 'tmdb:42:3:9');
  f.remote.push({ ...f.remote[0], episode_number: 10 });
  assert.equal(await resolve(), null);
  f.remote.pop();
  f.eps.push({ ...f.eps[0], episode_number: 580 });
  assert.equal(await resolve(), null);
  f.eps.pop();
  f.eps[0].kind = 'special';
  assert.equal(await resolve(), null);
  f.eps[0].kind = 'regular';
  f.row.external_ids = {};
  assert.equal(await resolve(), null);
});

test('explicit mappings and season zero never make remote calls', async () => {
  const f = fixture();
  assert.equal(await f.resolver.resolve('series', 'tmdb:42:0:1'), null);
  f.row.hints = [{ tmdb: ['42'], season: { tvdb: 16, tmdb: 3 }, offset: { tmdb: 0 } }];
  assert.deepEqual(await f.resolver.resolve('series', 'tmdb:42:3:579'), { id: 'show', episode: 579 });
  assert.equal(f.calls(), 0);
});

test('a remote failure cannot throw into playback or retry on every episode', async () => {
  const f = fixture();
  let calls = 0;
  f.tmdbEpisodes.request = async () => { calls++; throw Error('private'); };
  for (const n of [9, 10]) assert.equal(await f.resolver.resolve('series', 'tmdb:42:3:' + n), null);
  assert.equal(calls, 1);
});

test('same-day TMDB episodes need a distinct matching title, including punctuation and accents', async () => {
  const f = fixture();
  f.remote[0].name = 'In the Forest!';
  f.remote.push({ ...f.remote[0], episode_number: 10, name: 'The Chunin Exam' });
  f.eps[0].title = 'In the Forest';
  f.eps.push({ ...f.eps[0], episode_number: 580, title: 'The Chūnin Exam' });
  const lookup = n => f.resolver.resolve('series', 'tmdb:42:3:' + n);
  assert.equal((await lookup(9)).episode, 579);
  assert.equal((await lookup(10)).episode, 580);
  f.eps[0].title = 'The Chunin Exam';
  assert.equal(await lookup(10), null);
  assert.equal(await lookup(9), null);
});

test('a title match can bridge one week but cannot override a conflicting unique air date', async () => {
  const f = fixture();
  f.remote[0].name = 'Then × And × After';
  f.eps[0].title = 'Then x And x After';
  f.eps[0].aired_on = '2020-02-08';
  const lookup = () => f.resolver.resolve('series', 'tmdb:42:3:9');
  assert.equal((await lookup()).episode, 579);
  f.eps[0].aired_on = '2020-02-09';
  assert.equal(await lookup(), null);
  f.eps[0].aired_on = '2020-02-08';
  f.eps.push({ ...f.eps[0], aired_on: '2020-02-01', title: 'Another title', episode_number: 580 });
  assert.equal(await lookup(), null);
});

function doubleRelease() {
  const f = fixture();
  const dates = ['2020-01-01', '2020-01-08', '2020-01-08', '2020-01-15'];
  const local = ['The Beginning', 'A Duel In The Forest', 'The Battle at the Palace', 'Journey Home'];
  const remote = ['The Beginning', 'Duel in the Dark Forest', 'Battle at the Royal Palace', 'Journey Home'];
  f.eps.length = f.remote.length = 0;
  dates.forEach((date, i) => {
    f.eps.push({ kind: 'regular', episode_number: 51 + i, title: local[i], aired_on: date });
    f.remote.push({ season_number: 3, episode_number: 1 + i, name: remote[i], air_date: date });
  });
  f.lookup = n => f.resolver.resolve('series', 'tmdb:42:3:' + n);
  return f;
}

test('translated double release matches in both directions between two unique neighbors', async () => {
  const f = doubleRelease();
  assert.equal((await f.lookup(2)).episode, 52);
  assert.equal((await f.lookup(3)).episode, 53);
  const result = await new IdAudit({ ...f, logger: { info() {} } }).runOnce();
  assert.equal(result.checks, 4);
  assert.equal(result.failed, 0);
});

test('order cannot fill a gap without both neighbors, a clear title and a consistent offset', async () => {
  for (const change of [
    f => f.eps.pop(),
    f => f.eps.shift(),
    f => { f.eps[3].episode_number++; },
    f => { f.eps[1].title = 'Another Story'; },
    f => { f.eps[2].title = f.eps[1].title; },
    f => { f.eps[1].kind = 'special'; },
    f => { f.eps[1].title += ' Part 2'; f.remote[1].name += ' Part 1'; },
    f => { f.eps[1].aired_on = '2020-02-01'; },
    f => { f.remote[2].episode_number = 4; },
    f => { f.eps[1].title = f.remote[2].name; }
  ]) {
    const f = doubleRelease();
    change(f);
    assert.equal(await f.lookup(2), null, String(change));
  }
});

test('part labels and digits agree without conflating different parts', async () => {
  const f = fixture();
  f.remote[0].name = 'The Water Taxi (1)';
  f.remote.push({ ...f.remote[0], name: 'The Water Taxi (2)', episode_number: 10 });
  f.eps[0].title = 'The Water Taxi (Part One)';
  assert.equal((await f.resolver.resolve('series', 'tmdb:42:3:9')).episode, 579);
  assert.equal(await f.resolver.resolve('series', 'tmdb:42:3:10'), null);
});

test('TMDB setup lets other work run while matching a long season', async () => {
  const f = fixture();
  const day = i => new Date(Date.UTC(1995, 0, 1 + i * 2)).toISOString().slice(0, 10);
  f.remote.length = 0;
  for (let i = 0; i < 1000; i++) f.remote.push({ season_number: 3, episode_number: i + 1, name: `Story number ${i} begins`, air_date: day(i) });
  const local = f.remote.map(e => ({ kind: 'regular', episode_number: e.episode_number, title: e.name, aired_on: e.air_date }));
  let turns = 0, done = false;
  const watch = () => { turns++; if (!done) setImmediate(watch); };
  setImmediate(watch);
  const result = await f.tmdbEpisodes.coordinates('42', () => false, local);
  done = true;
  assert.ok(turns >= 5, `other work ran ${turns} times`);
  assert.equal(result.ordered.get(500).episode, 500);
});

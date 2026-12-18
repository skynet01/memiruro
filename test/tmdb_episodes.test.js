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

test('TMDB uses its own numbering and the audit checks the reverse coordinate', async () => {
  const f = fixture();
  assert.deepEqual(await f.resolver.resolve('series', 'tmdb:42:3:9'), { id: 'show', episode: 579 });
  const audit = new IdAudit({ ...f, logger: { info() {} } });
  const result = await audit.runOnce();
  assert.equal(result.recoveredTmdb, 1);
  assert.equal(result.failed, 0);
  f.eps[0].aired_on = null;
  assert.equal((await audit.runOnce()).failed, 1);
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

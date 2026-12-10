const test = require('node:test');
const assert = require('node:assert/strict');
const IdIndex = require('../lib/services/id_index');
const IdResolver = require('../lib/services/id_resolver');
const logger = { info() {}, warn() {}, debug() {} };
const eps = (count, season = 1, offset = 0) => Array.from({ length: count }, (_, i) => ({ episode_number: i + 1, aired_season_number: season, absolute_number: offset + i + 1 }));
async function setup(rows, fribb, episodes) {
  const index = new IdIndex({ logger, getRedisClient: async () => null });
  await index.load(); await index.refreshFribb(fribb, 'fixture'); index.ingest(rows); await index.flush();
  const api = { listEpisodes: async id => { if (!episodes[id]) throw Error('missing cour'); return episodes[id]; } };
  const resolver = new IdResolver({ api, index, logger, cacheWrap: (k, t, fn) => fn(),
    fetchJson: () => { throw Error('Cinemeta should not be called'); }, ttl: { hit: 60, miss: 1 } });
  return { index, resolver };
}
test('indexed Baki-Dou tt, tvdb and tmdb reach Part 2 with no metadata calls', async () => {
  const { resolver } = await setup([
    { id: 'p1', format: 'ONA', external_ids: { anilist: ['176509'], imdb: ['tt38201910'], tvdb: ['467753'], tmdb_tv: ['300054'] } },
    { id: 'p2', format: 'ONA', external_ids: { tvdb: ['467753'], tmdb_tv: ['300054'] } }
  ], [{ anilist_id: 176509, imdb_id: ['tt38201910'], themoviedb_id: { tv: 300054 }, season: { tvdb: 1, tmdb: 1 } }], { p1: eps(13), p2: eps(12, 1, 13) });
  for (const prefix of ['tt38201910', 'tvdb:467753', 'tmdb:300054']) {
    assert.deepEqual(await resolver.resolve('series', prefix + ':1:16'), { id: 'p2', episode: 3 });
    assert.deepEqual(await resolver.resolve('series', prefix + ':1:25'), { id: 'p2', episode: 12 });
    assert.equal(await resolver.resolve('series', prefix + ':0:1'), null);
  }
});
test('Frieren seasons and One Piece absolute order retain their guards', async () => {
  const { resolver } = await setup([
    { id: 'f1', format: 'TV', external_ids: { imdb: ['tt1'] } }, { id: 'f2', format: 'TV', external_ids: { imdb: ['tt1'] } },
    { id: 'op', format: 'TV', external_ids: { imdb: ['tt2'] } }
  ], [{ anilist_id: 1 }], { f1: eps(28), f2: eps(12, 2, 28), op: eps(1100, null) });
  assert.deepEqual(await resolver.resolve('series', 'tt1:2:4'), { id: 'f2', episode: 4 });
  assert.deepEqual(await resolver.resolve('series', 'tt2:1:1099'), { id: 'op', episode: 1099 });
  assert.equal(await resolver.resolve('series', 'tt2:2:4'), null);
});
test('movie ids prefer MOVIE; every local anime ID scheme resolves both coordinates', async () => {
  const { resolver } = await setup([
    { id: 'tv', format: 'TV', external_ids: { imdb: ['tt3'] } },
    { id: 'film', format: 'MOVIE', external_ids: { imdb: ['tt3'], tmdb_movie: ['33'] } },
    { id: 'show', format: 'TV', external_ids: { anidb: ['4'], kitsu: ['5'], mal: ['6'], anilist: ['7'] } }
  ], [{ anilist_id: 7 }], { show: eps(12) });
  assert.deepEqual(await resolver.resolve('movie', 'tt3'), { id: 'film', episode: 1 });
  assert.deepEqual(await resolver.resolve('movie', 'tmdb:33'), { id: 'film', episode: 1 });
  for (const prefix of ['anidb:4', 'kitsu:5', 'mal:6', 'anilist:7']) {
    assert.deepEqual(await resolver.resolve('series', prefix + ':3'), { id: 'show', episode: 3 });
    assert.deepEqual(await resolver.resolve('series', prefix + ':1:3'), { id: 'show', episode: 3 });
    assert.equal(await resolver.resolve('series', prefix + ':0:3'), null);
  }
});
test('TMDB differing season and episode offsets are explicit; missing hints fail closed', async () => {
  const { resolver } = await setup([
    { id: 'r2', format: 'TV', external_ids: { anilist: ['108632'], tmdb_tv: ['65942'] } },
    { id: 'unknown', format: 'TV', external_ids: { tmdb_tv: ['99'] } }
  ], [{ anilist_id: 108632, themoviedb_id: { tv: 65942 }, season: { tvdb: 2, tmdb: 1 }, episode_offset: { tmdb: 26 } }],
  { r2: eps(12, 2, 25), unknown: eps(12, 2) });
  assert.deepEqual(await resolver.resolve('series', 'tmdb:65942:1:29'), { id: 'r2', episode: 3 });
  assert.equal(await resolver.resolve('series', 'tmdb:65942:2:3'), null);
  assert.equal(await resolver.resolve('series', 'tmdb:99:2:3'), null);
});
test('known index miss never falls back to Cinemeta and missing cour fails closed', async () => {
  const { resolver } = await setup([
    { id: 'p1', format: 'TV', external_ids: { imdb: ['tt4'] } }, { id: 'p2', format: 'TV', external_ids: { imdb: ['tt4'] } }
  ], [{ anilist_id: 1 }], { p1: eps(12) });
  await assert.rejects(resolver.resolve('series', 'tt4:1:1'), /missing cour/);
  resolver.api.listEpisodes = async () => eps(12);
  assert.equal(await resolver.resolve('series', 'tt4:3:1'), null);
});

test('metadata selects series entries and a partial first cour never shifts S1 coordinates', async () => {
  const { resolver } = await setup([
    { id: 'film', format: 'MOVIE', external_ids: { imdb: ['tt5'] } },
    { id: 'p2', format: 'TV', external_ids: { imdb: ['tt5'] } }
  ], [{ anilist_id: 1 }], { p2: eps(12, 1, 13) });
  assert.deepEqual(await resolver.resolve('series', 'tt5'), { id: 'p2', episode: 1 });
  assert.equal(await resolver.resolve('series', 'tt5:1:3'), null);
});
test('an anime local id with S2 coordinates fails closed before the index loads', async () => {
  const resolver = new IdResolver({ index: { lookup: async () => [] },
    api: { lookupByExternalId: async () => [{ id: 's' }], getAnime: async () => ({ id: 's', format: 'TV' }),
      listEpisodes: async () => eps(12, 2, 12) }, cacheWrap: (k, t, fn) => fn(), ttl: { hit: 60, miss: 1 } });
  assert.deepEqual(await resolver.resolve('series', 'mal:10:2:3'), { id: 's', episode: 3 });
  assert.equal(await resolver.resolve('series', 'mal:10:0:3'), null);
});

test('ambiguous local IDs prefer Miruro-own links over inferred links', async () => {
  const { resolver } = await setup([
    { id: 'own', format: 'TV', external_ids: { mal: ['50'] } },
    { id: 'inferred', format: 'TV', external_ids: { anilist: ['60'] } }
  ], [{ anilist_id: 60, mal_id: 50 }], {});
  assert.deepEqual(await resolver.resolve('series', 'mal:50:3'), { id: 'own', episode: 3 });
});
test('cold series metadata uses Cinemeta series and earliest indexed season', async () => {
  const fetched = [];
  const resolver = new IdResolver({ api: { listAnimePage: async () => ({data:[{id:'s', format:'TV'}]}) },
    cacheWrap: (k,t,fn) => fn(), ttl:{hit:60,miss:1}, fetchJson: async url => { fetched.push(url); return {meta:{name:'Frieren', genres:['Animation'],country:'Japan'}}; } });
  await resolver.resolve('series', 'tt555');
  assert.ok(fetched[0].includes('/meta/series/'));
  const { resolver: indexed } = await setup([
    { id:'s2', format:'TV',season_year:2026,external_ids:{imdb:['tt555']} },
    { id:'s1', format:'TV',season_year:2023,external_ids:{imdb:['tt555']} }
  ], [{anilist_id:1}], {});
  assert.deepEqual(await indexed.resolve('series','tt555'), {id:'s1',episode:1});
});

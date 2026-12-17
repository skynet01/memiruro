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
  resolver.fetchJson = async () => null;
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

test('entry-specific unsuffixed Jujutsu Kaisen and Re:Zero IDs retain their own season', async () => {
  const { resolver } = await setup([
    { id: 'jjk-s1', format: 'TV', season_year: 2020, external_ids: { anilist: ['113415'], imdb: ['tt12343534'], tvdb: ['377543'] } },
    { id: 'jjk-s2', format: 'TV', season_year: 2023, external_ids: { anilist: ['145064'], mal: ['51009'], kitsu: ['45857'], anidb: ['17196'], imdb: ['tt12343534'], tvdb: ['377543'] } },
    { id: 'rezero-s1', format: 'TV', season_year: 2016, external_ids: { anilist: ['21355'], imdb: ['tt5607616'], tvdb: ['305089'] } },
    { id: 'rezero-s2-p2', format: 'TV', season_year: 2021, external_ids: { anilist: ['119661'], imdb: ['tt5607616'], tvdb: ['305089'] } }
  ], [{ anilist_id: 145064 }, { anilist_id: 119661 }], {});
  for (const prefix of ['anilist:145064', 'mal:51009', 'kitsu:45857', 'anidb:17196']) {
    assert.deepEqual(await resolver.resolve('series', prefix), { id: 'jjk-s2', episode: 1 });
    assert.deepEqual(await resolver.resolve('series', prefix + ':3'), { id: 'jjk-s2', episode: 3 });
  }
  assert.deepEqual(await resolver.resolve('series', 'anilist:119661'), { id: 'rezero-s2-p2', episode: 1 });
  assert.deepEqual(await resolver.resolve('series', 'anilist:119661:3'), { id: 'rezero-s2-p2', episode: 3 });
});

test('partial Mushoku Tensei S2 never shifts part 2 onto E1; complete coverage maps both cours', async () => {
  const p1 = { id: 'bDyPmqJlJ0w-Be7e3N7vNa8BGr8NYv1y', format: 'TV', external_ids: { anilist: ['146065'], tvdb: ['371310'] } };
  const p2 = { id: 'yp63PjuERFSqjc7ee-fZjfUljJUO5A3F', format: 'TV', external_ids: { anilist: ['166873'], imdb: ['tt13293588'], tvdb: ['371310'] } };
  const fribb = [
    { anilist_id: 146065, tvdb_id: 371310, imdb_id: ['tt13293588'], season: { tvdb: 2 } },
    { anilist_id: 166873, tvdb_id: 371310, imdb_id: ['tt13293588'], season: { tvdb: 2 }, episode_offset: { tvdb: 12 } }
  ];
  const { index, resolver } = await setup([p2], fribb, { [p1.id]: eps(12, 2, 25), [p2.id]: eps(12, 2, 37) });
  let cinemeta = 0;
  resolver.fetchJson = async () => { cinemeta++; return { meta: { name: 'Mushoku Tensei', genres: ['Animation'], country: 'Japan' } }; };
  resolver.api.listAnimePage = async () => ({ data: [p1, p2] });
  assert.equal(await resolver.resolve('series', 'tvdb:371310:2:1'), null);
  assert.deepEqual(await resolver.resolve('series', 'tt13293588:2:1'), { id: p1.id, episode: 1 });
  assert.equal(cinemeta, 1, 'incomplete IMDb coverage uses the previous path');
  assert.deepEqual(await resolver.resolve('series', 'tvdb:371310:2:13'), { id: p2.id, episode: 1 });
  resolver.api.listAnimePage = async () => ({ data: [p2] });
  assert.equal(await resolver.resolve('series', 'tt13293588:2:1'), null, 'an incomplete fallback must also fail closed');
  index.ingest([p1]); await index.flush();
  resolver.fetchJson = () => { throw Error('complete index should not call Cinemeta'); };
  for (const prefix of ['tt13293588', 'tvdb:371310']) {
    assert.deepEqual(await resolver.resolve('series', prefix + ':2:1'), { id: p1.id, episode: 1 });
    assert.deepEqual(await resolver.resolve('series', prefix + ':2:13'), { id: p2.id, episode: 1 });
  }
});
test('an unanchored S2-only absolute range fails closed instead of guessing its season start', async () => {
  const { resolver } = await setup([{ id: 'p2', format: 'TV', external_ids: { tvdb: ['371310'] } }],
    [{anilist_id:1}], {p2:eps(12,2,37)});
  assert.equal(await resolver.resolve('series','tvdb:371310:2:1'),null);
});
test('sixteen Yamishibai seasons resolve with bounded episode-list concurrency and no truncation', async () => {
  const rows = Array.from({length:16},(_,n)=>({id:`y${n+1}`,format:'TV',external_ids:{imdb:['tt3111906']}}));
  const episodes = Object.fromEntries(rows.map((row,n)=>[row.id,eps(13,n+1,n*13)]));
  const {resolver} = await setup(rows,[{anilist_id:1}],episodes);
  let active=0,peak=0;
  resolver.api.listEpisodes=async id=>{ active++;peak=Math.max(active,peak);await new Promise(r=>setImmediate(r));active--;return episodes[id]; };
  assert.deepEqual(await resolver.resolve('series','tt3111906:1:1'),{id:'y1',episode:1});
  assert.deepEqual(await resolver.resolve('series','tt3111906:16:13'),{id:'y16',episode:13});
  assert.ok(peak<=4 && peak>1);
});

test('indexed S1 retains existing aired-season ordering when absolute numbers are missing', async () => {
  const {resolver}=await setup([{id:'s1',format:'TV',external_ids:{imdb:['tt66']}}],
    [{anilist_id:1}],{s1:[{episode_number:1,aired_season_number:1,absolute_number:null}]});
  assert.deepEqual(await resolver.resolve('series','tt66:1:1'),{id:'s1',episode:1});
});

test('missing later cours trigger safe IMDb fallback past the indexed end in S1 and S2', async () => {
  for (const season of [1,2]) {
    const first={id:'first',format:'TV',external_ids:{anilist:['100'],imdb:['tt99'],tvdb:['99']}};
    const later={id:'later',format:'TV',external_ids:{imdb:['tt99'],tvdb:['99']}};
    const {resolver}=await setup([first],[{anilist_id:100,season:{tvdb:season}}],
      {first:eps(12,season,season===1?0:25),later:eps(12,season,season===1?12:37)});
    resolver.fetchJson=async()=>({meta:{name:'Split show',genres:['Animation'],country:'Japan'}});
    // Retain the index-only first cour when search sees only the newer cour.
    resolver.api.listAnimePage=async()=>({data:[later]});
    assert.deepEqual(await resolver.resolve('series',`tt99:${season}:13`),{id:'later',episode:1});
    assert.equal(await resolver.resolve('series',`tvdb:99:${season}:13`),null);
    resolver.api.listAnimePage=async()=>({data:[first]});
    assert.equal(await resolver.resolve('series',`tt99:${season}:13`),null,'an incomplete fallback also fails closed');
  }
});

test('indexed IMDb S1 with a missing first cour can recover through search without shifting episodes', async () => {
  const p1={id:'p1',format:'TV',external_ids:{imdb:['tt77']}};
  const p2={id:'p2',format:'TV',external_ids:{imdb:['tt77']}};
  const {resolver}=await setup([p2],[{anilist_id:1}],{p1:eps(13),p2:eps(12,1,13)});
  resolver.fetchJson=async()=>({meta:{name:'Split show',genres:['Animation'],country:'Japan'}});
  resolver.api.listAnimePage=async()=>({data:[p1,p2]});
  assert.deepEqual(await resolver.resolve('series','tt77:1:3'),{id:'p1',episode:3});
  resolver.api.listAnimePage=async()=>({data:[p2]});
  assert.equal(await resolver.resolve('series','tt77:1:3'),null);
});

test('a missing absolute number does not hide verified matches or close a gap', async () => {
  const row = { id: 'op', format: 'TV', external_ids: { tvdb: ['9'] } };
  const list = [578, 579, 581, null].map((absolute_number, i) =>
    ({ episode_number: 578 + i, absolute_number, aired_season_number: i ? 16 : 15 }));
  const { resolver } = await setup([row], [{ anilist_id: 1 }], { op: list });
  const lookup = n => resolver.resolve('series', 'tvdb:9:16:' + n);
  assert.deepEqual(await lookup(1), { id: 'op', episode: 579 });
  assert.equal(await lookup(2), null);
  assert.deepEqual(await lookup(3), { id: 'op', episode: 580 });
  assert.equal(await lookup(4), null);
  list[3].absolute_number = 581;
  assert.equal(await lookup(3), null);
});

test('one TV season hint repairs regular tags without rewriting specials, other seasons or cache', async () => {
  const candidate = { format: 'TV', hints: [{ season: { tvdb: 2 } }] };
  const episodes = [0, null, 2, 0].map((aired_season_number, i) =>
    ({ aired_season_number, kind: i === 3 ? 'special' : 'regular' }));
  const tags = () => IdResolver.seasonEpisodes(candidate, episodes).map(e => e.aired_season_number);
  assert.deepEqual(tags(), [2, 2, 2, 0]);
  assert.equal(episodes[0].aired_season_number, 0);
  episodes[2].aired_season_number = 3;
  assert.deepEqual(tags(), [0, null, 3, 0]);
  episodes[2].aired_season_number = 2;
  candidate.hints.push({ season: { tvdb: 3 } });
  assert.deepEqual(tags(), [0, null, 2, 0]);
});

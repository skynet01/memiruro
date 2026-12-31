const test = require('node:test');
const assert = require('node:assert/strict');
const AniZipEpisodes = require('../lib/services/anizip_episodes');
const IdResolver = require('../lib/services/id_resolver');

function fixture() {
  const candidate = { id: 'show', format: 'TV', external_ids: { imdb: ['tt1'], tvdb: ['42'], anilist: ['9'] } };
  const episodes = [10, 11, 13, 14].map((n, i) => ({ kind: 'regular', episode_number: 10 + i,
    aired_season_number: i ? 2 : 1, absolute_number: n, aired_on: '2020-02-' + n }));
  const data = { mappings: { anilist_id: 9, thetvdb_id: 42, imdb_id: 'tt1' },
    episodes: [11, 12, 13, 14].map(n => ({ tvdbShowId: 42, seasonNumber: n === 12 ? 0 : 2,
      episodeNumber: n === 11 ? 1 : n - 11, absoluteEpisodeNumber: n, airDate: '2020-02-' + n })) };
  const cacheWrap = (key, ttl, load) => load();
  const aniZip = new AniZipEpisodes({ cacheWrap, request: async () => ({ ok: true, json: async () => data }) });
  const resolver = new IdResolver({ aniZip, cacheWrap, api: { listEpisodes: async () => episodes },
    index: { lookup: async () => [candidate] } });
  return { candidate, episodes, data, aniZip, resolver };
}

test('fresh Ani.zip records preserve episode IDs and English titles', async () => {
  const { candidate, data, aniZip } = fixture();
  Object.assign(data.episodes[0], { tvdbId: 77, title: { en: 'The last stand' } });
  const [row] = await aniZip.list(candidate, 'tvdb', '42');
  assert.equal(row.title, 'The last stand');
  assert.equal(row.tvdbEpisode, 77);
});

test('a season-zero special consumes an absolute number but leaves regular numbering intact', async () => {
  const { resolver } = fixture();
  for (const prefix of ['tt1', 'tvdb:42']) {
    for (const n of [1, 2, 3]) assert.deepEqual(await resolver.resolve('series', prefix + ':2:' + n),
      { id: 'show', episode: 10 + n });
  }
});

test('Ani.zip rejects conflicting IDs, dates, duplicate coordinates and absolute numbers', async () => {
  for (const change of [f => { f.data.mappings.thetvdb_id = 43; }, f => { f.data.mappings.anilist_id = 10; },
    f => { f.data.episodes[2].airDate = '2020-02-15'; }, f => f.data.episodes.push(f.data.episodes[2]),
    f => { f.episodes[2].absolute_number = 17; }]) {
    const f = fixture();
    change(f);
    assert.equal(await f.resolver.resolve('series', 'tvdb:42:2:2'), null);
  }
});

test('no remote lookup on an intact match and no repeated requests during an outage', async () => {
  const { resolver, aniZip } = fixture();
  let calls = 0;
  aniZip.request = async () => { calls++; throw Error('offline'); };
  assert.equal((await resolver.resolve('series', 'tvdb:42:2:1')).episode, 11);
  assert.equal(calls, 0);
  for (let i = 0; i < 2; i++) assert.equal(await resolver.resolve('series', 'tvdb:42:2:2'), null);
  assert.equal(calls, 1);
});

test('an unnumbered duplicate cannot displace an exact date and absolute number', async () => {
  const { resolver, episodes } = fixture();
  episodes.push({ ...episodes[2], episode_number: 14, absolute_number: null });
  assert.deepEqual(await resolver.resolve('series', 'tvdb:42:2:2'), { id: 'show', episode: 12 });
});

test('a displaced absolute number cannot also match a nonexistent final episode', async () => {
  const { resolver } = fixture();
  assert.equal(await resolver.resolve('series', 'tt1:2:4'), null);
});

// Doraemon S17E29-33: Miruro lists the episode that aired last ahead of the four before it.
function swapped() {
  const f = fixture();
  const dates = { 10: '10', 11: '11', 12: '16', 13: '13', 14: '14', 15: '17' };
  f.episodes.splice(0, Infinity, ...Object.entries(dates).map(([n, day]) => ({ kind: 'regular', episode_number: +n,
    aired_season_number: n > 10 ? 2 : 1, absolute_number: +n, aired_on: '2020-02-' + day })));
  f.data.episodes = [11, 13, 14, 12, 15].map((n, i) => ({ tvdbShowId: 42, seasonNumber: 2, episodeNumber: i + 1,
    absoluteEpisodeNumber: n, airDate: '2020-02-' + dates[n] }));
  return f;
}

test('air dates that run backwards within a season are settled by Ani.zip', async () => {
  const { resolver } = swapped();
  for (const prefix of ['tt1', 'tvdb:42']) {
    const played = [];
    for (const n of [1, 2, 3, 4, 5]) played.push((await resolver.resolve('series', prefix + ':2:' + n))?.episode);
    assert.deepEqual(played, [11, 13, 14, 12, 15]);
  }
});

test('only the episodes with backward dates need Ani.zip, and an outage keeps the Miruro order', async () => {
  const { resolver, aniZip } = swapped();
  let calls = 0;
  aniZip.request = async () => { calls++; throw Error('offline'); };
  for (const [n, expected] of [[1, 11], [5, 15]]) assert.equal((await resolver.resolve('series', 'tt1:2:' + n)).episode, expected);
  assert.equal(calls, 0);
  assert.equal((await resolver.resolve('series', 'tt1:2:2')).episode, 12);
  assert.equal(calls, 1);
});

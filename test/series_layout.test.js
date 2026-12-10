const test = require('node:test');
const assert = require('node:assert/strict');
const IdIndex = require('../lib/services/id_index');
const IdResolver = require('../lib/services/id_resolver');
const { MetaHandler } = require('../lib/handlers');

const logger = { info() {}, warn() {}, debug() {}, error() {} };
const range = (n, from = 1) => Array.from({ length: n }, (_, i) => from + i);
// Baki-Dou: Cinemeta S1 has 25 episodes; Miruro splits them into p1 (1-13,
// IMDb-tagged) and Part 2 p2 (no IMDb id, absolute 14-25).
const rows = [
  { id: 'p1', format: 'ONA', season_year: 2026, title: { english: 'BAKI-DOU' }, external_ids: { imdb: ['tt38201910'], tvdb: ['467753'], tmdb_tv: ['300054'] } },
  { id: 'p2', format: 'ONA', season_year: 2026, title: { english: 'BAKI-DOU Part 2' }, external_ids: { tvdb: ['467753'], tmdb_tv: ['300054'] } }
];
const fullEpisodes = {
  p1: range(13).map(n => ({ episode_number: n, aired_season_number: 1, absolute_number: n, title: 'E' + n })),
  p2: range(12).map(n => ({ episode_number: n, aired_season_number: 1, absolute_number: 13 + n, title: 'P2 E' + n }))
};

async function setup(episodes = fullEpisodes, ingest = rows) {
  const index = new IdIndex({ logger, getRedisClient: async () => null, download: async () => ({ unchanged: true }) });
  await index.load();
  index.ingest(ingest);
  await index.flush();
  const api = {
    async listEpisodes(id) { return episodes[id] || []; },
    async getAnime(id) { return { id, status: 'FINISHED', format: 'ONA', title: { english: id }, episode_counts: { sub: (episodes[id] || []).length } }; },
    async listCharacters() { return []; }
  };
  const cacheWrap = async (key, ttl, fn) => fn();
  const resolver = new IdResolver({ api, index, cacheWrap, fetchJson: async () => null, logger, ttl: { hit: 10, miss: 1 } });
  return { api, resolver };
}

test('a split release lists as one season with episodes pointing at the entry that holds them', async () => {
  const { resolver } = await setup();
  for (const id of ['tt38201910', 'tvdb:467753', 'tmdb:300054']) {
    const whole = await resolver.seriesLayout('series', id);
    assert.equal(whole.layout.length, 25, id);
    assert.deepEqual(whole.layout.map(r => r.season), Array(25).fill(1));
    const e16 = whole.layout[15];
    assert.deepEqual([e16.episode, e16.id, e16.ep.episode_number], [16, 'p2', 3]);
  }
  assert.equal((await resolver.seriesLayout('series', 'tt38201910')).primaryId, 'p1');
});

test('a missing cour, a single entry or episode coordinates keep the single-entry listing', async () => {
  // Part 2 alone in the index: absolute numbers start at 14, so it's incomplete.
  const partial = await setup(fullEpisodes, [{ ...rows[1], external_ids: { ...rows[1].external_ids, imdb: ['tt38201910'] } }]);
  assert.equal(await partial.resolver.seriesLayout('series', 'tt38201910'), null);
  // No absolute numbers: order can't be proven.
  const noAbs = await setup({ p1: fullEpisodes.p1.map(e => ({ ...e, absolute_number: null })), p2: fullEpisodes.p2 });
  assert.equal(await noAbs.resolver.seriesLayout('series', 'tt38201910'), null);
  const { resolver } = await setup();
  assert.equal(await resolver.seriesLayout('series', 'tt38201910:1:16'), null);
  assert.equal(await resolver.seriesLayout('series', 'anilist:1'), null);
  assert.equal(await resolver.seriesLayout('anime', 'miruro:p1'), null);
});

test('details for a show-wide IMDb id list every episode; streams then use the owning entry', async () => {
  const { api, resolver } = await setup();
  const config = { ...require('../lib/config'), cache: { ...require('../lib/config').cache, ttl: { ...require('../lib/config').cache.ttl } } };
  const handler = new MetaHandler(api, logger, config, resolver);
  const { meta } = await handler.handle({ type: 'series', id: 'tt38201910' });
  assert.equal(meta.id, 'tt38201910');
  assert.equal(meta.videos.length, 25);
  const e16 = meta.videos.find(v => v.season === 1 && v.episode === 16);
  assert.equal(e16.id, 'miruro:p2:3');
  assert.deepEqual([e16.imdb_id, e16.imdbSeason, e16.imdbEpisode], ['tt38201910', 1, 16]);
  assert.equal(meta.videos[0].id, 'miruro:p1:1');
});

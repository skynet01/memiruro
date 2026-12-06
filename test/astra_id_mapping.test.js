const test = require('node:test');
const assert = require('node:assert/strict');
process.env.LOG_LEVEL = 'silent';
const IdResolver = require('../lib/services/id_resolver');
const { cacheWrap } = require('../lib/cache');
const logger = { warn() {}, info() {}, debug() {}, error() {} };

function episodesResolver(lists) {
  return new IdResolver({ logger, ttl: { hit: 604800, miss: 86400 }, cacheWrap: (key, ttl, load) => load(),
    fetchJson: async () => ({ meta: { name: 'Fixture', genres: ['Animation'], country: 'Japan' } }),
    api: { listAnimePage: async () => ({ data: Object.keys(lists).map(id => ({ id, format: 'TV', external_ids: { imdb: ['tt123'] } })) }),
      listEpisodes: async id => lists[id] } });
}

test('finding 14: missing absolute numbers cannot swap episodes within one cour', async () => {
  const resolver = episodesResolver({ show: [
    { aired_season_number: 1, episode_number: 2, absolute_number: 2, aired_on: '2025-01-08' },
    { aired_season_number: 1, episode_number: 1, absolute_number: null, aired_on: '2025-01-01' }
  ] });
  assert.deepEqual(await resolver.resolve('series', 'tt123:1:1'), { id: 'show', episode: 1 });
  assert.deepEqual(await resolver.resolve('series', 'tt123:1:2'), { id: 'show', episode: 2 });
});

test('finding 14: conflicting air dates and absolute order across cours decline mapping', async () => {
  const resolver = episodesResolver({
    first: [{ aired_season_number: 1, episode_number: 1, absolute_number: 2, aired_on: '2025-01-01' }],
    second: [{ aired_season_number: 1, episode_number: 1, absolute_number: 1, aired_on: '2025-02-01' }]
  });
  assert.equal(await resolver.resolve('series', 'tt123:1:1'), null);
});

test('finding 14: mixed unconnected date and absolute evidence across cours declines mapping', async () => {
  const resolver = episodesResolver({
    first: [{ aired_season_number: 1, episode_number: 1, absolute_number: null, aired_on: '2025-01-01' }],
    second: [{ aired_season_number: 1, episode_number: 1, absolute_number: 2 }]
  });
  assert.equal(await resolver.resolve('series', 'tt123:1:1'), null);
});

for (const provider of ['Kitsu', 'Cinemeta']) {
  test(`finding 19: malformed ${provider} success is retried after recovery`, async () => {
    let reads = 0;
    const resolver = new IdResolver({ logger, cacheWrap, ttl: { hit: 604800, miss: 86400 },
      fetchJson: async () => ++reads === 1 ? { errors: [] } : provider === 'Kitsu'
        ? { data: [{ attributes: { externalSite: 'anilist/anime', externalId: '1' } }] }
        : { meta: { name: 'Fixture', genres: ['Animation'], country: 'Japan' } },
      api: { lookupByExternalId: async () => [{ id: 'known' }],
        listAnimePage: async () => ({ data: [{ id: 'known', format: 'MOVIE', external_ids: { imdb: ['tt919191'] } }] }) } });
    const args = provider === 'Kitsu' ? ['series', 'kitsu:919191:1'] : ['movie', 'tt919191'];
    await assert.rejects(resolver.resolve(...args), /malformed/i);
    assert.deepEqual(await resolver.resolve(...args), { id: 'known', episode: 1 });
    assert.equal(reads, 2);
  });
}

test('finding 19: confirmed Kitsu absence still uses the negative cache', async () => {
  let reads = 0;
  const resolver = new IdResolver({ logger, cacheWrap, ttl: { hit: 604800, miss: 86400 },
    fetchJson: async () => { reads++; return { data: [] }; }, api: {} });
  assert.equal(await resolver.resolve('series', 'kitsu:929292:1'), null);
  assert.equal(await resolver.resolve('series', 'kitsu:929292:1'), null);
  assert.equal(reads, 1);
});

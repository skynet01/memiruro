const test = require('node:test');
const assert = require('node:assert');
const IdResolver = require('../lib/services/id_resolver');

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function setup({ cinemeta, kitsu, search = [], episodes = {}, lookup = [] } = {}) {
  const calls = { fetch: [], lookup: [], search: [], episodes: [] };
  const cacheStore = new Map();
  const api = {
    async lookupByExternalId(kind, id) { calls.lookup.push([kind, id]); return lookup; },
    async listAnimePage(filters) { calls.search.push(filters); return { data: search }; },
    async listEpisodes(id) { calls.episodes.push(id); return episodes[id] || []; }
  };
  const fetchJson = async (url) => {
    calls.fetch.push(url);
    if (url.includes('cinemeta')) return cinemeta ? { meta: cinemeta } : null;
    if (url.includes('kitsu')) return kitsu || null;
    return null;
  };
  const cacheWrap = async (key, ttl, fn) => {
    if (cacheStore.has(key)) return cacheStore.get(key);
    const value = await fn();
    cacheStore.set(key, value);
    return value;
  };
  return { calls, resolver: new IdResolver({ api, cacheWrap, fetchJson, logger, ttl: { hit: 10, miss: 1 } }) };
}

test('native ids pass through; movie ids default to episode 1', async () => {
  const { resolver } = setup();
  assert.deepStrictEqual(await resolver.resolve('anime', 'miruro:abc:4'), { id: 'abc', episode: 4 });
  assert.deepStrictEqual(await resolver.resolve('anime', 'miruro:abc'), { id: 'abc', episode: 1 });
  assert.strictEqual(await resolver.resolve('series', 'garbage:1'), null);
});

test('anilist and mal ids use the miruro lookup and are cached', async () => {
  const { resolver, calls } = setup({ lookup: [{ id: 'frieren', external_ids: { anilist: ['154587'], mal: ['52991'] } }] });
  assert.deepStrictEqual(await resolver.resolve('series', 'anilist:154587:3'), { id: 'frieren', episode: 3 });
  assert.deepStrictEqual(await resolver.resolve('series', 'anilist:154587:4'), { id: 'frieren', episode: 4 });
  assert.deepStrictEqual(await resolver.resolve('series', 'mal:52991:1'), { id: 'frieren', episode: 1 });
  assert.deepStrictEqual(calls.lookup, [['anilist', 154587], ['mal', 52991]]);
});

test('kitsu ids map through kitsu mappings to anilist', async () => {
  const { resolver, calls } = setup({
    kitsu: { data: [{ attributes: { externalSite: 'myanimelist/anime', externalId: '52991' } }, { attributes: { externalSite: 'anilist/anime', externalId: '154587' } }] },
    lookup: [{ id: 'frieren', external_ids: { anilist: ['154587'] } }]
  });
  assert.deepStrictEqual(await resolver.resolve('anime', 'kitsu:46474:2'), { id: 'frieren', episode: 2 });
  assert.deepStrictEqual(calls.lookup, [['anilist', 154587]]);
});

test('imdb series episodes map by aired season across entries', async () => {
  const { resolver, calls } = setup({
    cinemeta: { name: 'Frieren', genres: ['Animation'], country: 'Japan' },
    search: [
      { id: 's1', format: 'TV', season_year: 2023, external_ids: { imdb: ['tt1'] } },
      { id: 's2', format: 'TV', season_year: 2026, external_ids: { imdb: ['tt1'] } },
      { id: 'other', format: 'TV', season_year: 2024, external_ids: { imdb: ['tt9'] } }
    ],
    episodes: {
      s1: [1, 2].map(n => ({ episode_number: n, aired_season_number: 1, absolute_number: n })),
      s2: [1, 2, 3].map(n => ({ episode_number: n, aired_season_number: 2, absolute_number: 28 + n }))
    }
  });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt1:2:3'), { id: 's2', episode: 3 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt1:1:2'), { id: 's1', episode: 2 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt1:5:1'), null);
  assert.strictEqual(calls.fetch.length, 1, 'cinemeta fetched once');
  assert.deepStrictEqual(calls.episodes.filter(id => id === 'other'), []);
});

test('non-anime imdb titles never hit miruro', async () => {
  const { resolver, calls } = setup({ cinemeta: { name: 'The Simpsons', genres: ['Animation', 'Comedy'], country: 'United States' } });
  assert.strictEqual(await resolver.resolve('series', 'tt0096697:1:1'), null);
  assert.strictEqual(await resolver.resolve('series', 'tt0096697:1:2'), null);
  assert.strictEqual(calls.search.length, 0);
  assert.strictEqual(calls.fetch.length, 1);
});

test('imdb movies prefer MOVIE entries', async () => {
  const { resolver } = setup({
    cinemeta: { name: 'Your Name', genres: ['Animation'], country: 'Japan' },
    search: [{ id: 'tv', format: 'TV', external_ids: { imdb: ['tt5'] } }, { id: 'mv', format: 'MOVIE', external_ids: { imdb: ['tt5'] } }]
  });
  assert.deepStrictEqual(await resolver.resolve('movie', 'tt5'), { id: 'mv', episode: 1 });
});

test('a failed candidate episode list fails the resolution instead of shifting episodes', async () => {
  const { resolver } = setup({
    cinemeta: { name: 'X', genres: ['Animation'], country: 'Japan' },
    search: [{ id: 'a', format: 'TV', season_year: 1, external_ids: { imdb: ['tt7'] } }, { id: 'b', format: 'TV', season_year: 2, external_ids: { imdb: ['tt7'] } }]
  });
  resolver.api.listEpisodes = async (id) => { if (id === 'a') throw new Error('upstream down'); return [{ episode_number: 1, aired_season_number: 1, absolute_number: 13 }]; };
  await assert.rejects(resolver.resolve('series', 'tt7:1:1'), /upstream down/);
});

test('metadata outages are not cached as "not anime"', async () => {
  let attempts = 0;
  const { resolver } = setup();
  resolver.fetchJson = async () => { attempts++; if (attempts === 1) throw new Error('timeout'); return { meta: { name: 'Y', genres: ['Animation'], country: 'Japan' } }; };
  await assert.rejects(resolver.resolve('series', 'tt8:1:1'));
  await resolver.resolve('series', 'tt8:1:1');
  assert.strictEqual(attempts, 2);
});

test('Cinemeta season 0 (specials) never maps to regular episodes', async () => {
  const { resolver } = setup({
    cinemeta: { name: 'Solo', genres: ['Animation'], country: 'Japan' },
    search: [{ id: 'only', format: 'TV', season_year: 2020, external_ids: { imdb: ['tt11'] } }],
    episodes: { only: [{ episode_number: 2, aired_season_number: null, absolute_number: null }] }
  });
  assert.strictEqual(await resolver.resolve('series', 'tt11:0:2'), null);
  assert.deepStrictEqual(await resolver.resolve('series', 'tt11:1:2'), { id: 'only', episode: 2 });
});

test('a single candidate tagged as season 2 is not used for S01', async () => {
  const { resolver } = setup({
    cinemeta: { name: 'Show', genres: ['Animation'], country: 'Japan' },
    search: [{ id: 's2only', format: 'TV', season_year: 2026, external_ids: { imdb: ['tt12'] } }],
    episodes: { s2only: [1, 2].map(n => ({ episode_number: n, aired_season_number: 2, absolute_number: 12 + n })) }
  });
  assert.strictEqual(await resolver.resolve('series', 'tt12:1:1'), null);
  assert.deepStrictEqual(await resolver.resolve('series', 'tt12:2:1'), { id: 's2only', episode: 1 });
});

test('without season tags, S2E5 is not mapped to absolute episode 5', async () => {
  const { resolver } = setup({
    cinemeta: { name: 'Long', genres: ['Animation'], country: 'Japan' },
    search: [{ id: 'long', format: 'TV', season_year: 2000, external_ids: { imdb: ['tt13'] } }],
    episodes: { long: [1, 2, 3, 4, 5, 6].map(n => ({ episode_number: n, aired_season_number: null, absolute_number: n })) }
  });
  assert.strictEqual(await resolver.resolve('series', 'tt13:2:5'), null);
  assert.deepStrictEqual(await resolver.resolve('series', 'tt13:1:5'), { id: 'long', episode: 5 });
});

test('a later cour without absolute numbers sorts after the numbered one', async () => {
  const { resolver } = setup({
    cinemeta: { name: 'Cours', genres: ['Animation'], country: 'Japan' },
    search: [
      { id: 'a', format: 'TV', season_year: 2020, external_ids: { imdb: ['tt14'] } },
      { id: 'b', format: 'TV', season_year: 2020, external_ids: { imdb: ['tt14'] } }
    ],
    episodes: {
      a: [1, 2].map(n => ({ episode_number: n, aired_season_number: 1, absolute_number: n })),
      b: [1, 2].map(n => ({ episode_number: n, aired_season_number: 1, absolute_number: null }))
    }
  });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt14:1:1'), { id: 'a', episode: 1 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt14:1:3'), { id: 'b', episode: 1 });
});

test('stream lookups run on the high lane and fetch candidate lists in parallel', async () => {
  const { resolver } = setup({
    cinemeta: { name: '  Frieren   Beyond ', genres: ['Animation'], country: 'Japan' },
    lookup: [{ id: 'f', external_ids: { anilist: ['1'] } }]
  });
  const seen = [];
  let inFlight = 0;
  let peak = 0;
  resolver.api.lookupByExternalId = async (kind, id, opts) => { seen.push(['lookup', opts?.priority]); return [{ id: 'f' }]; };
  resolver.api.listAnimePage = async (filters, page, opts) => {
    seen.push(['search', opts?.priority, filters.q]);
    return { data: ['x', 'y', 'z'].map((id, i) => ({ id, format: 'TV', season_year: i, status: 'FINISHED', external_ids: { imdb: ['tt15'] } })) };
  };
  resolver.api.listEpisodes = async (id, opts) => {
    seen.push(['episodes', opts?.priority, opts?.status]);
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 10));
    inFlight--;
    return [{ episode_number: 1, aired_season_number: 1, absolute_number: { x: 1, y: 2, z: 3 }[id] }];
  };
  assert.deepStrictEqual(await resolver.resolve('series', 'anilist:1:2', { priority: 'high' }), { id: 'f', episode: 2 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt15:1:2', { priority: 'high' }), { id: 'y', episode: 1 });
  assert.deepStrictEqual(seen.slice(0, 2), [['lookup', 'high'], ['search', 'high', 'frieren beyond']]);
  assert.ok(seen.slice(2).every(([kind, lane, status]) => kind === 'episodes' && lane === 'high' && status === 'FINISHED'));
  assert.strictEqual(peak, 3, 'episode lists fetched together');
});

test('a split release without the IMDb id joins through its shared TVDB/TMDB id', async () => {
  // Baki-dou: Cinemeta lists one 25-episode season; Miruro splits it into the
  // original entry (IMDb-tagged, 13 eps) and "Part 2" (no IMDb id, 12 eps).
  const { resolver } = setup({
    cinemeta: { name: 'Baki-Dou: The Invincible Samurai', genres: ['Animation'], country: 'Japan' },
    search: [
      { id: 'p1', format: 'ONA', season_year: 2026, external_ids: { imdb: ['tt38201910'], tvdb: ['467753'], tmdb_tv: ['300054'] } },
      { id: 'p2', format: 'ONA', season_year: 2026, external_ids: { tvdb: ['467753'], tmdb_tv: ['300054'] } },
      // Same TVDB id but its own IMDb id: a different show to IMDb, left out.
      { id: 'sep', format: 'TV', season_year: 2026, external_ids: { imdb: ['tt999'], tvdb: ['467753'] } },
      { id: 'unrelated', format: 'TV', season_year: 2026, external_ids: { tvdb: ['1'] } }
    ],
    episodes: {
      p1: Array.from({ length: 13 }, (_, i) => ({ episode_number: i + 1, aired_season_number: 1, absolute_number: i + 1 })),
      p2: Array.from({ length: 12 }, (_, i) => ({ episode_number: i + 1, aired_season_number: 1, absolute_number: i + 14 })),
      sep: [{ episode_number: 1, aired_season_number: 1, absolute_number: 1 }],
      unrelated: [{ episode_number: 1, aired_season_number: 1, absolute_number: 1 }]
    }
  });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt38201910:1:13'), { id: 'p1', episode: 13 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt38201910:1:16'), { id: 'p2', episode: 3 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt38201910:1:25'), { id: 'p2', episode: 12 });
  assert.deepStrictEqual(await resolver.resolve('series', 'tt38201910:1:26'), null);
});

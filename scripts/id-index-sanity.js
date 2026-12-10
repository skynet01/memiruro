/** Read-only live check. Run from the Mac: node scripts/id-index-sanity.js */
process.env.ID_INDEX_INTERVAL_MS = '0';
process.env.LOG_LEVEL = 'warn';
process.env.CACHE_ENABLED = 'false';
const fs = require('node:fs/promises');
const config = require('../lib/config');
const logger = require('../lib/logger');
const MiruroApiClient = require('../lib/clients/miruro_api_client');
const IdIndex = require('../lib/services/id_index');
const IdResolver = require('../lib/services/id_resolver');
(async () => {
  const index = new IdIndex({ logger, getRedisClient: async () => null });
  const api = new MiruroApiClient(config, logger, { index });
  index.api = api;
  await index.load();
  // Uses the same worker download/projection as the daily job.
  const fribb = await index.download();
  await index.refreshFribb(fribb.rows, fribb.version);
  console.log(JSON.stringify({ fribbVersion: fribb.version, fribbRows: fribb.rows.length,
    projectedBytes: Buffer.byteLength(JSON.stringify(fribb.rows)),
    storedFribbBytes: [...index.memory.get('fribb')].reduce((n, [k, v]) => n + Buffer.byteLength(k + v), 0) }));
  const ids = ['-n4DMc5Umx-YqAfjJB7c1Db0JRuj4B6v', 'Im_omFAaGG6dKaeSY3-wvHGHJ88XvKJX'];
  for (const id of ids) index.ingest([await api.getAnime(id, { priority: 'low' })]);
  await index.flush();
  const makeResolver = index => new IdResolver({ api, index, logger,
    fetchJson: IdResolver.createFetchJson(logger), cacheWrap: (key, ttl, load) => load(), ttl: { hit: 3600, miss: 60 } });
  const resolver = makeResolver(index);
  const results = [];
  for (const id of ['tt38201910:1:16', 'tt38201910:1:25', 'tmdb:300054:1:16', 'tvdb:467753:1:25']) {
    const result = await resolver.resolve('series', id, { priority: 'low' });
    const expectedEpisode = id.endsWith(':16') ? 3 : 12;
    if (result?.id !== ids[1] || result?.episode !== expectedEpisode) throw Error(`Wrong mapping for ${id}: ${JSON.stringify(result)}`);
    results.push({ requested: id, ...result });
    console.log(JSON.stringify(results.at(-1)));
  }
  const yamishibai = fribb.rows.filter(row => row.ids.imdb?.includes('tt3111906'));
  const anilistIds = [...new Set([113415, 145064, 21355, 119661, 146065, 166873,
    ...yamishibai.flatMap(row => row.ids.anilist || []).map(Number)])];
  const extra = await api.lookupByExternalIds('anilist', anilistIds, { priority: 'low' });
  index.ingest(extra);
  await index.flush();
  const check = async (resolver, requested, expected, state = 'full') => {
    const result = await resolver.resolve('series', requested, { priority: 'low' });
    if (JSON.stringify(result) !== JSON.stringify(expected)) throw Error(`Wrong ${state} mapping for ${requested}: ${JSON.stringify(result)}`);
    const row = { state, requested, result };
    results.push(row); console.log(JSON.stringify(row));
  };
  const jjk = 'hhP2dJm3nbmaK-F-w7UjYY_GQ5MZeV6D';
  for (const id of ['anilist:145064', 'mal:51009', 'kitsu:45857', 'anidb:17196']) {
    await check(resolver, id, { id: jjk, episode: 1 });
  }
  const rezero = extra.find(row => row.external_ids?.anilist?.includes('119661'));
  await check(resolver, 'anilist:119661', { id: rezero.id, episode: 1 });
  const mushokuFirst = 'bDyPmqJlJ0w-Be7e3N7vNa8BGr8NYv1y';
  const mushokuSecond = 'yp63PjuERFSqjc7ee-fZjfUljJUO5A3F';
  const partial = new IdIndex({ logger, getRedisClient: async () => null });
  await partial.load();
  await partial.refreshFribb(fribb.rows, fribb.version);
  partial.ingest(extra.filter(row => row.id === mushokuSecond));
  await partial.flush();
  const partialResolver = makeResolver(partial);
  await check(partialResolver, 'tvdb:371310:2:1', null, 'partial');
  await check(partialResolver, 'tt13293588:2:1', { id: mushokuFirst, episode: 1 }, 'partial (Cinemeta fallback)');
  await check(resolver, 'tt13293588:2:1', { id: mushokuFirst, episode: 1 });
  await check(resolver, 'tvdb:371310:2:1', { id: mushokuFirst, episode: 1 });
  await check(resolver, 'tt13293588:2:13', { id: mushokuSecond, episode: 1 });
  await check(resolver, 'tt3111906:1:1', { id: 'fWPlBQeSiSI-sb8Dj_ChA6mEBVuaPPC0', episode: 1 });
  partial.stop();
  const prefix = new IdIndex({ logger, getRedisClient: async () => null });
  await prefix.load();
  await prefix.refreshFribb(fribb.rows, fribb.version);
  prefix.ingest([await api.getAnime(ids[0], { priority: 'low' }), extra.find(row => row.id === mushokuFirst)]);
  await prefix.flush();
  await check(makeResolver(prefix), 'tt38201910:1:16', { id: ids[1], episode: 3 }, 'first cour only (Cinemeta fallback)');
  await check(makeResolver(prefix), 'tt13293588:2:13', { id: mushokuSecond, episode: 1 }, 'first cour only (Cinemeta fallback)');
  prefix.stop();
  if (process.env.ID_INDEX_SANITY_OUTPUT) await fs.writeFile(process.env.ID_INDEX_SANITY_OUTPUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  index.stop();
})().catch(error => { console.error(error.message); process.exitCode = 1; });

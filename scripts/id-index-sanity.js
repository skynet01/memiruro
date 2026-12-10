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
  const resolver = new IdResolver({ api, index, logger, fetchJson: () => { throw Error('unexpected Cinemeta fallback'); } });
  const results = [];
  for (const id of ['tt38201910:1:16', 'tt38201910:1:25', 'tmdb:300054:1:16', 'tvdb:467753:1:25']) {
    const result = await resolver.resolve('series', id, { priority: 'low' });
    const expectedEpisode = id.endsWith(':16') ? 3 : 12;
    if (result?.id !== ids[1] || result?.episode !== expectedEpisode) throw Error(`Wrong mapping for ${id}: ${JSON.stringify(result)}`);
    results.push({ requested: id, ...result });
    console.log(JSON.stringify(results.at(-1)));
  }
  if (process.env.ID_INDEX_SANITY_OUTPUT) await fs.writeFile(process.env.ID_INDEX_SANITY_OUTPUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  index.stop();
})().catch(error => { console.error(error.message); process.exitCode = 1; });

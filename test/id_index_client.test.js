const test = require('node:test');
const assert = require('node:assert/strict');
process.env.LOG_LEVEL = 'silent';
process.env.CACHE_ENABLED = 'false';
const Client = require('../lib/clients/miruro_api_client');
const config = require('../lib/config');
const logger = { info() {}, warn() {}, debug() {} };
test('every API anime surface ingests rows, including cached pages, without waiting on index work', async () => {
  const rows = [{ id: 'a', external_ids: { imdb: ['tt1'] } }];
  const seen = [];
  const api = new Client(config, logger, { index: { ingest: r => seen.push(...r) }, cacheWrap: (k, t, fn) => fn() });
  api.request = async (path, query, opts) => {
    if (query?.anilist_id_in) { assert.equal(query.limit, 100); assert.deepEqual(query.anilist_id_in, [1, 2]); assert.equal(opts.priority, 'low'); }
    return path === 'v1/anime/a' ? rows[0] : { data: rows };
  };
  await api.listAnimePage({}, 0); await api.trendingSeason('FALL', 2026);
  await api.lookupByExternalIds('anilist', [1, 2], { priority: 'low' }); await api.getAnime('a');
  assert.equal(seen.length, 4);
  await assert.rejects(api.lookupByExternalIds('tvdb', [1]), /Unsupported/);
  await assert.rejects(api.lookupByExternalIds('anilist', Array(101).fill(1)), /100/);
});

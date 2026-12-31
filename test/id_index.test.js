const test = require('node:test');
const assert = require('node:assert/strict');
const IdIndex = require('../lib/services/id_index');
const logger = { info() {}, warn() {}, debug() {} };
const fribb = [{ anilist_id: 176509, mal_id: 58573, imdb_id: ['tt38201910'], tvdb_id: 467753,
  themoviedb_id: { tv: 300054 }, season: { tvdb: 1, tmdb: 1 } }];
const rows = [
  { id: 'p1', format: 'ONA', external_ids: { anilist: ['176509'], imdb: ['tt38201910'], tvdb: ['467753'], tmdb_tv: ['300054'] } },
  { id: 'p2', format: 'ONA', external_ids: { anilist: ['9999'], tvdb: ['467753'], tmdb_tv: ['300054'] } },
  { id: 'conflict', format: 'TV', external_ids: { imdb: ['tt999'], tvdb: ['467753'] } }
];
async function setup(options = {}) {
  const index = new IdIndex({ logger, getRedisClient: async () => null, download: async () => ({ unchanged: true }), ...options });
  await index.load();
  await index.refreshFribb(fribb, 'fixture');
  index.ingest(rows);
  await index.flush();
  return index;
}
test('Miruro ingestion joins Baki-Dou siblings without Fribb links and rejects conflicting IMDb', async () => {
  const index = await setup();
  assert.deepEqual((await index.lookup('imdb', 'tt38201910')).map(x => x.id).sort(), ['p1', 'p2']);
  assert.deepEqual((await index.lookup('mal', '58573')).map(x => x.id).sort(), ['p1', 'p2']);
  assert.equal(index.snapshot().fribbVersion, 'fixture');
  assert.ok(index.snapshot().miruroLinks >= 9);
});
test('Miruro wins over contradictory Fribb fields, including after a correction', async () => {
  const index = await setup();
  index.ingest([{ ...rows[0], external_ids: { anilist: ['176509'], imdb: ['tt777'], tvdb: ['1'] } }]);
  await index.flush();
  assert.deepEqual(await index.lookup('imdb', 'tt38201910'), []);
  assert.equal((await index.lookup('imdb', 'tt777'))[0].id, 'p1');
});
test('daily build batches only unlinked AniList ids, sweeps lists and retains the last Fribb on failure', async () => {
  let fail = false;
  const batches = [];
  const api = {
    async lookupByExternalIds(kind, ids, opts) { assert.equal(opts.priority, 'low'); assert.ok(ids.length <= 100); batches.push(ids); return rows.slice(0, 2); },
    async listAnimePage() { return { data: [] }; }, async trendingSeason() { return []; }
  };
  const index = new IdIndex({ logger, api, getRedisClient: async () => null,
    download: async () => { if (fail) throw Error('offline'); return { rows: fribb, version: 'v1' }; } });
  await index.load();
  await index.runOnce();
  assert.equal((await index.lookup('imdb', 'tt38201910')).length, 2);
  await index.runOnce();
  assert.equal(batches.length, 1);
  fail = true;
  await index.runOnce();
  assert.equal((await index.lookup('imdb', 'tt38201910')).length, 2);
  assert.equal(index.snapshot().fribbVersion, 'v1');
  assert.ok(index.snapshot().lastError);
});


test('Redis hash layout stays bounded, expires within three days and survives a cold restart', async () => {
  const { redis, hashes, ttls } = require('./fixtures/index_redis')();
  const index = await setup({ getRedisClient: async () => redis });
  await index.runOnce();
  assert.ok(hashes.size <= 11);
  assert.ok([...hashes.keys()].every(key => /^miruro:idx:(imdb|tvdb|tmdb_tv|tmdb_movie|anidb|kitsu|mal|anilist|fribb|records|meta)$/.test(key)));
  assert.ok([...hashes.keys()].every(key => ttls.get(key) > 0 && ttls.get(key) <= 259200));
  const cold = new IdIndex({ logger, getRedisClient: async () => redis });
  await cold.load();
  assert.deepEqual((await cold.lookup('imdb', 'tt38201910')).map(x => x.id).sort(), ['p1', 'p2']);
});
test('stalled Redis reads have one budget and open the circuit; writes fall back to memory', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const index = await setup({ getRedisClient: async () => redis });
  redis.hGet = () => new Promise(() => {});
  const start = performance.now();
  assert.deepEqual(await index.lookup('imdb', 'tt38201910'), []);
  assert.ok(performance.now() - start < 50);
  assert.deepEqual(await index.lookup('imdb', 'tt38201910'), []);
  redis.hGet = async () => { throw Error('Redis down'); };
  index.ingest([{ id: 'new', external_ids: { imdb: ['tt123'] } }]);
  await index.flush();
  assert.equal((await index.lookup('imdb', 'tt123'))[0].id, 'new');
});

test('rows arriving while startup waits for Redis are retained when it connects', async () => {
  const { redis } = require('./fixtures/index_redis')();
  let connect;
  const index = new IdIndex({ logger, getRedisClient: () => new Promise(r => { connect = r; }) });
  const loading = index.load();
  await new Promise(resolve => setImmediate(resolve));
  index.ingest([{ id: 'during-boot', external_ids: { imdb: ['tt555'] } }]);
  const flushing = index.flush();
  await new Promise(resolve => setImmediate(resolve));
  connect(redis); await loading; await flushing;
  assert.equal((await index.lookup('imdb', 'tt555'))[0]?.id, 'during-boot');
});

test('successful empty lookups are checkpointed; later daily builds only query new Fribb ids', async () => {
  const calls = [];
  const api = { lookupByExternalIds: async (kind, ids) => { calls.push([...ids]); return []; },
    listAnimePage: async () => ({ data: [] }), trendingSeason: async () => [] };
  const index = new IdIndex({ api, logger, getRedisClient: async () => null,
    download: async () => ({ rows: fribb, version: 'v1' }) });
  await index.load(); await index.runOnce(); await index.runOnce();
  assert.deepEqual(calls, [[176509]]);
});

test('empty Redis index types report zero counts after a build', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const api = { lookupByExternalIds: async () => [], listAnimePage: async () => ({ data: [] }), trendingSeason: async () => [] };
  const index = await setup({ getRedisClient: async () => redis, api });
  await index.runOnce();
  assert.equal(index.snapshot().counts.anidb, 0);
  assert.equal(index.snapshot().lastError, null);
});

test('a Miruro MAL-only record gets Fribb aliases even when Fribb also has AniList', async () => {
  const index = await setup();
  index.ingest([{ id: 'mal-only', external_ids: { mal: ['58573'] } }]); await index.flush();
  assert.ok((await index.lookup('imdb', 'tt38201910')).some(r => r.id === 'mal-only'));
});

test('a transient Redis failure can reconnect and restore cold links on the next build', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const warm = await setup({ getRedisClient: async () => redis });
  await warm.runOnce();
  const cold = new IdIndex({ logger, getRedisClient: async () => redis, download: async () => ({ unchanged: true }) });
  await cold.load();
  const hGet = redis.hGet; let blip = true;
  redis.hGet = async (...args) => { if (blip) { blip = false; throw Error('blip'); } return hGet(...args); };
  cold.ingest([{ id: 'new', external_ids: { anilist: ['77'] } }]); await cold.flush();
  await cold.runOnce();
  assert.ok(cold.redis);
  assert.equal((await cold.lookup('imdb', 'tt38201910'))[0].id, 'p1');
});
test('absent IDs are retried after a week so a newly available season is discovered', async () => {
  let now = Date.now(); let available = false;
  const index = new IdIndex({ logger, now: () => now, getRedisClient: async () => null,
    download: async () => ({ rows: fribb, version: 'v1' }), api: {
      lookupByExternalIds: async () => available ? [rows[0]] : [], listAnimePage: async () => ({data:[]}), trendingSeason: async () => []
    } });
  await index.load(); await index.runOnce(); available = true;
  now += 7 * 86400000 + 1; await index.runOnce();
  assert.equal((await index.lookup('imdb', 'tt38201910'))[0]?.id, 'p1');
});
test('slow reads warm the LRU after the foreground budget without disabling healthy IDs', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const index = await setup({ getRedisClient: async () => redis });
  const hGet = redis.hGet;
  redis.hGet = async (...args) => { await new Promise(r => setTimeout(r, 2)); return hGet(...args); };
  await index.lookup('imdb', 'tt38201910');
  await new Promise(r => setTimeout(r, 35));
  assert.equal((await index.lookup('imdb', 'tt38201910'))[0]?.id, 'p1');
});
test('a malformed stored record is skipped during rebuild and counted', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const index = await setup({ getRedisClient: async () => redis });
  await redis.hSet('miruro:idx:records', 'bad', 'old-codec');
  await index.refreshFribb(fribb, 'v2');
  assert.equal((await index.lookup('imdb', 'tt38201910'))[0].id, 'p1');
  assert.equal(index.snapshot().badRecords, 1);
});

test('Redis recovery runs in the background without needing another request', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const index = await setup({ getRedisClient: async () => redis, redisRetryMs: 2 });
  const hGet = redis.hGet; let blip = true;
  redis.hGet = async (...args) => { if (blip) { blip = false; throw Error('blip'); } return hGet(...args); };
  index.ingest([{id:'new',external_ids:{anilist:['77']}}]);await index.flush();
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.ok(index.redis);
  assert.equal((await index.lookup('imdb','tt38201910'))[0]?.id,'p1');
  index.stop();
});

test('an empty Redis after a healthy-connection wipe forces a full Fribb download', async () => {
  const { redis, hashes } = require('./fixtures/index_redis')();
  let received;
  const index = await setup({ getRedisClient: async () => redis, download: async etag => {
    received = etag;
    return etag ? { unchanged: true } : { rows: fribb, version: 'v2' };
  } });
  hashes.clear();
  await index.runOnce();
  assert.equal(received, null);
  assert.ok(await redis.hLen('miruro:idx:fribb') > 0);
});

test('startup restores the compressed Fribb backup even when the daily download returns 304', async () => {
  const { redis } = require('./fixtures/index_redis')();
  const warm = await setup({ getRedisClient: async () => redis });
  await warm.refreshFribb([{ ...fribb[0], anidb_id: 18579 }], 'fixture');
  await warm.runOnce();
  const cold = new IdIndex({ logger, getRedisClient: async () => redis, download: async () => ({ unchanged: true }) });
  await cold.load(); await cold.runOnce();
  assert.ok(cold.fribbBackup, 'startup keeps the Redis Fribb projection in a compressed backup');
  await cold.lookup('anidb', '18579');
  await cold.lookup('mal', '58573');
  redis.hGet = async () => { throw Error('Redis outage'); };
  cold.ingest([{ id: 'only-anilist', external_ids: { anilist: ['176509'] } }]);
  await cold.flush();
  assert.ok((await cold.lookup('tvdb', '467753')).some(row => row.id === 'only-anilist'));
  assert.ok((await cold.lookup('tmdb_tv', '300054')).some(row => row.id === 'only-anilist'));
  assert.ok((await cold.lookup('imdb', 'tt38201910')).some(row => row.id === 'only-anilist'));
  assert.ok((await cold.lookup('anidb', '18579')).some(row => row.id === 'only-anilist'));
  cold.stop();
});

test('a failed startup backup read leaves healthy Redis lookups available and retries on 304', async () => {
  const {redis}=require('./fixtures/index_redis')();
  const warm=await setup({getRedisClient:async()=>redis});await warm.runOnce();
  const all=redis.hGetAll;let once=true;
  redis.hGetAll=async key=>{if(key==='miruro:idx:fribb'&&once){once=false;throw Error('backup read failed');}return all(key)};
  const cold=new IdIndex({logger,getRedisClient:async()=>redis,download:async()=>({unchanged:true})});
  await cold.load();
  assert.ok(cold.redis);
  assert.equal((await cold.lookup('imdb','tt38201910'))[0]?.id,'p1');
  await cold.runOnce();assert.ok(cold.fribbBackup);
  cold.stop();
});

test('unchanged Redis ingestion needs one stored-record read and preserves inferred aliases', async () => {
  const {redis}=require('./fixtures/index_redis')();const index=await setup({getRedisClient:async()=>redis});
  let reads=0;const get=redis.hGet;redis.hGet=async(...args)=>{reads++;return get(...args)};
  index.ingest([rows[0]]);await index.flush();
  assert.equal(reads,1,'unchanged rows must not re-read Fribb and index buckets');
  assert.equal((await index.lookup('mal','58573'))[0].id,'p1');
});
test('a TVDB lookup does not repeat its own sibling join', async () => {
  const {redis}=require('./fixtures/index_redis')();const index=await setup({getRedisClient:async()=>redis});
  let same=0;const get=redis.hGet;redis.hGet=async(...args)=>{if(args[0]==='miruro:idx:tvdb'&&args[1]==='467753')same++;return get(...args)};
  assert.ok((await index.lookup('tvdb','467753')).some(r=>r.id==='p2'));
  assert.equal(same,1);
});

test('the index counts every time Redis stops answering', async () => {
  const redis = { hGet: async () => { throw Error('Redis down'); } };
  const index = new IdIndex({ logger: { info() {}, warn() {} }, getRedisClient: async () => null });
  index.redis = redis;
  assert.equal(index.outages, 0);
  await index.lookup('imdb', 'tt1');
  assert.equal(index.outages, 1);
  await index._fallback(Error('ID index timeout'));
  index.stop();
  assert.equal(index.outages, 2);
});

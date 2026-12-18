const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');

process.env.CACHE_ENABLED = 'false';
process.env.LOG_LEVEL = 'silent';
const config = require('../lib/config');
const MiruroApiClient = require('../lib/clients/miruro_api_client');
const { PoliteQueue, animeTtlSeconds } = MiruroApiClient;

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const noCache = (key, ttl, fn) => fn();
const ttl = config.cache.ttl;

function encode(obj) {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
  const k = Buffer.from('miruro/catalog');
  return Buffer.from(gz.map((b, i) => b ^ k[i % k.length]));
}

function response(status, obj) {
  const body = status === 200 ? encode(obj) : Buffer.from(JSON.stringify(obj));
  return { status, headers: { 'content-type': status === 200 ? 'application/octet-stream' : 'application/problem+json' }, body };
}

// A cache stub that records how each key was stored.
function recordingCache() {
  const store = new Map();
  const wrap = async (key, ttlArg, fn, opts = {}) => {
    if (store.has(key)) return store.get(key).v;
    const v = await fn();
    const empty = Array.isArray(v) && v.length === 0;
    if (v == null || (empty && !opts.allowEmpty)) return v;
    store.set(key, { v, ttl: typeof ttlArg === 'function' ? ttlArg(v) : ttlArg, opts });
    return v;
  };
  return {
    store,
    wrap,
    get: async key => store.get(key)?.v,
    set: async (key, ttlArg, v, opts) => { store.set(key, { v, ttl: ttlArg, opts }); }
  };
}

function client(fetch, cache) {
  return new MiruroApiClient(config, logger, {
    fetch,
    cacheWrap: cache ? cache.wrap : noCache,
    cacheGet: cache ? cache.get : async () => undefined,
    cacheSet: cache ? cache.set : async () => {},
    sleep: async () => {}
  });
}

// ---------------------------------------------------------------------------
// Empty and malformed answers
// ---------------------------------------------------------------------------

test('confirmed-empty episode and character lists are cached with short TTLs', async () => {
  let calls = 0;
  const cache = recordingCache();
  const api = client(async () => { calls++; return response(200, { data: [] }); }, cache);
  assert.deepStrictEqual(await api.listEpisodes('up'), []);
  assert.deepStrictEqual(await api.listEpisodes('up'), []);
  assert.deepStrictEqual(await api.listCharacters('up'), []);
  assert.deepStrictEqual(await api.listCharacters('up'), []);
  assert.strictEqual(calls, 2);
  assert.strictEqual(cache.store.get('episodes:up').ttl, ttl.episodesEmpty);
  assert.strictEqual(cache.store.get('characters:up').ttl, ttl.charactersEmpty);
});

test('malformed episode lists, lookups and trending throw instead of caching empties', async () => {
  const cache = recordingCache();
  const api = client(async () => response(200, { data: 'nope' }), cache);
  await assert.rejects(api.listEpisodes('x'), e => e.status === 502);
  await assert.rejects(api.lookupByExternalId('anilist', 5), e => e.status === 502);
  await assert.rejects(api.trendingSeason('FALL', 2026), e => e.status === 502);
  assert.strictEqual(cache.store.size, 0);
});

// ---------------------------------------------------------------------------
// Mirrors
// ---------------------------------------------------------------------------

test('a failed /health round alone cools no mirror; a following burst succeeds', async () => {
  let up = false;
  const api = client(async (url) => {
    if (url.endsWith('/health') || !up) throw new Error('ENETUNREACH');
    return response(200, { data: [] });
  });
  await api.probeMirrors();
  assert.strictEqual(api._rankedHealthy().length, 4, 'nothing cooled by /health alone');
  up = true;
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => api.request('v1/anime', { shelf: i })));
  assert.deepStrictEqual(results.map(r => r.status), Array(6).fill('fulfilled'));
});

test('/health failure cools a mirror only when real traffic also failed on it', async () => {
  const api = client(async (url) => {
    if (url.startsWith('https://www.miruro.tv')) throw new Error('ECONNRESET');
    return response(200, { data: [] });
  });
  await api.request('v1/anime', { a: 1 }); // one strike on miruro.tv, served by .to
  await api.probeMirrors();
  assert.ok(!api._rankedHealthy().includes('https://www.miruro.tv'));
  assert.strictEqual(api._rankedHealthy().length, 3);
});

test('with every mirror cooling, a burst waits for the one recovery attempt', async () => {
  let calls = 0;
  let release;
  const gate = new Promise(r => { release = r; });
  const api = client(async () => { calls++; await gate; return response(200, { data: [] }); });
  for (const mirror of config.api.mirrors) api.mirrorDownUntil.set(mirror, Date.now() + 60000);
  const burst = Array.from({ length: 5 }, (_, i) => api.request('v1/anime', { shelf: i }));
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(calls, 1, 'only the recovery attempt goes out while it runs');
  release();
  const results = await Promise.allSettled(burst);
  assert.deepStrictEqual(results.map(r => r.status), Array(5).fill('fulfilled'));
  assert.strictEqual(api.recoveryInFlight, false);
});

test('a failed recovery fails the waiting burst without new attempts', async () => {
  let calls = 0;
  const api = client(async () => { calls++; await new Promise(r => setTimeout(r, 10)); throw new Error('ECONNRESET'); });
  for (const mirror of config.api.mirrors) api.mirrorDownUntil.set(mirror, Date.now() + 60000);
  const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => api.request('v1/anime', { shelf: i })));
  assert.strictEqual(calls, 1);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.match(results[1].reason.message, /cooling down/);
});

test('an application error on recovery clears the cooldown of a reachable mirror', async () => {
  const api = client(async (url) => (url.includes('/play') ? response(502, { detail: 'no sources' }) : response(200, { data: [] })));
  for (const mirror of config.api.mirrors) api.mirrorDownUntil.set(mirror, Date.now() + 60000);
  await assert.rejects(api.request('v1/anime/x/episodes/1/play'), e => e.status === 502);
  assert.strictEqual(api._rankedHealthy().length, 1, 'the mirror that answered is back');
  assert.deepStrictEqual(await api.request('v1/anime', { a: 1 }), { data: [] });
});

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

test('PoliteQueue keeps a slot for the high lane while low work stalls', async () => {
  const queue = new PoliteQueue({ maxConcurrent: 3, minIntervalMs: 0, burst: 10, reservedHigh: 1 });
  const stalls = [];
  const low = Array.from({ length: 4 }, () => queue.run(() => new Promise(r => stalls.push(r))));
  await new Promise(r => setTimeout(r, 5));
  assert.strictEqual(queue.active, 2, 'low lane is held to two slots');
  const started = Date.now();
  assert.strictEqual(await queue.run(async () => 'play', { priority: 'high' }), 'play');
  assert.ok(Date.now() - started < 50, 'click did not wait for stalled low calls');
  while (stalls.length) {
    stalls.splice(0).forEach(r => r());
    await new Promise(r => setTimeout(r, 5));
  }
  await Promise.all(low);
});

test('PoliteQueue with one slot never reserves it', async () => {
  const queue = new PoliteQueue({ maxConcurrent: 1, minIntervalMs: 0, reservedHigh: 1 });
  assert.strictEqual(queue.reservedHigh, 0);
  assert.strictEqual(await queue.run(async () => 'ok'), 'ok');
});

test('the client reserves a high slot by default', () => {
  const api = client(async () => response(200, {}));
  assert.ok(api.queue.maxConcurrent >= 2);
  assert.strictEqual(api.queue.reservedHigh, 1);
});

// ---------------------------------------------------------------------------
// TTLs, briefs, priorities, last good /play
// ---------------------------------------------------------------------------

test('airing records live until the next episode airs, briefly around air time', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const airing = (airAt, counts = { sub: 3 }, episode = 4) => ({
    status: 'RELEASING', episode_counts: counts, next_airing: { episode_number: episode, air_at: airAt }
  });
  assert.strictEqual(animeTtlSeconds({ status: 'FINISHED' }, ttl, now), ttl.metaFinished);
  assert.strictEqual(animeTtlSeconds({ status: 'RELEASING' }, ttl, now), ttl.metaAiring, 'no schedule: flat hour');
  assert.strictEqual(animeTtlSeconds(airing('2026-12-05T18:00:00Z'), ttl, now), 6 * 3600, 'until air time');
  assert.strictEqual(animeTtlSeconds(airing('2026-12-11T12:00:00Z'), ttl, now), ttl.metaAiringMax, 'capped');
  assert.strictEqual(animeTtlSeconds(airing('2026-12-05T12:30:00Z'), ttl, now), ttl.metaAiringSoon, 'airs within the hour');
  assert.strictEqual(animeTtlSeconds(airing('2026-12-05T11:00:00Z'), ttl, now), ttl.metaAiringSoon, 'air time passed');
  assert.strictEqual(animeTtlSeconds(airing('2026-12-11T12:00:00Z', { sub: 2 }), ttl, now), ttl.metaAiringSoon,
    'last aired episode has no sources yet');
  assert.strictEqual(animeTtlSeconds(airing('TBA'), ttl, now), ttl.metaAiring, 'unparsable date');
});

test('animeTtlLeft reports what is left of the server-side lifetime', () => {
  const api = client(async () => response(200, {}));
  const fetchedAt = Date.now() - 30 * 60 * 1000;
  assert.ok(Math.abs(api.animeTtlLeft({ status: 'RELEASING', __fetchedAt: fetchedAt }) - 30 * 60) <= 1);
  assert.strictEqual(api.animeTtlLeft({ status: 'RELEASING' }), ttl.metaAiring, 'unknown age: full TTL');
  assert.strictEqual(api.animeTtlLeft({ status: 'RELEASING', __fetchedAt: Date.now() - 5 * 3600 * 1000 }), 60, 'floor');
});

test('old episode lists are settled only for finished titles', async () => {
  const rows = [{ episode_number: 1, aired_on: '2020-01-01' }];
  const make = () => {
    const cache = recordingCache();
    return { cache, api: client(async () => response(200, { data: rows }), cache) };
  };
  let { cache, api } = make();
  await api.listEpisodes('a', { status: 'FINISHED' });
  assert.strictEqual(cache.store.get('episodes:a').ttl, ttl.metaFinished);

  ({ cache, api } = make());
  await api.listEpisodes('b', { status: 'RELEASING' });
  assert.strictEqual(cache.store.get('episodes:b').ttl, ttl.metaAiring, 'airing show back from a break');

  ({ cache, api } = make());
  await api.listEpisodes('c');
  assert.strictEqual(cache.store.get('episodes:c').ttl, ttl.metaAiringMax, 'unknown status: capped');

  ({ cache, api } = make());
  await cache.set('anime:d', 60, { id: 'd', status: 'FINISHED' });
  await api.listEpisodes('d');
  assert.strictEqual(cache.store.get('episodes:d').ttl, ttl.metaFinished, 'status read from the cached record');
});

test('briefs are kept from catalog, lookup and detail rows', async () => {
  const row = { id: 'x', status: 'RELEASING', episode_counts: { sub: 5 }, next_airing: null, episode_duration_minutes: 24, country_of_origin: 'JP', genres: ['A'] };
  const api = client(async (url) => (url.includes('anilist_id_in')
    ? response(200, { data: [{ ...row, id: 'y' }] })
    : response(200, { data: [row], has_more: false, next_cursor: null })));
  await api.listAnimePage({ sort: 'x' });
  await api.lookupByExternalId('anilist', 7);
  assert.deepStrictEqual(Object.keys(api.briefFor('x')).sort(),
    ['at', 'country_of_origin', 'episode_counts', 'episode_duration_minutes', 'id', 'next_airing', 'status', 'title']);
  assert.strictEqual(api.briefFor('y').episode_counts.sub, 5);
  assert.strictEqual(api.briefFor('missing'), null);
  api.briefs.get('x').at = Date.now() - 2 * ttl.metaAiring * 1000;
  assert.strictEqual(api.briefFor('x'), null, 'stale airing brief is not trusted');
});

test('lookups pass the requested priority to the queue', async () => {
  const api = client(async () => response(200, { data: [], has_more: false }));
  const lanes = [];
  const run = api.queue.run.bind(api.queue);
  api.queue.run = (task, opts) => { lanes.push(opts?.priority); return run(task, opts); };
  await api.listAnimePage({ q: 'x' }, 0, { priority: 'high' });
  await api.lookupByExternalId('mal', 1, { priority: 'high' });
  await api.listEpisodes('e', { priority: 'high' });
  await api.listEpisodes('f');
  assert.deepStrictEqual(lanes, ['high', 'high', 'high', 'low']);
});

test('getPlayback staleOk serves the last good payload when a lookup fails', async () => {
  let up = true;
  const cache = recordingCache();
  // The 60 s copy is not cached here, so every call goes upstream.
  const api = new MiruroApiClient(config, logger, {
    fetch: async () => (up ? response(200, { tracks: [{ track: 'ssub', providers: [] }] }) : response(404, { detail: 'gone' })),
    cacheWrap: noCache, cacheGet: cache.get, cacheSet: cache.set, sleep: async () => {}
  });
  const first = await api.getPlayback('z', 1);
  assert.ok(first.__fetchedAt);
  await new Promise(r => setImmediate(r));
  assert.strictEqual(cache.store.get('play:z:1').ttl, ttl.stream);
  up = false;
  await assert.rejects(api.getPlayback('z', 2, { staleOk: true }), 'nothing cached for episode 2');
  const stale = await api.getPlayback('z', 1, { staleOk: true });
  assert.deepStrictEqual([stale.tracks, stale.__stale, stale.__fetchedAt], [first.tracks, true, first.__fetchedAt]);
  api.failures.clear();
  await assert.rejects(api.getPlayback('z', 1), 'without staleOk the error stands');
});

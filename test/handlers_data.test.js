const test = require('node:test');
const assert = require('node:assert');
process.env.LOG_LEVEL = 'silent';
const config = require('../lib/config');
const { CatalogHandler, MetaHandler, StreamHandler, SubtitlesHandler } = require('../lib/handlers');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const { MiruroApiError } = require('../lib/clients/miruro_api_client');

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const playable = { tracks: [{ track: 'raw', providers: [{
  provider: 'icarus', servers: [{ server: 'fixture', streams: [{ url: 'https://source.example/master.m3u8' }] }]
}] }] };

function streamHandler(api, resolver) {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const playback = new PlaybackService({ api, proxy, logger });
  playback.prewarm = () => null;
  return new StreamHandler({ api, logger, config, proxy, playback, resolver });
}

test('stream list uses a known brief instead of fetching the detail record', async () => {
  const resolves = [];
  const playbackOpts = [];
  let detailCalls = 0;
  const api = {
    briefFor: id => (id === 'show' ? { id, status: 'RELEASING', episode_counts: { sub: 3 }, episode_duration_minutes: 24 } : null),
    async getAnime() { detailCalls++; return {}; },
    async getPlayback(id, ep, opts) { playbackOpts.push(opts); return playable; }
  };
  const resolver = { resolve: async (type, id, opts) => { resolves.push(opts); return { id: 'show', episode: 2 }; } };
  const res = await streamHandler(api, resolver).handle({ type: 'series', id: 'anilist:1:2', config: { route: 'server' } });
  assert.strictEqual(res.streams.length, 1);
  assert.match(res.streams[0].title, /24 min/);
  assert.strictEqual(detailCalls, 0);
  assert.deepStrictEqual(resolves, [{ priority: 'high' }]);
  assert.strictEqual(playbackOpts[0].staleOk, true);

  const upcoming = await streamHandler(api, { resolve: async () => ({ id: 'show', episode: 5 }) })
    .handle({ type: 'series', id: 'anilist:1:5', config: {} });
  assert.deepStrictEqual(upcoming.streams, [], 'brief still answers "not out yet"');
  assert.strictEqual(detailCalls, 0);
});

test('subtitle lookups resolve ids on the high lane', async () => {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const lanes = [];
  const handler = new SubtitlesHandler({
    api: { async getPlayback() { return playable; } }, logger, config, proxy,
    resolver: { resolve: async (type, id, opts) => { lanes.push(opts?.priority); return { id: 'x', episode: 1 }; } }
  });
  await handler.handle({ type: 'series', id: 'tt1:1:1' });
  assert.deepStrictEqual(lanes, ['high']);
});

test('catalog max-age is what is left of the server copy; search keys are normalized', async () => {
  const calls = [];
  const api = {
    async listAnimeWindowInfo(filters, skip) {
      calls.push(filters);
      return { items: [{ id: 'a', title: { romaji: 'a' } }], fetchedAt: Date.now() - 90 * 60 * 1000 };
    }
  };
  const handler = new CatalogHandler(api, logger, config);
  const res = await handler.handle({ id: 'miruro_popular', extra: {} });
  assert.ok(Math.abs(res.cacheMaxAge - (config.cache.ttl.catalog - 90 * 60)) <= 1, `max-age ${res.cacheMaxAge}`);
  await handler.handle({ id: 'miruro_search', extra: { search: '  FRIEREN \t Beyond ' } });
  assert.strictEqual(calls[1].q, 'frieren beyond');
});

test('airing meta max-age is capped by the record\'s remaining lifetime', async () => {
  const api = {
    async getAnime() { return { id: 'a', title: { romaji: 'a' }, status: 'RELEASING' }; },
    async listEpisodes() { return [{ episode_number: 1 }]; },
    async listCharacters() { return [{ name: { full: 'x' }, voice_actors: [] }]; },
    animeTtlLeft: () => 600
  };
  const res = await new MetaHandler(api, logger, config).handle({ id: 'miruro:a' });
  assert.strictEqual(res.cacheMaxAge, 600);
});

test('genre links escape "/" inside the config segment', () => {
  const link = new MetaHandler({}, logger, config)._genreLinker({ name: 'a / b' })('Action');
  const manifestUrl = decodeURIComponent(link.split('/discover/')[1].split('/anime/')[0]);
  const segment = manifestUrl.split('/').slice(-2)[0];
  assert.ok(!/%2F/i.test(segment), segment);
  assert.deepStrictEqual(JSON.parse(decodeURIComponent(segment)), { name: 'a / b' });
});

test('a library title removed upstream does not keep the calendar incomplete', async () => {
  const api = {
    async getAnime(id) {
      if (id === 'gone') throw new MiruroApiError(404, 'not found');
      return { id, title: { romaji: id }, status: 'RELEASING', episode_counts: { sub: 1 } };
    },
    async listEpisodes(id, opts) { assert.strictEqual(opts.status, 'RELEASING'); return [{ episode_number: 1 }]; },
    animeTtlLeft: () => 1200
  };
  const handler = new CatalogHandler(api, logger, config);
  const res = await handler.handle({ id: 'miruro_calendar', extra: { calendarVideosIds: 'miruro:gone,miruro:ok' } });
  assert.deepStrictEqual(res.metasDetailed.map(m => m.id), ['miruro:ok']);
  assert.strictEqual(res.cacheMaxAge, 1200);

  api.getAnime = async () => { throw new MiruroApiError(503, 'busy'); };
  const busy = await handler.handle({ id: 'miruro_calendar', extra: { calendarVideosIds: 'miruro:ok' } });
  assert.strictEqual(busy.cacheMaxAge, 30, 'transient errors still mark it incomplete');
});

test('telemetry distinguishes stale playback copies from stale stream lists returned', async () => {
  const Stats = require('../lib/services/playback_stats');
  const handler = streamHandler({
    briefFor: () => ({ id: 'show', title: { romaji: 'Show' } }),
    getPlayback: async () => ({ ...playable, __stale: true })
  }, { resolve: async () => ({ id: 'show', episode: 1 }) });
  handler.playback.stats = new Stats();
  const result = await handler.handle({ type: 'anime', id: 'miruro:show:1', config: { route: 'server' } });
  assert.ok(result.streams.length);
  assert.deepStrictEqual(handler.playback.stats.snapshot().window.stale, { playCopies: 1, streamLists: 1 });
});

test('external metadata uses the resolved Miruro record and isolates lookup outages', async () => {
  const api = {
    getAnime: async id => ({ id, title: { romaji: 'Indexed show' }, format: 'TV' }),
    listEpisodes: async () => [{ episode_number: 1 }], listCharacters: async () => []
  };
  const IdIndex = require('../lib/services/id_index');
  const IdResolver = require('../lib/services/id_resolver');
  const index = new IdIndex({ logger, getRedisClient: async () => null });
  index.ingest([{ id: 'show', format: 'TV', external_ids: { tvdb: ['44'] } }]); await index.flush();
  const resolver = new IdResolver({ api, index });
  const handler = new MetaHandler(api, logger, config, resolver);
  const result = await handler.handle({ type: 'series', id: 'tvdb:44' });
  assert.equal(result.meta.name, 'Indexed show');
  assert.equal(result.meta.id, 'tvdb:44');
  assert.equal(result.meta.type, 'series');
  resolver.resolve = async () => { throw Error('offline'); };
  assert.deepStrictEqual(await handler.handle({ type: 'series', id: 'tvdb:44' }), { meta: null });
});
test('unmapped telemetry is recorded only by failed stream mapping requests', async () => {
  const Stats = require('../lib/services/playback_stats');
  const stats = new Stats({ logger });
  const handler = streamHandler({}, { resolve: async () => null });
  handler.playback.stats = stats;
  assert.deepStrictEqual(await handler.handle({ type: 'series', id: 'tvdb:44:1:3' }), { streams: [] });
  assert.deepStrictEqual(stats.snapshot().window.unmapped, { tvdb: 1 });
});

test('non-anime IMDb requests do not count or emit unmapped notices', async () => {
  const IdResolver = require('../lib/services/id_resolver');
  const Stats = require('../lib/services/playback_stats');
  const logs = [];
  const stats = new Stats({logger:{info:line=>logs.push(line)}});
  const resolver = new IdResolver({api:{}, logger,cacheWrap:(k,t,fn)=>fn(),ttl:{hit:60,miss:1},
    fetchJson:async()=>({meta:{name:'Breaking Bad',genres:['Drama','Crime']}})});
  const handler=streamHandler({},resolver);handler.playback.stats=stats;
  for(let n=1;n<=3;n++) await handler.handle({type:'series',id:`tt0903747:1:${n}`});
  assert.deepStrictEqual(stats.snapshot().window.unmapped,{});
  assert.deepStrictEqual(logs,[]);
});

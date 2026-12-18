const test = require('node:test');
const assert = require('node:assert');
process.env.LOG_LEVEL = 'silent';
const config = require('../lib/config');
const { CatalogHandler, MetaHandler, StreamHandler } = require('../lib/handlers');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixtureStreamHandler(api, episode = 1) {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const playback = new PlaybackService({ api, proxy, logger });
  playback.prewarm = () => null;
  const resolver = { resolve: async () => ({ id: 'show', episode }) };
  return new StreamHandler({ api, logger, config, proxy, playback, resolver });
}

const playable = { tracks: [{ track: 'raw', providers: [{
  provider: 'icarus', servers: [{ server: 'fixture', streams: [{ url: 'https://source.example/master.m3u8' }] }]
}] }] };

function fakeApi() {
  const calls = [];
  return {
    calls,
    async listAnimeWindowInfo(filters, skip) {
      calls.push({ filters, skip });
      return { items: [{ id: `s${skip}`, title: { romaji: 'x' } }], fetchedAt: null };
    },
    async trendingSeasonInfo() {
      return { data: Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, title: { romaji: `t${i}` } })), fetchedAt: null };
    }
  };
}

test('catalog passes skip and genre through to the item window', async () => {
  const api = fakeApi();
  const handler = new CatalogHandler(api, logger, config);
  const res = await handler.handle({ id: 'miruro_airing', extra: { skip: '37', genre: 'Action' } });
  assert.deepStrictEqual(api.calls[0], { filters: { status: 'RELEASING', sort: '-popularity', genre_all: 'Action' }, skip: 37 });
  assert.deepStrictEqual(res.metas.map(m => m.id), ['miruro:s37']);
});

test('catalog ignores unknown genres and routes search only to the search catalog', async () => {
  const api = fakeApi();
  const handler = new CatalogHandler(api, logger, config);
  await handler.handle({ id: 'miruro_popular', extra: { genre: 'Hentai' } });
  assert.deepStrictEqual(api.calls[0].filters, { sort: '-popularity' });
  await handler.handle({ id: 'miruro_popular', extra: { search: ' naruto ' } });
  assert.deepStrictEqual(api.calls[1].filters, { q: 'naruto', sort: '-popularity', is_adult: false });
  const none = await handler.handle({ id: 'miruro_movies', extra: { search: 'naruto' } });
  assert.deepStrictEqual(none.metas, []);
  assert.strictEqual(api.calls.length, 2);
});

test('trending paginates locally', async () => {
  const handler = new CatalogHandler(fakeApi(), logger, config);
  const res = await handler.handle({ id: 'miruro_trending', extra: { skip: '30' } });
  assert.deepStrictEqual(res.metas.map(m => m.id), Array.from({ length: 10 }, (_, i) => `miruro:t${30 + i}`));
});

test('unknown catalog and upstream errors return empty lists', async () => {
  const handler = new CatalogHandler({ listAnimeWindow: async () => { throw new Error('boom'); } }, logger, config);
  assert.deepStrictEqual(await handler.handle({ id: 'nope', extra: {} }), { metas: [] });
  assert.deepStrictEqual(await handler.handle({ id: 'miruro_popular', extra: {} }), { metas: [] });
});

test('stream handler resolves ids and honours the audio config', async () => {
  const seen = [];
  const api = {
    async getPlayback(id, ep) {
      seen.push([id, ep]);
      return { tracks: [
        { track: 'sub', providers: [{ provider: 'icarus', servers: [{ server: 's', headers: {}, streams: [{ url: 'https://h/a.m3u8' }] }] }] },
        { track: 'dub', providers: [{ provider: 'icarus', servers: [{ server: 's', headers: {}, streams: [{ url: 'https://h/b.m3u8' }] }] }] }
      ] };
    },
    async getAnime() { return { episode_duration_minutes: 100 }; }
  };
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const PlaybackService = require('../lib/services/playback_service');
  const playback = new PlaybackService({ api, proxy, logger });
  const resolver = { resolve: async () => ({ id: 'movieId', episode: 1 }) };
  const handler = new StreamHandler({ api, logger, config, proxy, playback, resolver });
  const res = await handler.handle({ type: 'movie', id: 'tt5', config: { audio: 'dub' } });
  assert.deepStrictEqual(seen[0], ['movieId', 1]);
  assert.deepStrictEqual(res.streams.map(s => s.name), ['Miruro\nDub']);
  assert.ok(res.cacheMaxAge <= 600);
});

test('stream handler: every route returns /play URLs; direct adds proxyHeaders; one prewarm per option', async () => {
  const api = {
    async getPlayback() {
      return { tracks: [{ track: 'dub', providers: [{ provider: 'icarus', servers: [{ server: 's', headers: { Referer: 'https://r/' }, streams: [{ url: 'https://h/b.m3u8' }] }] }] }] };
    },
    async getAnime() { return { episode_duration_minutes: 24 }; }
  };
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://cf', streamBaseUrl: () => 'https://direct', ttlSeconds: 60 });
  const PlaybackService = require('../lib/services/playback_service');
  const playback = new PlaybackService({ api, proxy, logger });
  const warmed = [];
  playback.prewarm = (p) => { warmed.push(p); return null; };
  const resolver = { resolve: async () => ({ id: 'x', episode: 1 }) };
  const cfg = { ...config, streams: { ...config.streams, defaultRoute: 'server' } };
  const handler = new StreamHandler({ api, logger, config: cfg, proxy, playback, resolver });

  const server = await handler.handle({ type: 'anime', id: 'miruro:x:1', config: {} });
  assert.match(server.streams[0].url, /^https:\/\/direct\/play\//);
  assert.strictEqual(server.streams[0].title, '🇬🇧 English dub\n⌚ 24 min');
  const cf = await handler.handle({ type: 'anime', id: 'miruro:x:1', config: { route: 'cloudflare' } });
  assert.match(cf.streams[0].url, /^https:\/\/cf\/play\//);
  const direct = await handler.handle({ type: 'anime', id: 'miruro:x:1', config: { route: 'direct', quality: '720', subs: 'playlist' } });
  assert.match(direct.streams[0].url, /^https:\/\/direct\/play\//);
  assert.strictEqual(direct.streams[0].behaviorHints.proxyHeaders.request.Referer, 'https://r/');
  const payload = proxy.verifyPayload(direct.streams[0].url.split('/play/')[1].split('/')[0]);
  assert.deepStrictEqual(PlaybackService.groupOf(payload), { Referer: 'https://r/' });
  assert.deepStrictEqual([payload.q, payload.s, payload.du], ['720', 'playlist', 1440]);
  assert.strictEqual(warmed.length, 3, 'one prewarm per option per list');
});

test('library catalogs return full metas for airing titles only', async () => {
  const api = {
    async getAnime(id) { return { id, title: { romaji: id }, status: id === 'done' ? 'FINISHED' : 'RELEASING', episode_counts: { sub: 2 }, next_airing: { episode_number: 3, air_at: '2026-12-12T14:00:00.000Z' } }; },
    async listEpisodes() { return [{ episode_number: 1, aired_on: '2026-11-28' }, { episode_number: 2, aired_on: '2026-12-05' }]; }
  };
  const handler = new CatalogHandler(api, logger, config);
  const res = await handler.handle({ id: 'miruro_last_videos', extra: { lastVideosIds: 'miruro:airing,miruro:done,kitsu:1,tt9' } });
  assert.deepStrictEqual(res.metasDetailed.map(m => m.id), ['miruro:airing']);
  const videos = res.metasDetailed[0].videos;
  assert.deepStrictEqual(videos.map(v => [v.episode, v.released.slice(0, 10), v.available]), [[1, '2026-11-28', undefined], [2, '2026-12-05', undefined], [3, '2026-12-12', false]]);
  const cal = await handler.handle({ id: 'miruro_calendar', extra: { calendarVideosIds: 'miruro:airing' } });
  assert.strictEqual(cal.metasDetailed.length, 1);
});

test('subtitle resource shares the soft-sub tracks and skips native Miruro ids', async () => {
  const { SubtitlesHandler } = require('../lib/handlers');
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const calls = [];
  const api = {
    async getPlayback(id, episode) {
      calls.push([id, episode]);
      return { tracks: [{ track: 'ssub', providers: [{
        provider: 'icarus', subtitles: [
          { file: 'https://s/signs.ass', language: 'en', label: 'English (Signs & Songs)' },
          { file: 'https://s/dialogue.ass', language: 'eng', label: 'English (Full Subtitles)' },
          { file: 'https://s/other.ass', language: 'en', label: 'English (2)' },
          { file: 'https://s/chinese.vtt', language: 'ch', label: 'Chinese' }
        ],
        servers: [{ headers: { Referer: 'https://u/' }, streams: [{ url: 'https://h/1.m3u8' }] }]
      }] }] };
    }
  };
  const resolver = { resolve: async (type, id) => id === 'tt123:1:2' && { id: 'x', episode: 2 } };
  const handler = new SubtitlesHandler({ api, logger, config, proxy, resolver });
  assert.deepStrictEqual(await handler.handle({ type: 'anime', id: 'miruro:x:2' }), { subtitles: [] });
  assert.deepStrictEqual(await handler.handle({ type: 'series', id: 'tt456:1:1' }), { subtitles: [] });
  assert.deepStrictEqual(calls, []);
  const result = await handler.handle({ type: 'series', id: 'tt123:1:2', config: { sublangs: 'all' } });
  assert.deepStrictEqual(calls, [['x', 2]]);
  assert.deepStrictEqual(result.subtitles.map(s => s.lang), ['eng', 'chi']);
  const signed = proxy.verify(new URL(result.subtitles[0].url).pathname.split('/')[2]);
  assert.deepStrictEqual([signed.url, signed.kind, signed.vtt, signed.headers.Origin],
    ['https://s/dialogue.ass', 's', true, 'https://u']);
});

test('ready playback survives optional title metadata timing out', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const handler = fixtureStreamHandler({
    getAnime: () => new Promise(() => {}),
    getPlayback: async () => playable
  });
  const result = handler.handle({ type: 'anime', id: 'miruro:show:1', config: { route: 'server' } });
  await settle();
  t.mock.timers.tick(3000);
  await settle();
  t.mock.timers.tick(9000);
  assert.strictEqual((await result).streams.length, 1);
});

test('ready title details survive optional cast loading past the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const handler = new MetaHandler({
    getAnime: () => new Promise(resolve => setTimeout(() => resolve({ id: 'show', title: { english: 'Show' } }), 14000)),
    listEpisodes: async () => [],
    listCharacters: () => new Promise(() => {})
  }, logger, config);
  const result = handler.handle({ id: 'miruro:show' });
  t.mock.timers.tick(14000);
  await settle();
  t.mock.timers.tick(999);
  await settle();
  t.mock.timers.tick(1);
  assert.strictEqual((await result).meta?.name, 'Show');
});

test('a stale episode count triggers a playback check once the episode has aired', async () => {
  let playbackRequests = 0;
  const handler = fixtureStreamHandler({
    getAnime: async () => ({
      status: 'RELEASING', episode_counts: { raw: 1 },
      next_airing: { episode_number: 2, air_at: new Date(Date.now() - 1000).toISOString() }
    }),
    async getPlayback() { playbackRequests++; return playable; }
  }, 2);
  const result = await handler.handle({ type: 'anime', id: 'miruro:show:2' });
  assert.strictEqual(result.streams.length, 1);
  assert.strictEqual(playbackRequests, 1);
});

test('a slow library title does not discard completed detailed metas at the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const handler = new CatalogHandler({
    async getAnime(id) {
      if (id === 'stalled') return new Promise(() => {});
      return { id, title: { english: id }, status: 'RELEASING', episode_counts: { sub: 1 } };
    },
    async listEpisodes() { return [{ episode_number: 1, aired_on: '2026-12-01' }]; }
  }, logger, config);
  const result = handler.handle({ id: 'miruro_calendar', extra: { calendarVideosIds: 'miruro:stalled,miruro:ready' } });
  await settle();
  t.mock.timers.tick(15000);
  const response = await result;
  assert.deepStrictEqual(response.metasDetailed?.map(meta => meta.id), ['miruro:ready']);
  assert.strictEqual(response.cacheMaxAge, 30);
});

test('Direct multi-audio is listed when a backup header group has both languages', async () => {
  const source = (provider, host) => ({
    provider, servers: [{ server: 'fixture', headers: { Referer: `https://${host}/` },
      streams: [{ url: `https://${host}/master.m3u8` }] }]
  });
  const api = {
    async getAnime() { return {}; },
    async getPlayback() { return { tracks: [
      { track: 'dub', providers: [source('icarus', 'single.example'), source('anikoto', 'both.example')] },
      { track: 'raw', providers: [source('icarus', 'single.example')] }
    ] }; }
  };
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const media = '#EXTM3U\n#EXTINF:6,\nsegment.ts\n';
  proxy.fetchPlaylist = async url => ({
    finalUrl: url,
    text: url === 'https://both.example/master.m3u8' ? '#EXTM3U\n' +
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",URI="ja.m3u8"\n' +
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",URI="en.m3u8"\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nvariant.m3u8\n' : media
  });
  proxy.fetchUpstream = async () => ({ res: new Response('fixture') });
  const playback = new PlaybackService({ api, proxy, logger });
  const resolver = { resolve: async () => ({ id: 'show', episode: 1 }) };
  const handler = new StreamHandler({ api, logger, config, proxy, playback, resolver });
  const result = await handler.handle({ id: 'miruro:show:1', type: 'anime', config: { route: 'direct', order: 'multi' } });
  assert.deepStrictEqual(result.streams.map(entry => entry.behaviorHints.proxyHeaders.request.Referer), ['https://both.example/']);
});

test('no-source evidence requires known release, fresh playback and no upstream sources', async () => {
  const seen = [];
  let anime = { title: { english: 'Example' }, episode_counts: { sub: 1 } };
  let reply = { tracks: [], __fetchedAt: 10 };
  const handler = fixtureStreamHandler({ getAnime: async () => anime, getPlayback: async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  } });
  handler.playback.stats = { sourceResult: (...args) => seen.push(args), stalePlay() {} };
  const run = () => handler.handle({ id: 'tt1:1:1', type: 'series', config: { audio: 'dub' } });
  await run();
  reply = { ...playable, __fetchedAt: 11 };
  await run();
  reply = { tracks: [], __stale: true, __fetchedAt: 12 };
  await run();
  reply = Error('gateway timeout');
  await run();
  reply = Object.assign(Error('no sources'), { noSourcesAt: 13 });
  await run();
  anime.next_airing = { episode_number: 1, air_at: '2099-01-01' };
  await run();
  anime = {};
  await run();
  assert.deepEqual(seen, [['show', 1, 'Example', 10, true], ['show', 1, 'Example', 11, false],
    ['show', 1, 'Example', 13, true]]);
});

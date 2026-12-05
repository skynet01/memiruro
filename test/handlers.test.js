const test = require('node:test');
const assert = require('node:assert');
process.env.LOG_LEVEL = 'silent';
const config = require('../lib/config');
const { CatalogHandler, StreamHandler } = require('../lib/handlers');
const HlsProxy = require('../lib/services/hls_proxy');

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function fakeApi() {
  const calls = [];
  return {
    calls,
    async listAnimeWindow(filters, skip) {
      calls.push({ filters, skip });
      return [{ id: `s${skip}`, title: { romaji: 'x' } }];
    },
    async trendingSeason() {
      return Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, title: { romaji: `t${i}` } }));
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
  const result = await handler.handle({ type: 'series', id: 'tt123:1:2' });
  assert.deepStrictEqual(calls, [['x', 2]]);
  assert.deepStrictEqual(result.subtitles.map(s => s.lang), ['eng', 'chi']);
  const signed = proxy.verify(new URL(result.subtitles[0].url).pathname.split('/')[2]);
  assert.deepStrictEqual([signed.url, signed.kind, signed.vtt, signed.headers.Origin],
    ['https://s/dialogue.ass', 's', true, 'https://u']);
});

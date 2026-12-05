const test = require('node:test');
const assert = require('node:assert');
const { toFullMeta, toCatalogMeta, cleanDescription } = require('../lib/transformers/meta_transformer');
const { toStremioStreams, langCode } = require('../lib/transformers/stream_transformer');
const { parseId, currentSeason } = require('../lib/constants');

const anime = {
  id: 'abc_DEF-1', title: { english: null, romaji: 'Romaji Title' }, format: 'TV', status: 'FINISHED',
  season_year: 2023, ended_on: '2024-03-22', average_score: 91, cover_url: 'https://img/c.jpg',
  banner_url: 'https://img/b.jpg', episode_counts: { sub: 3, dub: 2, raw: 3 }, episode_duration_minutes: 24,
  description: 'Line one<br><br><i>Italic</i> &amp; more', genres: ['Drama']
};

test('parseId accepts series and episode ids only', () => {
  assert.deepStrictEqual(parseId('miruro:abc_DEF-1'), { id: 'abc_DEF-1', episode: null });
  assert.deepStrictEqual(parseId('miruro:abc_DEF-1:12'), { id: 'abc_DEF-1', episode: 12 });
  assert.strictEqual(parseId('miruro:abc:0'), null);
  assert.strictEqual(parseId('miruro:a/b'), null);
  assert.strictEqual(parseId('tt123'), null);
});

test('currentSeason follows AniList quarters', () => {
  assert.deepStrictEqual(currentSeason(new Date('2026-12-05T00:00:00Z')), { season: 'FALL', year: 2026 });
  assert.deepStrictEqual(currentSeason(new Date('2027-01-10T00:00:00Z')), { season: 'WINTER', year: 2027 });
});

test('catalog meta uses romaji fallback, rating and cleaned description', () => {
  const m = toCatalogMeta(anime);
  assert.strictEqual(m.id, 'miruro:abc_DEF-1');
  assert.strictEqual(m.type, 'anime');
  assert.strictEqual(m.name, 'Romaji Title');
  assert.strictEqual(m.imdbRating, '9.1');
  assert.strictEqual(m.releaseInfo, '2023-2024');
  assert.strictEqual(cleanDescription(anime.description), 'Line one\n\nItalic & more');
});

test('full meta drops specials and fills episodes up to the available count', () => {
  const episodes = [
    { episode_number: 1, title: 'Start', aired_on: '2023-09-29', thumbnail_url: 'https://img/1.jpg' },
    { episode_number: 20001, kind: 'special', title: 'Special' }
  ];
  const meta = toFullMeta(anime, episodes);
  assert.deepStrictEqual(meta.videos.map(v => v.id), ['miruro:abc_DEF-1:1', 'miruro:abc_DEF-1:2', 'miruro:abc_DEF-1:3']);
  assert.strictEqual(meta.videos[0].title, '1. Start');
  assert.strictEqual(meta.videos[0].released, '2023-09-29T00:00:00.000Z');
  assert.strictEqual(meta.videos[1].title, 'Episode 2');
  assert.strictEqual(meta.behaviorHints, undefined);
});

test('single-episode titles get defaultVideoId', () => {
  const movie = { ...anime, format: 'MOVIE', episode_counts: { sub: 1 } };
  assert.strictEqual(toFullMeta(movie, []).behaviorHints.defaultVideoId, 'miruro:abc_DEF-1:1');
});

test('stream list: one entry per option, /play URLs, proxied subtitles', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const PlaybackService = require('../lib/services/playback_service');
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger: console });
  const playback = { tracks: [
    { track: 'sub', providers: [{ provider: 'icarus', servers: [{ server: 'a', headers: {}, streams: [{ url: 'https://h/1.m3u8' }] }] }] },
    { track: 'ssub', providers: [{ provider: 'icarus', subtitles: [{ language: 'en', file: 'https://s/en.vtt', label: 'English' }], servers: [{ server: 'b', headers: { Referer: 'https://u/' }, streams: [{ url: 'https://h/2.m3u8' }] }] }] },
    { track: 'dub', providers: [{ provider: 'anikoto', servers: [{ server: 'c', headers: {}, streams: [{ url: 'https://h/3.m3u8' }] }] }] }
  ] };
  const streams = toStremioStreams(playback, { id: 'abc', episode: 2, durationMinutes: 24, service, proxy });
  assert.deepStrictEqual(streams.map(s => s.name), ['Miruro\nOriginal', 'Miruro\nOriginal + Subs', 'Miruro\nDub']);
  const play = proxy.verifyPayload(streams[1].url.split('/play/')[1].split('/')[0]);
  assert.deepStrictEqual([play.a, play.e, play.t, play.p], ['abc', 2, 'softsub', 'icarus']);
  assert.match(streams[0].title, /burned in\n⌚ 24 min\nFastest of 2 sources/);
  const sub = proxy.verify(streams[1].subtitles[0].url.split('/hls/')[1].split('/')[0]);
  assert.deepStrictEqual([sub.kind, sub.headers.Origin], ['s', 'https://u']);
  assert.strictEqual(streams[1].subtitles[0].lang, 'eng');
  assert.deepStrictEqual(toStremioStreams(playback, { id: 'abc', episode: 2, audio: 'dub', service, proxy }).map(s => s.name), ['Miruro\nDub']);
  assert.ok(!toStremioStreams(playback, { id: 'abc', episode: 2, audio: 'sub', service, proxy }).some(s => /Dub/.test(s.name)));
});

test('label helpers', () => {
  assert.strictEqual(langCode('zh-hant'), 'chi');
  assert.strictEqual(langCode(null), 'und');
});

test('parseUserConfig: defaults, unknown shelves and routes', () => {
  const { parseUserConfig } = require('../lib/constants');
  const d = parseUserConfig({});
  assert.deepStrictEqual(d.shelves, ['trending', 'popular', 'top', 'newest', 'airing', 'movies']);
  assert.strictEqual(d.route, null);
  assert.deepStrictEqual(parseUserConfig({ shelves: 'updated,bogus', route: 'direct', audio: 'dub' }), { audio: 'dub', route: 'direct', shelves: ['updated'] });
  assert.deepStrictEqual(parseUserConfig({ shelves: 'bogus' }).shelves, d.shelves);
  assert.strictEqual(parseUserConfig({ route: 'evil' }).route, null);
});

test('direct streams: upstream URLs with proxyHeaders, backups, matching subtitles', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const { toDirectStreams } = require('../lib/transformers/stream_transformer');
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://cf', streamBaseUrl: () => 'https://direct', ttlSeconds: 60 });
  const playback = { tracks: [
    { track: 'ssub', providers: [{ provider: 'icarus', subtitles: [{ language: 'en', file: 'https://s/en.vtt' }], servers: [{ server: 'a', headers: { Referer: 'https://u/' }, streams: [{ url: 'https://h/1.m3u8' }] }] }] },
    { track: 'dub', providers: [{ provider: 'anikoto', servers: [{ server: 'b', headers: { Referer: 'https://m/' }, streams: [{ url: 'https://h/2.m3u8' }] }] }] }
  ] };
  const ranked = {
    softsub: [{ provider: 'icarus', url: 'https://h/1.m3u8', headers: { Referer: 'https://u/' } }],
    dub: [
      { provider: 'anikoto', url: 'https://h/2.m3u8', headers: { Referer: 'https://m/' } },
      { provider: 'aniwaves', url: 'https://h/3.m3u8', headers: {} }
    ]
  };
  const streams = toDirectStreams(playback, ranked, { proxy, durationMinutes: 24, subtitleBase: proxy.baseForRoute('server') });
  assert.deepStrictEqual(streams.map(s => s.name), ['Miruro\nOriginal + Subs', 'Miruro\nDub', 'Miruro\nDub 2']);
  assert.strictEqual(streams[1].url, 'https://h/2.m3u8');
  assert.deepStrictEqual(streams[1].behaviorHints.proxyHeaders, { request: { Referer: 'https://m/' } });
  assert.strictEqual(streams[1].behaviorHints.notWebReady, true);
  assert.match(streams[2].title, /^Backup 1/);
  assert.match(streams[0].subtitles[0].url, /^https:\/\/direct\/hls\//);
});

test('route bases: server uses the DNS-only host, cloudflare the public URL', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const withStream = new HlsProxy({ secret: 'x', baseUrl: () => 'https://ai.example.com/miruro/tok', streamBaseUrl: () => 'https://miruro-direct.example.com', ttlSeconds: 60 });
  assert.strictEqual(withStream.baseForRoute('server'), 'https://miruro-direct.example.com');
  assert.strictEqual(withStream.baseForRoute('cloudflare'), 'https://ai.example.com/miruro/tok');
  assert.strictEqual(withStream.baseForHost('miruro-direct.example.com'), 'https://miruro-direct.example.com');
  assert.strictEqual(withStream.baseForHost('ai.example.com'), 'https://ai.example.com/miruro/tok');
  const noStream = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  assert.strictEqual(noStream.baseForRoute('server'), 'https://pub');
});

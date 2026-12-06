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

test('catalog meta uses romaji fallback and cleaned description', () => {
  const m = toCatalogMeta(anime);
  assert.strictEqual(m.id, 'miruro:abc_DEF-1');
  assert.strictEqual(m.type, 'anime');
  assert.strictEqual(m.name, 'Romaji Title');
  assert.strictEqual(m.imdbRating, undefined);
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

test('stream list: Original and Dub with subtitles; default templates; tags when known', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const PlaybackService = require('../lib/services/playback_service');
  const { buildStreams } = require('../lib/transformers/stream_transformer');
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger: console });
  const playback = { tracks: [
    { track: 'sub', providers: [{ provider: 'icarus', servers: [{ server: 'a', headers: {}, streams: [{ url: 'https://h/1.m3u8' }] }] }] },
    { track: 'ssub', providers: [{ provider: 'icarus', subtitles: [{ language: 'en', file: 'https://s/en.vtt', label: 'English' }], servers: [{ server: 'b', headers: { Referer: 'https://u/' }, streams: [{ url: 'https://h/2.m3u8' }] }] }] },
    { track: 'dub', providers: [{ provider: 'anikoto', subtitles: [{ language: 'en', file: 'https://s/dub.vtt' }], servers: [{ server: 'c', headers: { Referer: 'https://m/' }, streams: [{ url: 'https://h/3.m3u8' }] }] }] }
  ] };
  const infoFor = p => (p.t === 'original' ? { tags: { resolution: '1080p', tags: ['1080p', 'HEVC'] }, provider: 'icarus' } : null);
  const streams = buildStreams(playback, { id: 'abc', episode: 2, durationMinutes: 24, service, proxy, infoFor, subsMode: 'stremio' });
  assert.deepStrictEqual(streams.map(s => s.name), ['Miruro\nOriginal 1080p', 'Miruro\nDub']);
  assert.strictEqual(streams[0].title, '🇯🇵 Japanese audio\n🎞️ 1080p HEVC\n💬 English\n⌚ 24 min');
  const play = proxy.verifyPayload(streams[0].url.split('/play/')[1].split('/')[0]);
  assert.deepStrictEqual([play.a, play.e, play.t, play.p], ['abc', 2, 'original', 'icarus']);
  const sub = proxy.verify(streams[0].subtitles[0].url.split('/hls/')[1].split('/')[0]);
  assert.deepStrictEqual([sub.kind, sub.headers.Origin], ['s', 'https://u']);
  assert.strictEqual(proxy.verify(streams[1].subtitles[0].url.split('/hls/')[1].split('/')[0]).url, 'https://s/dub.vtt');
  assert.deepStrictEqual(buildStreams(playback, { id: 'abc', episode: 2, audio: 'dub', service, proxy }).map(s => s.name), ['Miruro\nDub']);
  const custom = buildStreams(playback, { id: 'abc', episode: 2, service, proxy, infoFor, subsMode: 'playlist',
    nameTemplate: '{addon} {resolution}', descTemplate: '{option} | {provider} | {subtitles}' });
  assert.strictEqual(custom[0].name, 'Miruro 1080p');
  assert.strictEqual(custom[0].title, 'Original | icarus | 1 subtitles');
  assert.strictEqual(custom[0].subtitles, undefined, 'playlist-only subtitles are not sent to Stremio');
  const skip = buildStreams(playback, {
    id: 'abc', episode: 2, service, proxy, skip: 'intro', subsMode: 'stremio',
    descTemplate: '{skip}', infoFor: () => ({ skip: { intro: [0, 90], outro: [1460, 1550] } })
  });
  assert.strictEqual(skip[0].subtitles, undefined, 'skipped playback uses in-stream subtitle timestamps');
  assert.strictEqual(skip[0].title, 'Intro 0:00-1:30, Outro 24:20-25:50');
  const skipToken = proxy.verifyPayload(skip[0].url.split('/play/')[1].split('/')[0]);
  assert.deepStrictEqual([skipToken.sk, skipToken.s], ['intro', 'playlist']);
  const burnedOnly = { tracks: [playback.tracks[0]] };
  assert.match(buildStreams(burnedOnly, { id: 'abc', episode: 2, service, proxy })[0].title, /^🇯🇵 Japanese audio, English subtitles burned in/);
  const ordered = buildStreams(playback, { id: 'abc', episode: 2, service, proxy, order: ['dub', 'original', 'multi'], country: 'KR' });
  assert.deepStrictEqual(ordered.map(s => s.name), ['Miruro\nDub', 'Miruro\nOriginal', 'Miruro\nMulti-audio']);
  assert.match(ordered[1].title, /^🇰🇷 Korean audio/);
  assert.match(ordered[2].title, /^🇰🇷🇬🇧 Korean \+ English audio/);
  assert.ok(ordered[2].candidate, 'multi entry is a candidate until proven');
});

test('label helpers', () => {
  assert.strictEqual(langCode('zh-hant'), 'chi');
  assert.strictEqual(langCode(null), 'und');
});

test('parseUserConfig: defaults, unknown values, templates', () => {
  const { parseUserConfig } = require('../lib/constants');
  const { DEFAULT_NAME, DEFAULT_DESCRIPTION } = require('../lib/transformers/stream_format');
  const d = parseUserConfig({});
  assert.deepStrictEqual(d, { audio: 'all', route: null, shelves: ['trending', 'popular', 'top', 'newest', 'airing', 'movies'], quality: 'auto', order: ['original', 'dub'], subs: 'playlist', sublangs: ['en', 'es'], skip: 'off', name: DEFAULT_NAME, desc: DEFAULT_DESCRIPTION });
  assert.deepStrictEqual(parseUserConfig({ order: 'multi,dub,bogus,dub' }).order, ['multi', 'dub']);
  const c = parseUserConfig({ shelves: 'updated,bogus', route: 'direct', audio: 'dub', quality: '720', subs: 'stremio', name: '{addon}\\n{resolution}', desc: 'x'.repeat(400) });
  assert.deepStrictEqual([c.shelves, c.route, c.audio, c.quality, c.subs], [['updated'], 'direct', 'dub', '720', 'stremio']);
  assert.strictEqual(c.name, '{addon}\n{resolution}');
  assert.strictEqual(c.desc.length, 300);
  assert.strictEqual(parseUserConfig({ route: 'evil', quality: '4k', subs: 'x', name: '   ' }).name, DEFAULT_NAME);
});

test('template rendering drops empty tags and lines', () => {
  const { render } = require('../lib/transformers/stream_format');
  assert.strictEqual(render('{addon}\n{option} {resolution}', { addon: 'Miruro', option: 'Dub', resolution: '' }), 'Miruro\nDub');
  assert.strictEqual(render('{backup}\n{audio}{burned}\n{tags}\n⌚ {duration}', { audio: 'English dub', burned: '', tags: '', duration: '' }), 'English dub');
  assert.strictEqual(render('{unknown} {option}', { option: 'Dub' }), '{unknown} Dub');
});

test('direct streams: one entry per https header group, /play URLs with proxyHeaders', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const PlaybackService = require('../lib/services/playback_service');
  const { buildStreams } = require('../lib/transformers/stream_transformer');
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://cf', streamBaseUrl: () => 'https://direct', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger: console });
  const playback = { tracks: [
    { track: 'ssub', providers: [{ provider: 'icarus', subtitles: [{ language: 'en', file: 'https://s/en.vtt' }], servers: [
      { server: 'a', headers: { Referer: 'https://u/' }, streams: [{ url: 'https://h/1.m3u8' }] },
      { server: 'b', headers: { Referer: 'https://u/' }, streams: [{ url: 'https://h/1b.m3u8' }, { url: 'http://insecure/alternate.m3u8' }] }] }] },
    { track: 'dub', providers: [
      { provider: 'anikoto', servers: [{ server: 'c', headers: { Referer: 'https://m/' }, streams: [{ url: 'https://h/2.m3u8' }] }] },
      { provider: 'aniwaves', servers: [{ server: 'd', headers: {}, streams: [{ url: 'https://h/3.m3u8' }] }] },
      { provider: 'plain', servers: [{ server: 'e', headers: { Referer: 'https://p/' }, streams: [{ url: 'http://insecure/4.m3u8' }] }] }] }
  ] };
  const streams = buildStreams(playback, { id: 'z', episode: 1, route: 'direct', durationMinutes: 24, service, proxy, base: proxy.baseForRoute('server') });
  assert.deepStrictEqual(streams.map(s => s.name), ['Miruro\nOriginal', 'Miruro\nDub', 'Miruro\nDub']);
  assert.match(streams[2].title, /^Backup 1/);
  assert.match(streams[1].url, /^https:\/\/direct\/play\//);
  assert.strictEqual(streams[1].behaviorHints.proxyHeaders.request.Referer, 'https://m/');
  assert.strictEqual(streams[1].behaviorHints.proxyHeaders.request['User-Agent'], undefined, 'player UA must reach /play');
  assert.strictEqual(streams[1].behaviorHints.notWebReady, true);
  assert.ok(streams.every(s => !s.subtitles), 'default subtitles use the playlist only');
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

test('baseForHost matches the stream host with or without the forwarded port', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const p = new HlsProxy({ secret: 'x', baseUrl: () => 'https://ai.example.com/miruro/tok', streamBaseUrl: () => 'https://direct.example.com:49265', ttlSeconds: 60 });
  assert.strictEqual(p.baseForHost('direct.example.com'), 'https://direct.example.com:49265');
  assert.strictEqual(p.baseForHost('direct.example.com:49265'), 'https://direct.example.com:49265');
  assert.strictEqual(p.baseForHost('direct.example.com:8080'), 'https://ai.example.com/miruro/tok');
  assert.strictEqual(p.baseForHost('ai.example.com'), 'https://ai.example.com/miruro/tok');
});

test('meta: trimmed trailer ids, sized TMDB images, upcoming episode', () => {
  const m = toFullMeta({ ...anime, trailer_youtube_id: 'LHtdKWJdif4\t', background_url: 'https://image.tmdb.org/t/p/original/bg.jpg',
    status: 'RELEASING', next_airing: { episode_number: 4, air_at: '2026-12-12T14:00:00.000Z' } },
  [{ episode_number: 1, thumbnail_url: 'https://image.tmdb.org/t/p/original/s1.jpg' }]);
  assert.deepStrictEqual(m.trailers, [{ source: 'LHtdKWJdif4', type: 'Trailer' }]);
  assert.deepStrictEqual(m.trailerStreams, [{ title: 'Trailer', ytId: 'LHtdKWJdif4' }]);
  assert.strictEqual(m.background, 'https://image.tmdb.org/t/p/w1280/bg.jpg');
  assert.strictEqual(m.landscapePoster, m.background);
  assert.strictEqual(m.videos[0].thumbnail, 'https://image.tmdb.org/t/p/w500/s1.jpg');
  const last = m.videos[m.videos.length - 1];
  assert.deepStrictEqual([last.episode, last.released, last.available], [4, '2026-12-12T14:00:00.000Z', false]);
});

test('episodes listed beyond the available count are marked upcoming', () => {
  const m = toFullMeta({ ...anime, episode_counts: { sub: 2 } }, [1, 2, 3, 4].map(n => ({ episode_number: n, aired_on: '2027-01-0' + n })));
  assert.deepStrictEqual(m.videos.map(v => v.available), [undefined, undefined, false, false]);
});

test('full meta credits Japanese voice actors in main-role order and labels rating sources', () => {
  const series = { ...anime, mal_score: 9.24, external_ids: { anilist: ['12'], mal: ['34'] } };
  const characters = [
    { name: { full: 'Supporting' }, role: 'SUPPORTING', voice_actors: [{ name: 'Actor B', language: 'Japanese' }] },
    { name: { full: 'Lead' }, role: 'MAIN', voice_actors: [
      { name: 'Dub Actor', language: 'English' },
      { name: 'Actor A', language: 'Japanese', image_url: 'https://img/a.jpg' }
    ] }
  ];
  const meta = toFullMeta(series, [], { characters });
  assert.strictEqual(meta.imdbRating, undefined);
  assert.deepStrictEqual(meta.links.filter(link => link.category === 'Ratings'), [
    { name: 'AniList 9.1', category: 'Ratings', url: 'https://anilist.co/anime/12' },
    { name: 'MAL 9.24', category: 'Ratings', url: 'https://myanimelist.net/anime/34' }
  ]);
  assert.deepStrictEqual(meta.cast, ['Actor A', 'Actor B']);
  assert.deepStrictEqual(meta.app_extras.cast, [
    { name: 'Actor A', character: 'Lead', photo: 'https://img/a.jpg' },
    { name: 'Actor B', character: 'Supporting', photo: null }
  ]);
});

test('IMDb video mappings require one verified season with sequential episode rows and no split', () => {
  const series = { ...anime, external_ids: { imdb: ['tt123'] } };
  const eps = [
    { episode_number: 1, absolute_number: 1, aired_season_number: 1 },
    { episode_number: 2, absolute_number: 2, aired_season_number: 1 }
  ];
  const map = video => [video.imdb_id, video.imdbSeason, video.imdbEpisode];
  const full = toFullMeta(series, eps);
  assert.deepStrictEqual(full.videos.map(map), [
    ['tt123', 1, 1], ['tt123', 1, 2], [undefined, undefined, undefined]
  ]);
  const season2 = eps.map(ep => ({ ...ep, absolute_number: ep.absolute_number + 12, aired_season_number: 2 }));
  for (const meta of [
    toFullMeta({ ...series, title: { english: 'Series Part 2' } }, eps),
    toFullMeta(series, [eps[0], season2[1]]),
    toFullMeta(series, [eps[1]]),
    // A later season's start isn't known from one entry (could be its second cour).
    toFullMeta(series, season2)
  ]) {
    assert.ok(meta.videos.every(v => v.imdb_id === undefined));
  }
});

test('a listed upcoming episode uses the scheduled air time, not midnight UTC', () => {
  const airing = { id: 'a', title: { romaji: 'A' }, status: 'RELEASING', episode_counts: { sub: 3 },
    next_airing: { episode_number: 4, air_at: '2026-12-12T14:00:00Z' } };
  const eps = [1, 2, 3, 4].map(n => ({ episode_number: n, aired_on: `2026-12-${String(n * 3).padStart(2, '0')}` }));
  const meta = toFullMeta(airing, eps);
  assert.deepStrictEqual(meta.videos.map(v => v.released), [
    '2026-12-03T00:00:00.000Z', '2026-12-06T00:00:00.000Z', '2026-12-09T00:00:00.000Z', '2026-12-12T14:00:00.000Z'
  ]);
  assert.strictEqual(meta.videos[3].available, false);
});

test('an unparsable next_airing date skips the upcoming row instead of failing the meta', () => {
  const airing = { id: 'a', title: { romaji: 'A' }, status: 'RELEASING', episode_counts: { sub: 2 } };
  for (const air_at of ['TBA', '', null]) {
    const meta = toFullMeta({ ...airing, next_airing: { episode_number: 3, air_at } }, []);
    assert.strictEqual(meta.videos.length, 2);
  }
});

test('catalog art: sized TMDB logo, background and poster fallbacks', () => {
  const meta = toCatalogMeta({ id: 'a', title: { romaji: 'A' }, cover_url: 'https://c/cover.jpg',
    logo_url: 'https://image.tmdb.org/t/p/original/logo.png' });
  assert.strictEqual(meta.logo, 'https://image.tmdb.org/t/p/w500/logo.png');
  assert.strictEqual(meta.background, 'https://c/cover.jpg');
  assert.strictEqual(toFullMeta({ id: 'a', title: { romaji: 'A' }, cover_url: 'https://c/cover.jpg' }).landscapePoster, undefined);
  const bare = toCatalogMeta({ id: 'b', title: { romaji: 'B' } });
  assert.match(bare.poster, /\/images\/logo\.png$/);
  assert.strictEqual(bare.background, undefined);
});

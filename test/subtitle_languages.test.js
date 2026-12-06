const test = require('node:test');
const assert = require('node:assert/strict');
const { parseUserConfig } = require('../lib/constants');
const { buildStreams } = require('../lib/transformers/stream_transformer');
const { StreamHandler, SubtitlesHandler } = require('../lib/handlers');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const tracks = [
  { language: 'fr', file: 'https://cdn.example/fr.vtt' },
  { language: 'eng', file: 'https://cdn.example/signs.vtt', label: 'Signs' },
  { language: 'en', file: 'https://cdn.example/en.vtt', label: 'Full subtitles' },
  { language: 'spa', file: 'https://cdn.example/es.vtt' },
  { language: 'po', file: 'https://cdn.example/pl.vtt' }
];
function fixture(subtitles = tracks) {
  const playback = { tracks: [{ track: 'ssub', providers: [{ provider: 'icarus', subtitles,
    servers: [{ server: 's', headers: {}, streams: [{ url: 'https://cdn.example/master.m3u8' }] }] }] }] };
  const proxy = new HlsProxy({ secret: 'test', baseUrl: () => 'https://addon.example', ttlSeconds: 600, logger });
  const api = { getPlayback: async () => playback, getAnime: async () => ({}) };
  const service = new PlaybackService({ api, proxy, logger });
  const set = PlaybackService.subtitlesForOption(playback, 'original');
  service._select = async () => ({ text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvideo.m3u8\n',
    finalUrl: 'https://cdn.example/master.m3u8', source: { headers: {} }, subs: set });
  return { playback, proxy, service, api };
}
const languages = text => [...text.matchAll(/TYPE=SUBTITLES[^\n]*LANGUAGE="([^"]+)"/g)].map(m => m[1]);

test('subtitle languages parse defaults, lists, all, invalid codes and a ten-language cap', () => {
  for (const sublangs of [undefined, '', [], {}, 42, 'xx,zzz', ['all']]) {
    assert.deepEqual(parseUserConfig({ sublangs }).sublangs, ['en', 'es']);
  }
  assert.deepEqual(parseUserConfig({ sublangs: [' ES ', 'xx', 'en', 'es', null, 'pl'] }).sublangs, ['es', 'en', 'pl']);
  assert.deepEqual(parseUserConfig({ sublangs: 'pl, en, es,pl' }).sublangs, ['pl', 'en', 'es']);
  assert.equal(parseUserConfig({ sublangs: ' ALL ' }).sublangs, 'all');
  assert.deepEqual(parseUserConfig({ sublangs: 'en,es,pt,fr,de,it,ru,ar,ja,zh,ko,id' }).sublangs,
    ['en', 'es', 'pt', 'fr', 'de', 'it', 'ru', 'ar', 'ja', 'zh']);
  assert.deepEqual(parseUserConfig({ sublangs: ['is', 'cy', 'eu'] }).sublangs, ['is', 'cy', 'eu']);
});

test('new stream lists carry ordered preferences and expose only deduped chosen Stremio tracks', async () => {
  const { playback, proxy, service } = fixture();
  const stream = buildStreams(playback, { id: 'x', episode: 1, proxy, service, subsMode: 'both', sublangs: ['es', 'en', 'pl'], descTemplate: '{subtitles}' })[0];
  assert.deepEqual(stream.subtitles.map(s => s.lang), ['spa', 'eng', 'pol']);
  assert.equal(stream.title, '3 subtitles');
  const english = stream.subtitles.find(s => s.lang === 'eng');
  assert.equal(proxy.verify(new URL(english.url).pathname.split('/')[2]).url, 'https://cdn.example/en.vtt');
  const payload = proxy.verifyPayload(stream.url.split('/play/')[1].split('/')[0]);
  assert.deepEqual(payload.sublangs, ['es', 'en', 'pl']);
  assert.deepEqual(languages(await service.resolve(payload)), ['es', 'en', 'pl']);
  const defaults = buildStreams(playback, { id: 'x', episode: 1, proxy, service })[0];
  const defaultPayload = proxy.verifyPayload(defaults.url.split('/play/')[1].split('/')[0]);
  assert.deepEqual(languages(await service.resolve(defaultPayload)), ['en', 'es']);
});

test('HLS preferences fall back to English, then all available tracks; old tokens retain all', async () => {
  const { service } = fixture();
  assert.deepEqual(languages(await service.resolve({ t: 'original', sublangs: ['ja'] })), ['en']);
  assert.deepEqual(languages(await service.resolve({ t: 'original', sublangs: 'all' })), ['en', 'fr', 'es', 'pl']);
  assert.deepEqual(languages(await service.resolve({ t: 'original' })), ['en', 'fr', 'es', 'pl']);
  const withoutEnglish = fixture(tracks.filter(s => !['en', 'eng'].includes(s.language)));
  assert.deepEqual(languages(await withoutEnglish.service.resolve({ t: 'original', sublangs: ['ja'] })), ['fr', 'es', 'pl']);
});

test('subtitle resource applies config ordering, defaults and safe fallbacks', async () => {
  const { api, proxy } = fixture();
  const handler = new SubtitlesHandler({ api, proxy, logger, config: { streams: { excludedProviders: [] } },
    resolver: { resolve: async () => ({ id: 'x', episode: 1 }) } });
  const request = config => handler.handle({ type: 'series', id: 'kitsu:1:1', config });
  assert.deepEqual((await request({ sublangs: ['es', 'en'] })).subtitles.map(s => s.lang), ['spa', 'eng']);
  assert.deepEqual((await request({})).subtitles.map(s => s.lang), ['eng', 'spa']);
  assert.deepEqual((await request({ sublangs: ['ja'] })).subtitles.map(s => s.lang), ['eng']);
  assert.equal((await request({ sublangs: 'all' })).subtitles.length, 4);
  assert.deepEqual((await handler.handle({ id: 'miruro:x:1' })).subtitles, []);
  const withoutEnglish = fixture(tracks.filter(s => !['en', 'eng'].includes(s.language)));
  const fallback = new SubtitlesHandler({ api: withoutEnglish.api, proxy, logger,
    config: { streams: { excludedProviders: [] } }, resolver: { resolve: async () => ({ id: 'x', episode: 1 }) } });
  assert.deepEqual((await fallback.handle({ type: 'series', id: 'kitsu:1:1', config: { sublangs: ['ja'] } })).subtitles.map(s => s.lang), ['fre', 'spa', 'pol']);
});

test('regional provider codes match the requested ISO language without mutating shared subtitle data', async () => {
  const { playback, proxy, service } = fixture([
    { language: 'en-US', file: 'https://cdn.example/en.vtt' },
    { language: 'sp_MX', file: 'https://cdn.example/es.vtt' }
  ]);
  const original = structuredClone(playback);
  const stream = buildStreams(playback, { id: 'x', episode: 1, proxy, service, subsMode: 'stremio', sublangs: ['es', 'en'] })[0];
  assert.deepEqual(stream.subtitles.map(s => s.lang), ['spa', 'eng']);
  const payload = proxy.verifyPayload(stream.url.split('/play/')[1].split('/')[0]);
  assert.deepEqual(languages(await service.resolve({ ...payload, s: 'playlist' })), ['es-mx', 'en-us']);
  assert.deepEqual(playback, original);
});

test('stream handler forwards configured languages into new play tokens', async () => {
  const { api, proxy, service } = fixture();
  service.prewarm = () => null;
  const handler = new StreamHandler({ api, proxy, playback: service, logger,
    config: { streams: { excludedProviders: [], defaultRoute: 'server' } },
    resolver: { resolve: async () => ({ id: 'x', episode: 1 }) } });
  const result = await handler.handle({ type: 'series', id: 'kitsu:1:1', config: { sublangs: ['pl', 'es'] } });
  const payload = proxy.verifyPayload(result.streams[0].url.split('/play/')[1].split('/')[0]);
  assert.deepEqual(payload.sublangs, ['pl', 'es']);
});

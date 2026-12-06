const test = require('node:test');
const assert = require('node:assert/strict');
const PlaybackService = require('../lib/services/playback_service');
const HlsProxy = require('../lib/services/hls_proxy');
const { SubtitlesHandler } = require('../lib/handlers');
const { buildStreams } = require('../lib/transformers/stream_transformer');
const texhnolyze = require('./fixtures/texhnolyze');
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"\nvideo.m3u8\n';
function setup(data = texhnolyze()) {
  const proxy = new HlsProxy({ secret: 'test', baseUrl: () => 'https://addon.example', ttlSeconds: 600, logger });
  const api = { getPlayback: async () => data, getAnime: async () => ({}) };
  const service = new PlaybackService({ api, proxy, logger });
  // Skip network probing while exercising the real winner/subtitle selection.
  service._probe = async source => ({ source, text: master, finalUrl: source.url });
  return { proxy, api, service };
}

for (const provider of ['icarus', 'anikoto']) {
  test(`Dub drops shared Japanese-script files before language deduplication: ${provider}`, () => {
    const data = texhnolyze();
    const original = structuredClone(data);
    const other = provider === 'icarus' ? 'anikoto' : 'icarus';
    const set = PlaybackService.subtitlesForOption(data, 'dub', [other]);
    assert.deepEqual(set.subtitles.map(s => s.file), [`https://subs.example/${provider}/dub-signs.vtt`]);
    assert.match(PlaybackService.subtitlesForOption(data, 'multi', [other]).subtitles[0].file, /token=ssub/);
    assert.equal(PlaybackService.subtitlesForOption(texhnolyze({ unique: false }), 'dub', [other]), null);
    assert.deepEqual(data, original);
  });
  test(`Dub HLS and Stremio keep only unique files: ${provider}`, async () => {
    const data = texhnolyze();
    const { proxy, service } = setup(data);
    service.excludedProviders = [provider === 'icarus' ? 'anikoto' : 'icarus'];
    const options = { id: 'IOe2i5q3ier3MUJfCeGONuvPiE54GAPh', episode: 2, proxy, service,
      excludedProviders: service.excludedProviders, subsMode: 'both' };
    const dub = buildStreams(data, options).find(s => s.name.includes('Dub'));
    assert.equal(dub.subtitles.length, 1);
    assert.match(proxy.verify(dub.subtitles[0].url.split('/hls/')[1].split('/')[0]).url, /dub-signs/);
    const payload = proxy.verifyPayload(dub.url.split('/play/')[1].split('/')[0]);
    const playlist = await service.resolve(payload);
    const token = playlist.match(/\/hls\/([^/]+)\/subs.m3u8/)[1];
    assert.match(proxy.verify(token).url, /dub-signs/);
    const empty = setup(texhnolyze({ unique: false }));
    assert.doesNotMatch(await empty.service.resolve({ a: 'x', e: 2, t: 'dub' }), /TYPE=SUBTITLES/);
  });
}

test('subtitle resource respects a Dub-only install and keeps original subtitles otherwise', async () => {
  const { api, proxy } = setup();
  const handler = new SubtitlesHandler({ api, proxy, logger, config: { streams: { excludedProviders: [] } },
    resolver: { resolve: async () => ({ id: 'x', episode: 2 }) } });
  const request = config => handler.handle({ type: 'series', id: 'kitsu:1:2', config });
  const dub = await request({ audio: 'dub' });
  assert.match(proxy.verify(dub.subtitles[0].url.split('/hls/')[1].split('/')[0]).url, /dub-signs/);
  const original = await request({});
  assert.match(proxy.verify(original.subtitles[0].url.split('/hls/')[1].split('/')[0]).url, /token=ssub/);
});

test('Multi-audio keeps Japanese-script subtitles even when its source is on the Dub track', async () => {
  const data = texhnolyze();
  const { service, proxy } = setup(data);
  service._probe = async source => ({ source, text: master, finalUrl: source.url });
  const playlist = await service.resolve({ a: 'x', e: 2, t: 'multi' });
  const token = playlist.match(/\/hls\/([^/]+)\/subs.m3u8/)[1];
  assert.match(proxy.verify(token).url, /token=ssub/);
});

const { StreamHandler } = require('../lib/handlers');
function backupFixture(fetchPlaylist) {
  const data = { tracks: [{ track: 'ssub', providers: ['icarus', 'anikoto', 'aniwaves'].map(provider => ({
    provider, servers: [{ server: 'primary', headers: { Referer: `https://${provider}.example/` },
      streams: [{ url: `https://${provider}.example/master.m3u8` }, { url: `https://${provider}.example/second.m3u8` }] }]
  })) }] };
  const { api, proxy, service } = setup(data);
  proxy.fetchPlaylist = fetchPlaylist;
  service.prewarm = () => null;
  const handler = new StreamHandler({ api, proxy, playback: service, logger,
    config: { streams: { excludedProviders: [], defaultRoute: 'direct' } },
    resolver: { resolve: async () => ({ id: 'x', episode: 2 }) } });
  return { handler, proxy, service };
}
const cappedMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1920x1080,CODECS="avc1.640028,ec-3"\n1080.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2"\n720.m3u8\n';

test('backup labels fetch only first candidate masters in parallel, cap tags, and reuse playlist memo', async () => {
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { handler } = backupFixture(async (url, headers, opts) => {
    calls.push(url);
    assert.ok(opts.signal);
    if (calls.length === 2) release();
    await gate;
    return { text: cappedMaster, finalUrl: url };
  });
  const args = { id: 'miruro:x:2', config: { quality: '720' } };
  const { streams } = await handler.handle(args);
  assert.equal(streams.length, 3);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(url => url.endsWith('/master.m3u8')));
  for (const stream of streams.slice(1)) {
    assert.match(stream.title, /🎞️ 720p 🔊 AAC/);
    assert.doesNotMatch(stream.title, /1080p|DD\+/);
  }
  assert.doesNotMatch(streams[0].title, /720p/);
  await handler.handle(args);
  assert.equal(calls.length, 2, 'repeat lists reuse the playlist memo');
});

test('late or failed backup masters leave entries untagged within the shared budget', async () => {
  let aborted = false;
  const { handler } = backupFixture(async (url, headers, { signal }) => {
    if (url.includes('anikoto')) throw new Error('unavailable');
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    }, { once: true }));
  });
  const start = Date.now();
  const { streams } = await handler._handle({ id: 'miruro:x:2' }, start + 350);
  assert.equal(streams.length, 3);
  assert.ok(Date.now() - start < 700);
  assert.ok(streams.every(s => !/1080p|AAC/.test(s.title)));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(aborted, 'optional master requests are cancelled at the budget');
});

for (const [codec, label] of [['mp4a.40.2', 'AAC'], ['ac-3', 'DD'], ['ec-3', 'DD+'], ['fLaC', 'FLAC'], ['opus', 'Opus']]) {
  test(`backup format maps ${codec} to ${label}`, async () => {
    const { handler } = backupFixture(async url => ({ text: master.replace('mp4a.40.2', codec), finalUrl: url }));
    const { streams } = await handler.handle({ id: 'miruro:x:2' });
    assert.ok(streams.slice(1).every(s => s.title.split('\n').includes(`🎞️ 1080p 🔊 ${label}`)));
  });
}

test('subtitle language tag names filtered languages, limits to three and preserves the count tag', () => {
  const data = texhnolyze();
  data.tracks[0].providers[0].subtitles = [
    ['eng', 'English'], ['spa', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['ja', 'Japanese']
  ].map(([language, label]) => ({ language, label, file: `https://subs.example/${language}.vtt` }));
  const { proxy, service } = setup(data);
  const options = { id: 'x', episode: 2, proxy, service };
  const custom = sublangs => buildStreams(data, { ...options, sublangs,
    descTemplate: '{sublanguages}\n{subtitles}' })[0].title;
  assert.equal(custom('all'), '💬 English, Spanish, French +2\n5 subtitles');
  assert.equal(custom(['es', 'en']), '💬 Spanish, English\n2 subtitles');
  assert.equal(custom(['ko']), '💬 English\n1 subtitles', 'label follows the actual fallback tracks');
  const infoFor = () => ({ tags: { resolution: '1080p', tags: ['1080p'], audio: 'AAC' } });
  const streams = buildStreams(data, { ...options, infoFor });
  assert.match(streams[0].title, /🎞️ 1080p 🔊 AAC\n💬 English, Spanish/);
  const empty = texhnolyze({ unique: false });
  assert.doesNotMatch(buildStreams(empty, options).find(s => s.name.includes('Dub')).title, /💬/);
  const { DEFAULT_DESCRIPTION, TAGS } = require('../lib/constants');
  assert.match(DEFAULT_DESCRIPTION, /\{video\} \{audioformat\}\n\{sublanguages\}/);
  assert.ok(TAGS.video);
  assert.ok(TAGS.audioformat);
  assert.ok(TAGS.sublanguages);
  assert.strictEqual(require('../lib/transformers/stream_format').TAGS, TAGS, 'Configure uses the shared tag list');
});

test('Dub also rejects files shared only with a sub track from another excluded provider', () => {
  const data = texhnolyze({ unique: false });
  data.tracks = data.tracks.filter(track => track.track !== 'ssub');
  const file = data.tracks.find(track => track.track === 'dub').providers[0].subtitles[0].file;
  data.tracks.find(track => track.track === 'sub').providers = [{ provider: 'excluded',
    subtitles: [{ file: file.replace('token=dub', 'token=sub'), language: 'en' }] }];
  assert.equal(PlaybackService.subtitlesForOption(data, 'dub', ['excluded', 'anikoto']), null);
});

test('a late backup master that ignores cancellation cannot delay the list or populate its memo', async () => {
  const pending = [];
  const { handler, proxy } = backupFixture((url, headers) => new Promise(resolve => {
    pending.push({ url, headers, resolve });
  }));
  const start = Date.now();
  const { streams } = await handler._handle({ id: 'miruro:x:2' }, start + 350);
  assert.equal(streams.length, 3);
  assert.equal(pending.length, 2);
  // The masters never answer on their own, so finishing at all proves the
  // list didn't wait; a loose bound keeps parallel test runs from flaking.
  assert.ok(Date.now() - start < 3000);
  for (const request of pending) request.resolve({ text: master, finalUrl: request.url });
  await new Promise(resolve => setImmediate(resolve));
  for (const { url, headers } of pending) assert.equal(proxy._recallPlaylist(url, headers), null);
  assert.ok(streams.every(s => !/1080p|AAC/.test(s.title)));
});

test('Multi-audio keeps original-script subtitles when only the sub track supplies them', async () => {
  const data = texhnolyze({ unique: false });
  data.tracks = data.tracks.filter(track => track.track !== 'ssub');
  const { proxy, service } = setup(data);
  const streams = buildStreams(data, { id: 'x', episode: 2, proxy, service, order: ['multi'], subsMode: 'both' });
  assert.equal(streams[0].subtitles.length, 1);
  const token = streams[0].subtitles[0].url.split('/hls/')[1].split('/')[0];
  assert.match(proxy.verify(token).url, /token=sub/);
  const playlist = await service.resolve({ a: 'x', e: 2, t: 'multi' });
  assert.match(playlist, /TYPE=SUBTITLES/);
  assert.match(proxy.verify(playlist.match(/\/hls\/([^/]+)\/subs.m3u8/)[1]).url, /token=sub/);
});

test('Dub drops the Japanese-script file when a provider serves it from another mirror host', () => {
  // Texhnolyze E2: anikoto's dub copy of eng-2.vtt sits on a different random
  // subdomain than its soft-sub copy; icarus has no dub-only file left.
  const path = '/anime/8b6dd7db9af4/a10431a875bd/subtitles/eng-2.vtt';
  const icarusFile = 'https://sparrow.ferncove.top/a/4cd3c805175b.jpeg';
  const server = { server: 's', headers: { Referer: 'https://r.example/' }, streams: [{ url: 'https://cdn.example/m.m3u8', format: 'hls' }] };
  const provider = (name, files) => ({ provider: name, servers: [server], subtitles: files.map(file => ({ file, language: 'en', label: 'English' })) });
  const data = { tracks: [
    { track: 'ssub', providers: [provider('anikoto', ['https://ow13u.mysubsplay.com' + path]), provider('icarus', [icarusFile])] },
    { track: 'dub', providers: [provider('anikoto', ['https://4gmkc.mysubsplay.com' + path]), provider('icarus', [icarusFile])] }
  ] };
  assert.equal(PlaybackService.subtitlesForOption(data, 'dub', []), null);
  assert.ok(PlaybackService.subtitlesForOption(data, 'original', []));
});

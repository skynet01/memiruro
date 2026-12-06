const test = require('node:test');
const assert = require('node:assert/strict');
const PlaybackService = require('../lib/services/playback_service');
const HlsProxy = require('../lib/services/hls_proxy');
const { buildStreams } = require('../lib/transformers/stream_transformer');

// Single-program TS: PAT -> PMT on PID 0x100, video 0x101, audio 0x102.
function packet(pid, payload, start = true) {
  assert.ok(payload.length <= 184);
  const out = Buffer.alloc(188, 0xff);
  const padding = 184 - payload.length;
  out.set([0x47, (start ? 0x40 : 0) | (pid >> 8), pid & 0xff, padding ? 0x30 : 0x10]);
  if (padding) {
    out[4] = padding - 1;
    if (padding > 1) out[5] = 0;
  }
  out.set(payload, 4 + padding);
  return out;
}

function tables(type = 0x0f) {
  const pat = Buffer.from([0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0, 0, 0, 0, 0]);
  const entries = [0x1b, 0xe1, 1, 0xf0, 0];
  if (type !== null) entries.push(type, 0xe1, 2, 0xf0, 0);
  const pmt = Buffer.from([2, 0xb0, 13 + entries.length, 0, 1, 0xc1, 0, 0, 0xe1, 1, 0xf0, 0, ...entries, 0, 0, 0, 0]);
  return [packet(0, Buffer.concat([Buffer.from([0]), pat])), packet(0x100, Buffer.concat([Buffer.from([0]), pmt]))];
}

function adts(config = 2) {
  return Buffer.from([0xff, 0xf1, 0x50 | (config >> 2), (config & 3) << 6, 0, 0xff, 0xfc]);
}

const audioPes = data => Buffer.concat([Buffer.from([0, 0, 1, 0xc0, 0, 0, 0x80, 0, 0]), data]);
const video = packet(0x101, Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21, 0, 7, 0xd8, 0x61]));

for (const [type, codec] of [[0x0f, 'AAC'], [0x11, 'AAC (LATM)'], [0x81, 'DD'], [0x87, 'DD+'], [0x03, 'MP3'], [0x04, 'MP3'], [null, '']]) {
  test(`probe parses PAT/PMT audio stream type ${type} as ${codec || 'no audio'}`, async () => {
    const winner = await probe(Buffer.concat(tables(type)));
    assert.equal(winner.audioCodec, codec);
    assert.equal(winner.audioChannels, '');
  });
}

for (const [config, channels] of [[0, ''], [1, '1.0'], [2, '2.0'], [3, '3.0'], [4, '4.0'], [5, '5.0'], [6, '5.1'], [7, '7.1']]) {
  test(`probe reads ADTS channel configuration ${config} from the audio PES`, async () => {
    const winner = await probe(Buffer.concat([...tables(), packet(0x102, audioPes(adts(config)))]));
    assert.equal(winner.audioChannels, channels);
  });
}

test('ADTS in video or an unrelated PID does not supply audio channels', async () => {
  const winner = await probe(Buffer.concat([...tables(), packet(0x101, audioPes(adts())), packet(0x103, audioPes(adts()))]));
  assert.equal(winner.audioChannels, '');
});

test('probe reads audio after the first PTS across network chunks and remembers it', async () => {
  const chunks = [...tables(), video, packet(0x102, audioPes(adts()))];
  const winner = await probe(chunks);
  assert.equal(winner.pts, 126000);
  assert.equal(winner.audioCodec, 'AAC');
  assert.equal(winner.audioChannels, '2.0');
});

test('probe does not inspect audio outside the existing 4 KB prefix', async () => {
  const bytes = Buffer.concat([...tables(), video, Buffer.alloc(4096, 0xff), packet(0x102, audioPes(adts()))]);
  const winner = await probe(bytes);
  assert.equal(winner.audioCodec, 'AAC');
  assert.equal(winner.audioChannels, '');
});

test('probe handles PSI pointer fields and PMT and ADTS split across TS packets', async () => {
  const [pat, pmt] = tables();
  const pmtPayload = pmt.subarray(5 + pmt[4]);
  const pes = audioPes(adts(6));
  const bytes = Buffer.concat([
    pat,
    packet(0x100, Buffer.concat([Buffer.from([2, 0xff, 0xff]), pmtPayload.subarray(1, 11)])),
    packet(0x100, pmtPayload.subarray(11), false),
    packet(0x102, pes.subarray(0, 11)), packet(0x102, pes.subarray(11), false)
  ]);
  const winner = await probe(bytes);
  assert.equal(winner.audioCodec, 'AAC');
  assert.equal(winner.audioChannels, '5.1');
});

test('truncated or non-TS media has no guessed audio metadata', async () => {
  for (const bytes of [Buffer.from('media'), Buffer.concat(tables()).subarray(0, 300)]) {
    const winner = await probe(bytes);
    assert.equal(winner.audioCodec, '');
    assert.equal(winner.audioChannels, '');
  }
});

const master = channels => '#EXTM3U\n' +
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES${channels ? `,CHANNELS="${channels}"` : ''}\n` +
  '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.640028",AUDIO="a"\nv.m3u8\n';
const playback = { tracks: [{ track: 'dub', providers: [{ provider: 'icarus', servers: [
  { server: 's', headers: {}, streams: [{ url: 'https://cdn.example/master.m3u8', format: 'hls' }] }
] }] }] };
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function probe(bytes) {
  const fetch = async (url, init) => {
    if (url.endsWith('/master.m3u8')) return new Response(master());
    if (url.endsWith('/v.m3u8')) return new Response('#EXTM3U\n#EXTINF:6,\nfirst.jpg\n');
    assert.equal(init.headers.Range, 'bytes=0-4095');
    const chunks = Array.isArray(bytes) ? bytes : [bytes];
    return new Response(new ReadableStream({ start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    } }), { status: 206 });
  };
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60, fetch, assertPublicUrl: async u => new URL(u), logger });
  const service = new PlaybackService({ api: { getPlayback: async () => playback }, proxy, logger });
  const payload = { a: 'format', e: 1, t: 'dub' };
  await service.resolve(payload);
  return service.peek(payload);
}

function title(tags, descTemplate) {
  const proxy = new HlsProxy({ secret: 'x', baseUrl: () => 'https://pub', ttlSeconds: 60 });
  const service = new PlaybackService({ api: {}, proxy, logger });
  return buildStreams(playback, {
    id: 'format', episode: 1, service, proxy,
    infoFor: () => ({ tags }), durationMinutes: 24, descTemplate
  })[0].title;
}

test('format tags render video codecs, HDR and DV and audio codec and channels', () => {
  for (const tags of [['1080p', 'HEVC', 'HDR', 'DV'], ['1080p', 'AV1']]) {
    assert.equal(title({ resolution: '1080p', tags, audio: 'AAC 2.0' }, '{video} {audioformat}'),
      `🎞️ ${tags.join(' ')} 🔊 AAC 2.0`);
  }
});

test('empty format parts leave no emoji, spaces or empty lines', () => {
  const template = 'Before\n{video} {audioformat}\nAfter';
  for (const [tags, expected] of [
    [null, 'Before\nAfter'],
    [{ resolution: '', tags: ['HEVC'], audio: '' }, 'Before\nAfter'],
    [{ resolution: '1080p', tags: ['1080p'], audio: '' }, 'Before\n🎞️ 1080p\nAfter'],
    [{ resolution: '', tags: [], audio: '2.0' }, 'Before\n🔊 2.0\nAfter'],
    [{ resolution: '', tags: [], audio: 'AAC' }, 'Before\n🔊 AAC\nAfter']
  ]) assert.equal(title(tags, template), expected);
});

test('default description uses the new format line and drops it when unknown', () => {
  assert.equal(title({ resolution: '1080p', tags: ['1080p'], audio: 'AAC 2.0' }),
    '🇬🇧 English dub\n🎞️ 1080p 🔊 AAC 2.0\n⌚ 24 min');
  assert.equal(title(null), '🇬🇧 English dub\n⌚ 24 min');
});

test('new audio format fills probe metadata without changing old custom tags', () => {
  const winner = { text: master('6'), audioCodec: 'AAC', audioChannels: '2.0' };
  const tags = PlaybackService.tagsFor(winner, { t: 'dub' });
  assert.equal(title(tags, '{video} {audioformat}'), '🎞️ 1080p 🔊 AAC 5.1');
  assert.equal(title(tags, '{tags} {audiotags}'), '1080p 5.1');
  winner.text = master().replace('avc1.640028', 'avc1.640028,ec-3');
  assert.equal(title(PlaybackService.tagsFor(winner, { t: 'dub' }), '{audioformat}'), '🔊 DD+ 2.0');
  assert.equal(title({ resolution: '1080p', tags: ['1080p', 'HEVC'], audio: 'AAC 2.0' }, '{tags} {audiotags}'), '1080p HEVC AAC 2.0');
});

test('probed codec and channels reach the new format tag through tagsFor', async () => {
  const winner = await probe(Buffer.concat([...tables(), video, packet(0x102, audioPes(adts()))]));
  const tags = PlaybackService.tagsFor(winner, { t: 'dub' });
  assert.equal(title(tags, '{video} {audioformat}'), '🎞️ 1080p 🔊 AAC 2.0');
});

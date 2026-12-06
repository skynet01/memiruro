const test = require('node:test');
const assert = require('node:assert/strict');
const tools = require('../lib/services/playlist_tools');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');

const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvideo.m3u8\n';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

test('playlistDuration sums fractional EXTINF durations and rejects broken timing', () => {
  assert.equal(tools.playlistDuration('#EXTM3U\n#EXTINF:60.25,one\na.ts\n#EXTINF:2.5,\nb.ts\n'), 62.75);
  assert.equal(tools.playlistDuration(master), 0);
  for (const duration of ['NaN', 'Infinity', '-2', '']) {
    assert.equal(tools.playlistDuration(`#EXTINF:6,\na.ts\n#EXTINF:${duration},\nb.ts\n`), 0);
  }
});

for (const mediaOnly of [false, true]) {
  test(`subtitle duration uses real media length (${mediaOnly ? 'media source' : 'master source'})`, async () => {
    const proxy = new HlsProxy({ secret: 'test', baseUrl: () => 'https://addon.example', ttlSeconds: 600, logger });
    const service = new PlaybackService({ api: {}, proxy, logger });
    const media = '#EXTM3U\n#EXTINF:1470.25,\none.ts\n#EXTINF:1470.25,\ntwo.ts\n#EXT-X-ENDLIST\n';
    const headers = { Referer: 'https://provider.example/' };
    proxy.rememberPlaylist('https://cdn.example/video.m3u8', media, 'https://cdn.example/video.m3u8', headers);
    service._select = async () => ({
      text: mediaOnly ? media : master, finalUrl: 'https://cdn.example/master.m3u8', source: { headers },
      subs: { headers, subtitles: [{ file: 'https://cdn.example/sub.vtt', language: 'en' }] }
    });
    const out = await service.resolve({ t: 'original', du: 1440 });
    const token = out.match(/TYPE=SUBTITLES[^\n]+\/hls\/([^/]+)\//)[1];
    assert.ok(proxy.verify(token).duration >= 2940.5);
    assert.ok(proxy.verify(token).duration <= 2941);
  });
}

test('subtitle duration has a safe margin when the probed playlist has expired', async () => {
  const proxy = new HlsProxy({ secret: 'test', baseUrl: () => 'https://addon.example', ttlSeconds: 600, logger });
  const service = new PlaybackService({ api: {}, proxy, logger });
  service._select = async () => ({ text: master, finalUrl: 'https://cdn.example/master.m3u8', source: { headers: {} },
    subs: { headers: {}, subtitles: [{ file: 'https://cdn.example/sub.vtt', language: 'en' }] } });
  const out = await service.resolve({ t: 'original', du: 1440 });
  const token = out.match(/TYPE=SUBTITLES[^\n]+\/hls\/([^/]+)\//)[1];
  assert.equal(proxy.verify(token).duration, 2040);
});

test('provider language aliases include Polish and preserve observed valid codes', () => {
  const codes = ['po', 'ch', 'in', 'ma', 'ja', 'en', 'fr', 'de', 'it', 'ko', 'ru', 'es', 'th', 'vi', 'ar', 'pt'];
  assert.deepEqual(codes.map(tools.normalizeLang), ['pl', 'zh', 'id', 'ms', ...codes.slice(4)]);
  assert.equal(tools.normalizeLang(' PO_pl '), 'pl-pl');
});

test('intro cuts remove a source discontinuity before the first kept segment only', () => {
  const source = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:10\n' +
    '#EXTINF:6,\nintro.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:6,\ndialogue.ts\n' +
    '#EXT-X-DISCONTINUITY\n#EXTINF:6,\ncredits.ts\n#EXT-X-ENDLIST\n';
  const out = tools.cutMediaPlaylist(source, [[0, 6]]);
  assert.equal(out.match(/#EXT-X-DISCONTINUITY/g)?.length, 1);
  assert.ok(out.indexOf('#EXT-X-DISCONTINUITY') > out.indexOf('dialogue.ts'));
  assert.match(out, /#EXT-X-MEDIA-SEQUENCE:11/);
});

const ass = text => `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,${text}\n`;

test('ASS missing Format uses standard fields and keeps text after repeated line breaks', () => {
  const vtt = tools.assToVtt(ass('First\\N\\NSecond').replace(/^Format:.*\n/m, ''));
  assert.match(vtt, /00:00:01\.000 --> 00:00:03\.000\nFirst\nSecond/);
  assert.match(tools.vttSegment(vtt), /First\nSecond/);
});

test('ASS keeps spoken colour transforms but drops animated typesetting and karaoke', () => {
  assert.match(tools.assToVtt(ass('{\\t(0,300,\\1c&HFFFFFF&)}Hello')), /Hello/);
  for (const effect of ['{\\k20}syllable', '{\\t(0,300,\\clip(0,0,50,50))}clipped', '{\\move(0,0,10,10)}moving']) {
    assert.equal(tools.assToVtt(ass(effect)), 'WEBVTT\n');
  }
});

test('ASS escapes WebVTT cue-body arrows and entities', () => {
  const out = tools.assToVtt(ass('A --> B & <C>'));
  assert.match(out, /A --&gt; B &amp; &lt;C>/);
});

test('SRT normalizes one-digit hours and whitespace-only block separators', () => {
  const source = '1\r\n0:00:01,000 --> 0:00:02,000\r\nFirst\r\n  \r\n2\r\n0:02:01,000 --> 0:02:02,000\r\nLater\r\n';
  const out = HlsProxy.srtToVtt(source);
  assert.match(out, /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.000\nFirst/);
  assert.doesNotMatch(tools.vttSegment(out, { start: 0, end: 60 }), /Later|00:02:/);
  assert.match(tools.vttSegment(out, { start: 120, end: 180 }), /Later/);
});

test('SRT conversion preserves existing WebVTT-compatible markup and entities', () => {
  const out = HlsProxy.srtToVtt('1\n00:00:01,000 --> 00:00:02,000\n<i>A &amp; B</i> --> C\n');
  assert.match(out, /<i>A &amp; B<\/i> --&gt; C/);
});

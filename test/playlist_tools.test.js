const test = require('node:test');
const assert = require('node:assert');
const t = require('../lib/services/playlist_tools');

// Shape of icarus' burned-in JJK0 master: four audio renditions, English default.
const jjk = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese (5.1)",LANGUAGE="ja",DEFAULT=NO,AUTOSELECT=NO,URI="a/ja51.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese (2.0)",LANGUAGE="ja",DEFAULT=NO,AUTOSELECT=NO,URI="a/ja20.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English (5.1)",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="a/en.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="German (5.1)",LANGUAGE="de",DEFAULT=NO,AUTOSELECT=NO,URI="a/de.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x804,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
  'v/1080.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=854x358,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"',
  'v/480.m3u8',
  ''
].join('\n');

test('original keeps only Japanese audio and makes it the default', () => {
  const out = t.filterAudio(jjk, 'original');
  const audio = out.split('\n').filter(l => l.includes('TYPE=AUDIO'));
  assert.deepStrictEqual(audio.map(l => l.match(/LANGUAGE="(\w+)"/)[1]), ['ja', 'ja']);
  assert.match(audio[0], /DEFAULT=YES/);
  assert.match(audio[1], /DEFAULT=NO/);
});

test('dub keeps only English audio; playlists without renditions are untouched', () => {
  const out = t.filterAudio(jjk, 'dub');
  assert.deepStrictEqual(out.split('\n').filter(l => l.includes('TYPE=AUDIO')).map(l => l.match(/LANGUAGE="(\w+)"/)[1]), ['en']);
  const plain = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\nv.m3u8\n';
  assert.strictEqual(t.filterAudio(plain, 'original'), plain);
});

test('a group with no matching language is left alone', () => {
  const und = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="und",DEFAULT=YES,URI="x.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n';
  assert.strictEqual(t.filterAudio(und, 'dub'), und);
});

test('quality tags use width, so 1920x804 is 1080p; HEVC and HDR are detected', () => {
  assert.deepStrictEqual(t.qualityTags(jjk), { resolution: '1080p', tags: ['1080p'] });
  const uhd = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L150",VIDEO-RANGE=PQ\nu.m3u8\n';
  assert.deepStrictEqual(t.qualityTags(uhd), { resolution: '4K', tags: ['4K', 'HDR', 'HEVC'] });
  assert.deepStrictEqual(t.qualityTags('#EXTM3U\n#EXTINF:6,\nseg.ts\n'), { resolution: '', tags: [] });
});

test('quality caps keep the right variants', () => {
  const lines = out => out.split('\n').filter(l => l && !l.startsWith('#'));
  assert.deepStrictEqual(lines(t.filterQuality(jjk, 'best')), ['v/1080.m3u8']);
  assert.deepStrictEqual(lines(t.filterQuality(jjk, '720')), ['v/480.m3u8']);
  assert.deepStrictEqual(lines(t.filterQuality(jjk, '1080')), ['v/1080.m3u8', 'v/480.m3u8']);
  assert.deepStrictEqual(lines(t.filterQuality(jjk, '480')), ['v/480.m3u8']);
  assert.strictEqual(t.filterQuality(jjk, 'auto'), jjk);
});

test('subtitle renditions are added and linked from every variant', () => {
  const out = t.addSubtitleRenditions(jjk, [{ name: 'English', lang: 'en', uri: 'https://x/s1.m3u8' }, { name: 'French "CR"', lang: 'fr', uri: 'https://x/s2.m3u8' }]);
  const media = out.split('\n').filter(l => l.includes('TYPE=SUBTITLES'));
  assert.strictEqual(media.length, 2);
  assert.match(media[1], /NAME="French 'CR'"/);
  assert.ok(out.split('\n').filter(l => l.startsWith('#EXT-X-STREAM-INF')).every(l => l.includes('SUBTITLES="miruro-subs"')));
  const pl = t.subtitlePlaylist('https://x/sub.vtt', 1440);
  assert.match(pl, /#EXTINF:1440\.0,\nhttps:\/\/x\/sub\.vtt\n#EXT-X-ENDLIST/);
});

test('ASS converts to WebVTT with timing and plain text', () => {
  const ass = [
    '[Script Info]', 'Title: x', '', '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.50,0:00:03.20,Default,,0,0,0,,{\\i1}Hello,{\\i0} world\\Nsecond line',
    'Comment: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,ignored'
  ].join('\n');
  assert.strictEqual(t.assToVtt(ass), 'WEBVTT\n\n00:00:01.500 --> 00:00:03.200\nHello, world\nsecond line\n');
});

test('subtitle languages are normalised to BCP 47', () => {
  assert.deepStrictEqual(['sp', 'ge', 'jpn', 'en', 'zh-hant', 'pt-BR', '??'].map(t.normalizeLang), ['es', 'de', 'ja', 'en', 'zh-hant', 'pt-br', 'und']);
});

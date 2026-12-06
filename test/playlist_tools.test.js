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
  assert.deepStrictEqual(t.qualityTags(t.filterAudio(jjk, 'original')), { resolution: '1080p', tags: ['1080p'], audio: 'AAC 5.1' });
  const uhd = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L150,ec-3",VIDEO-RANGE=PQ\nu.m3u8\n';
  assert.deepStrictEqual(t.qualityTags(uhd), { resolution: '4K', tags: ['4K', 'HDR', 'HEVC'], audio: 'DD+' });
  assert.deepStrictEqual(t.qualityTags('#EXTM3U\n#EXTINF:6,\nseg.ts\n'), { resolution: '', tags: [], audio: '' });
  const named = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese (Dolby Digital Plus / 2.0 / 48 kHz)",LANGUAGE="ja",DEFAULT=YES,CHANNELS="2",URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,CODECS="avc1.64,mp4a.40.2",AUDIO="a"\nv.m3u8\n';
  assert.strictEqual(t.audioTags(named), 'DD+ 2.0');
  assert.strictEqual(t.audioTags('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese (FLAC, 2.0)",LANGUAGE="ja",DEFAULT=YES,URI="a.m3u8"\n'), 'FLAC 2.0');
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
  const pl = t.subtitlePlaylist((s, e) => `https://x/sub.vtt?${s}-${e}`, 130);
  assert.match(pl, /#EXT-X-TARGETDURATION:60\n/);
  assert.deepStrictEqual(pl.split('\n').filter(l => l.startsWith('https')), ['https://x/sub.vtt?0-60', 'https://x/sub.vtt?60-120', 'https://x/sub.vtt?120-130']);
  assert.match(pl, /#EXTINF:10\.0,\nhttps:\/\/x\/sub\.vtt\?120-130\n#EXT-X-ENDLIST/);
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

test('vttSegment keeps overlapping cues and adds the timestamp map', () => {
  const vtt = 'WEBVTT\n\nNOTE hi\n\n00:00:59.000 --> 00:01:01.000\nedge\n\n00:01:30.000 --> 00:01:32.000\ninside\n\n00:02:30.000 --> 00:02:31.000\nafter\n';
  const seg = t.vttSegment(vtt, { start: 60, end: 120, pts: 126000 });
  assert.strictEqual(seg, 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000\n\n00:00:59.000 --> 00:01:01.000\nedge\n\n00:01:30.000 --> 00:01:32.000\ninside\n');
  assert.ok(!t.vttSegment(vtt, {}).includes('X-TIMESTAMP-MAP'), 'no map without a known PTS');
});

test('firstTsPts reads the first PES timestamp from an MPEG-TS packet', () => {
  const pkt = Buffer.alloc(188, 0xff);
  pkt[0] = 0x47; pkt[1] = 0x41; pkt[2] = 0x00; pkt[3] = 0x10; // PUSI, payload only
  const pes = [0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5];
  const pts = 126000;
  const b = [0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1), (pts >> 22) & 0xff, (((pts >> 15) & 0x7f) << 1) | 1, (pts >> 7) & 0xff, ((pts & 0x7f) << 1) | 1];
  Buffer.from([...pes, ...b]).copy(pkt, 4);
  assert.strictEqual(t.firstTsPts(pkt), 126000);
  assert.strictEqual(t.firstTsPts(Buffer.from('not ts')), null);
});

test('ASS effect layers are dropped and duplicates collapse', () => {
  const ass = [
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.53,0:00:03.14,OP,,0,0,0,,{\\k20}ma{\\k15}ru',
    'Dialogue: 0,0:00:01.00,0:00:02.00,Sign,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}',
    'Dialogue: 0,0:00:05.00,0:00:06.00,Sign,,0,0,0,,{\\move(1,2,3,4)}Moving sign',
    'Dialogue: 0,0:00:07.00,0:00:08.00,Sign,,0,0,0,,{\\an8\\pos(640,40)}Royal Capital',
    'Dialogue: 0,0:00:07.00,0:00:08.00,Sign,,0,0,0,,{\\an8\\pos(640,40)}Royal Capital',
    'Dialogue: 0,0:00:09.00,0:00:10.00,Default,,0,0,0,,Frieren.'
  ].join('\n');
  assert.strictEqual(t.assToVtt(ass), 'WEBVTT\n\n00:00:07.000 --> 00:00:08.000\nRoyal Capital\n\n00:00:09.000 --> 00:00:10.000\nFrieren.\n');
});

test('auto-skip removes complete VOD segments, preserving maps and remaining timestamps', () => {
  const vod = [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXT-X-MAP:URI="init.mp4"', '#EXTINF:6,', 'intro.ts', '#EXTINF:6,', 'dialogue.ts',
    '#EXTINF:6,', 'outro.ts', '#EXT-X-MAP:URI="new.mp4"', '#EXTINF:6,', 'credits.ts',
    '#EXT-X-ENDLIST', ''
  ].join('\n');
  assert.strictEqual(t.cutMediaPlaylist(vod, [[0, 8], [12, 18]]), [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:11',
    '#EXT-X-MAP:URI="init.mp4"', '#EXTINF:6,', 'dialogue.ts',
    '#EXT-X-DISCONTINUITY', '#EXT-X-MAP:URI="new.mp4"', '#EXTINF:6,', 'credits.ts',
    '#EXT-X-ENDLIST', ''
  ].join('\n'));
  assert.strictEqual(t.cutMediaPlaylist(vod, [[0, 30]]), vod);
  const encrypted = vod.replace('#EXTINF:6,', '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:6,');
  assert.strictEqual(t.cutMediaPlaylist(encrypted, [[0, 6]]), encrypted);
  const live = vod.replace('#EXT-X-ENDLIST', '');
  assert.strictEqual(t.cutMediaPlaylist(live, [[0, 6]]), live);
});

test('a source discontinuity right after a leading cut is dropped', () => {
  const vod = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6,', 'intro.ts', '#EXT-X-DISCONTINUITY', '#EXTINF:6,', 'a.ts',
    '#EXT-X-DISCONTINUITY', '#EXTINF:6,', 'b.ts', '#EXT-X-ENDLIST', ''].join('\n');
  const out = t.cutMediaPlaylist(vod, [[0, 6]]);
  assert.match(out, /^#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:6,\nb\.ts/);
});

test('defaultAudioUri finds the audio a variant starts with', () => {
  const master = ['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",URI="en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="ja",DEFAULT=YES,URI="ja.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",LANGUAGE="ja",DEFAULT=YES,URI="other.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"', 'v1.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2', 'v2.m3u8'].join('\n');
  assert.strictEqual(t.defaultAudioUri(master, 'v1.m3u8'), 'ja.m3u8');
  assert.strictEqual(t.defaultAudioUri(master, 'v2.m3u8'), null, 'muxed audio');
  assert.strictEqual(t.defaultAudioUri(t.filterAudio(master, 'dub'), 'v1.m3u8'), 'en.m3u8');
});

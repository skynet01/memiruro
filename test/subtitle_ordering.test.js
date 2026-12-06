const test = require('node:test');
const assert = require('node:assert/strict');
const { addSubtitleRenditions } = require('../lib/services/playlist_tools');

const master = language => '#EXTM3U\n' +
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="${language}",URI="audio.m3u8"\n` +
  '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nvideo.m3u8\n';
const subs = ['fr', 'jp', 'de', 'en-US', 'po', 'zh'].map(lang => ({
  lang, name: lang, uri: `https://cdn.example/${lang}.m3u8`
}));
const rows = playlist => playlist.split('\n').filter(line => line.includes('TYPE=SUBTITLES'));
const languages = playlist => rows(playlist).map(line => line.match(/LANGUAGE="([^"]+)"/)[1]);

test('English and the entry audio language come first without removing tracks or changing autoselection', () => {
  const original = structuredClone(subs);
  const result = addSubtitleRenditions(master('jpn'), subs);
  assert.deepEqual(languages(result), ['en-us', 'ja', 'fr', 'de', 'pl', 'zh']);
  assert.deepEqual(subs, original);
  assert.equal(rows(result).length, subs.length);
  assert.match(rows(result).find(line => line.includes('AUTOSELECT=YES')), /LANGUAGE="fr"/);
  assert.ok(rows(result).every(line => line.includes('DEFAULT=NO')));
  for (const track of subs) assert.ok(result.includes(`URI="${track.uri}"`));
});

test('dub entries prefer English without prioritizing another language over provider order', () => {
  assert.deepEqual(languages(addSubtitleRenditions(master('en'), subs)), ['en-us', 'fr', 'ja', 'de', 'pl', 'zh']);
});

test('Chinese audio aliases and unknown entry languages keep stable subtitle ordering', () => {
  assert.deepEqual(languages(addSubtitleRenditions(master('ch'), subs)), ['en-us', 'zh', 'fr', 'ja', 'de', 'pl']);
  assert.deepEqual(languages(addSubtitleRenditions(master('und'), subs)), ['en-us', 'fr', 'ja', 'de', 'pl', 'zh']);
});

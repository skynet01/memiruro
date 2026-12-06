const test = require('node:test');
const assert = require('node:assert/strict');
const prefix = name => 'https://' + name + '.example';

test('audit 21: implausible subtitle timing has a bounded fallback', () => {
  const { subtitlePlaylist, playlistDuration } = require('../lib/services/playlist_tools');
  assert.equal(playlistDuration('#EXTM3U\n#EXTINF:1e12,\nfirst.ts'), 0);
  for (const duration of [1e12, Infinity, -60, NaN]) {
    let windows = 0;
    const playlist = subtitlePlaylist(() => { if (++windows > 1440) throw new Error('Unbounded work'); return 'sub.vtt'; }, duration);
    assert.equal(windows, 180);
    assert.match(playlist, /#EXT-X-ENDLIST/);
  }
});

test('audit 25: Dutch aliases match preferences and Tamil/Telugu get Stremio ISO labels', () => {
  const { filterSubtitleLanguages, normalizeLang } = require('../lib/services/playlist_tools');
  const { subtitleTracks } = require('../lib/transformers/stream_transformer');
  const subs = [{language:'eng',file:prefix('subs')+'/en.vtt'}, {language:'nld',file:prefix('subs')+'/nl.vtt'},
    {language:'ta',file:prefix('subs')+'/ta.vtt'}, {language:'te',file:prefix('subs')+'/te.vtt'}];
  assert.deepEqual(filterSubtitleLanguages(subs,['nl']).map(s=>s.language),['nld']);
  assert.equal(normalizeLang('nld_BE'),'nl-be');
  const answer = {tracks:[{track:'ssub',providers:[{provider:'primary',subtitles:subs,servers:[{streams:[{url:prefix('primary')+'/master.m3u8'}]}]}]}]};
  const proxy = {proxyUrl:url=>url};
  assert.deepEqual(subtitleTracks(answer,'original',{sublangs:['ta','te'],proxy,excludedProviders:[]}).tracks.map(t=>t.lang),['tam','tel']);
});


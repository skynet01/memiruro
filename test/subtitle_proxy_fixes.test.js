const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const HlsProxy = require('../lib/services/hls_proxy');

const logger = { warn() {}, debug() {} };
const makeProxy = () => new HlsProxy({ secret: 'test', baseUrl: () => 'https://addon.example',
  ttlSeconds: 600, logger, assertPublicUrl: async url => new URL(url) });
const tokenOf = url => url.split('/hls/')[1].split('/')[0];

async function serve(proxy, run) {
  const app = express();
  app.get('/hls/:token/:name', proxy.middleware());
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  try { return await run(`http://127.0.0.1:${server.address().port}`); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('last subtitle window includes late cues and preserves timestamp maps and 60-second windows', async () => {
  const proxy = makeProxy();
  proxy.fetchUpstream = async () => ({ res: new Response('WEBVTT\n\n00:47:00.000 --> 00:47:02.000\nFinale dialogue\n') });
  await serve(proxy, async base => {
    const url = proxy.subtitlePlaylistUrl('https://cdn.example/sub.vtt', {}, { base, durationSeconds: 1440, pts: 126000 });
    const playlist = await (await fetch(url)).text();
    const segments = playlist.split('\n').filter(line => line.startsWith('http'));
    assert.equal(segments.length, 24);
    assert.equal(proxy.verify(tokenOf(segments[0])).window.end, 60);
    assert.equal(proxy.verify(tokenOf(segments.at(-1))).window.end, undefined);
    const body = await (await fetch(base + new URL(segments.at(-1)).pathname)).text();
    assert.match(body, /X-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00\.000/);
    assert.match(body, /Finale dialogue/);
  });
});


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

const ass = '; provider comment\n[script info]\nTitle: test\n[events]\n' +
  'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello 日本語\n';

for (const encoding of ['utf8', 'utf16le', 'utf16be']) {
  test(`subtitle detection handles commented lowercase ASS in ${encoding}`, async () => {
    const proxy = makeProxy();
    let data = Buffer.from(ass, encoding === 'utf8' ? 'utf8' : 'utf16le');
    if (encoding === 'utf16le') data = Buffer.concat([Buffer.from([0xff, 0xfe]), data]);
    if (encoding === 'utf16be') data = Buffer.concat([Buffer.from([0xfe, 0xff]), data.swap16()]);
    proxy.fetchUpstream = async () => ({ res: new Response(new ReadableStream({
      start(controller) {
        // Exercise a split BOM and split UTF-16 code units.
        controller.enqueue(data.subarray(0, 1));
        controller.enqueue(data.subarray(1, 8));
        controller.enqueue(data.subarray(8));
        controller.close();
      }
    })) });
    const entry = await proxy._subtitleText({ url: 'https://cdn.example/sub.jpeg', headers: {} });
    assert.equal(entry.isAss, true);
    assert.match(entry.vtt, /Hello 日本語/);
    assert.match(entry.vtt, /00:00:01\.000 --> 00:00:03\.000/);
  });
}

test('subtitle HTML errors and non-subtitle bodies are rejected and never memoized', async () => {
  for (const [body, hinted] of [
    ['<!doctype html><html>Expired</html>', false], ['{"error":"expired"}', false],
    ['<!-- expired --><html>Expired</html>', true], ['{"error":"expired"}', true]
  ]) {
    const proxy = makeProxy();
    let calls = 0;
    proxy.fetchUpstream = async () => ({ res: new Response(++calls === 1 ? body : ass) });
    const target = { url: 'https://cdn.example/sub.jpeg', headers: {}, ass: hinted };
    await assert.rejects(proxy._subtitleText(target), error => error.status === 502);
    assert.match((await proxy._subtitleText(target)).vtt, /Hello/);
    assert.equal(calls, 2);
  }
});

test('ASS hints survive the subtitle playlist and window tokens', async () => {
  const proxy = makeProxy();
  await serve(proxy, async base => {
    const url = proxy.subtitlePlaylistUrl('https://cdn.example/sub.jpeg', {}, { base, ass: true, durationSeconds: 60 });
    const playlist = await (await fetch(url)).text();
    const window = playlist.split('\n').find(line => line.startsWith('http'));
    assert.equal(proxy.verify(tokenOf(window)).ass, true);
  });
});

test('unwindowed SRT responses use converted WebVTT timing', async () => {
  const proxy = makeProxy();
  proxy.fetchUpstream = async () => ({ res: new Response('1\n0:00:01,000 --> 0:00:02,000\nHello\n') });
  await serve(proxy, async base => {
    const url = proxy.proxyUrl('https://cdn.example/sub.srt', {}, undefined, 'subtitle', base);
    const response = await fetch(url);
    assert.match(response.headers.get('content-type'), /text\/vtt/);
    assert.match(await response.text(), /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.000/);
  });
});

test('subtitle byte limit cancels oversized bodies without memoizing them', async () => {
  const proxy = makeProxy();
  let cancelled = false;
  proxy.fetchUpstream = async () => ({ res: new Response(new ReadableStream({
    pull(controller) { controller.enqueue(Buffer.alloc(1024 * 1024, 120)); },
    cancel() { cancelled = true; }
  })) });
  await assert.rejects(proxy._subtitleText({ url: 'https://cdn.example/large.vtt', headers: {} }), /too large/);
  assert.equal(cancelled, true);
  assert.equal(proxy.subtitleMemo.bytes, 0);
  assert.equal(proxy.subtitleDownloads.size, 0);
});

test('stalled subtitle bodies keep their shared deadline and release their slot', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', () => timeout(30));
  const proxy = makeProxy();
  let cancelled = false;
  proxy.fetchUpstream = async () => ({ res: new Response(new ReadableStream({
    start() {}, cancel() { cancelled = true; }
  })) });
  await serve(proxy, async base => {
    const url = proxy.proxyUrl('https://cdn.example/stalled.vtt', {}, undefined, 'subtitle', base, { extra: { w: 1 } });
    const response = await fetch(url);
    assert.equal(response.status, 504);
    assert.equal(cancelled, true);
    assert.equal(proxy.subtitleActiveDownloads, 0);
    assert.equal(proxy.subtitleDownloads.size, 0);
    assert.equal(proxy.subtitleMemo.bytes, 0);
  });
});


test('blank padding in a subtitle file cannot freeze the server', async () => {
  const cue = '00:00:01.000 --> 00:00:02.000\nHello\n';
  for (const [body, isAss] of [
    ['WEBVTT' + '\n'.repeat(100000) + cue, false],
    ['\n'.repeat(100000) + '1\n' + cue, false],
    ['\ufeff\n' + ' \t\n'.repeat(50000) + '  ' + ass, true]
  ]) {
    const proxy = makeProxy();
    proxy.fetchUpstream = async () => ({ res: new Response(body) });
    const start = performance.now();
    const entry = await proxy._subtitleText({ url: 'https://cdn.example/sub.vtt', headers: {} });
    // The old line checks rescanned the padding from every blank line and took seconds.
    assert.ok(performance.now() - start < 1000, `took ${Math.round(performance.now() - start)} ms`);
    assert.equal(entry.isAss, isAss);
    assert.match(entry.vtt, /Hello/);
  }
});

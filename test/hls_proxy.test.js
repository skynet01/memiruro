const test = require('node:test');
const assert = require('node:assert');
const HlsProxy = require('../lib/services/hls_proxy');
const { isPrivateAddress, assertPublicUrl } = HlsProxy;

const allowAll = async url => new URL(url);
function makeProxy(fetch) {
  return new HlsProxy({ secret: 's3cret', baseUrl: () => 'https://ai.example.com/miruro/tok', ttlSeconds: 3600, fetch, assertPublicUrl: allowAll, logger: { warn() {}, debug() {} } });
}
const proxy = makeProxy();
const tokenOf = url => url.split('/hls/')[1].split('/')[0];

test('concurrent subtitle segments share one download without mixing provider headers', async () => {
  let downloads = 0;
  const p = makeProxy();
  p.fetchUpstream = async (url, headers) => {
    downloads++;
    await new Promise(resolve => setTimeout(resolve, 20));
    const text = headers.Referer.endsWith('/a') ? 'First provider' : 'Second provider';
    return { res: new Response(`WEBVTT\n\n00:00.000 --> 00:04.000\n${text}\n`) };
  };
  await serve(p, async base => {
    const endpoint = referer => p.proxyUrl('https://cdn.example/sub.vtt', { Referer: referer },
      undefined, 'subtitle', base, { extra: { w: 1, ss: 0, se: 60 } });
    const a = endpoint('https://ref.example/a');
    const b = endpoint('https://ref.example/b');
    const bodies = await Promise.all([...Array(6).fill(a), b].map(async url => (await fetch(url)).text()));
    assert.ok(bodies.slice(0, 6).every(body => body.includes('First provider')));
    assert.match(bodies[6], /Second provider/);
    assert.strictEqual(downloads, 2);
  });
});

test('large subtitle texts evict old entries before the memo exceeds its byte budget', async () => {
  const p = makeProxy();
  const text = 'WEBVTT\n\n' + 'x'.repeat(3 * 1024 * 1024);
  let downloads = 0;
  p.fetchUpstream = async () => {
    downloads++;
    return { res: new Response(text) };
  };
  const read = key => p._subtitleText({ url: 'https://cdn.example/' + key, headers: {} });
  for (const key of ['first', 'second', 'third', 'third', 'first']) await read(key);
  assert.strictEqual(downloads, 4);
});

test('proxied media preserves an upstream rate limit and its retry hint', async () => {
  const p = makeProxy(async () => new Response('busy', { status: 429, headers: { 'retry-after': '3' } }));
  await serve(p, async base => {
    const url = p.proxyUrl('https://cdn.example/segment.ts', {}, undefined, 'media', base);
    const response = await fetch(url);
    assert.strictEqual(response.status, 429);
    assert.strictEqual(response.headers.get('retry-after'), '3');
  });
});

test('sign/verify round-trips url, headers and kind', () => {
  const v = proxy.verify(proxy.sign('https://cdn.example/a/master.m3u8', { Referer: 'https://ref.example/', Origin: 'https://ref.example' }, undefined, 'playlist'));
  assert.strictEqual(v.url, 'https://cdn.example/a/master.m3u8');
  assert.strictEqual(v.kind, 'p');
  assert.deepStrictEqual(v.headers, { Referer: 'https://ref.example/', Origin: 'https://ref.example' });
});

test('verify rejects tampered, foreign-secret and expired tokens', () => {
  const token = proxy.sign('https://cdn.example/x.m3u8', {});
  const [, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ u: 'https://evil.example/', k: 's', x: 9999999999 })).toString('base64url');
  assert.strictEqual(proxy.verify(`${forged}.${sig}`), null);
  const other = new HlsProxy({ secret: 'other', baseUrl: () => '', ttlSeconds: 60 });
  assert.strictEqual(other.verify(token), null);
  assert.strictEqual(proxy.verify(proxy.sign('https://cdn.example/x', {}, Math.floor(Date.now() / 1000) - 5)), null);
});

test('rewritePlaylist signs children with the right kinds', () => {
  const body = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/eng.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1',
    'v/playlist',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXTINF:6.0,',
    '//other.example/seg001.jpg'
  ].join('\n');
  const out = proxy.rewritePlaylist(body, 'https://cdn.example/m/index.m3u8', { Referer: 'https://ref/' }, 9999999999);
  const tokens = [...out.matchAll(/\/hls\/([^/"]+)\//g)].map(m => proxy.verify(m[1]));
  assert.deepStrictEqual(tokens.map(t => [t.url, t.kind]), [
    ['https://cdn.example/m/audio/eng.m3u8', 'p'],
    ['https://cdn.example/m/v/playlist', 'p'],
    ['https://cdn.example/m/key.bin', 'm'],
    ['https://other.example/seg001.jpg', 'm']
  ]);
  assert.ok(tokens.every(t => t.headers.Referer === 'https://ref/'));
});

test('private and loopback addresses are refused', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  assert.ok(!isPrivateAddress('104.21.6.30'));
  await assert.rejects(assertPublicUrl('http://127.0.0.1:6379/'), /not allowed/);
  await assert.rejects(assertPublicUrl('http://localhost/'), /not allowed/);
  await assert.rejects(assertPublicUrl('file:///etc/passwd'), /scheme/);
});

const express = require('express');

async function serve(p, run) {
  const app = express();
  app.get('/hls/:token/:name', p.middleware());
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test('the signed kind decides handling; the file name is ignored', async () => {
  const p = makeProxy(async () => new Response('binary-bytes', { status: 200, headers: { 'content-type': 'image/jpeg' } }));
  const token = p.sign('https://cdn.example/seg.jpg', {}, undefined, 'media');
  await serve(p, async (base) => {
    // Asking for "sub.vtt" on a media token must not turn it into subtitle text.
    const res = await fetch(`${base}/hls/${token}/sub.vtt`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('content-type'), 'video/mp2t');
    assert.strictEqual(await res.text(), 'binary-bytes');
  });
});

test('ranges pass through, and 416 is forwarded with its Content-Range', async () => {
  const p = makeProxy(async (url, init) => (init.headers.Range === 'bytes=900-'
    ? new Response(null, { status: 416, headers: { 'content-range': 'bytes */500' } })
    : new Response('ab', { status: 206, headers: { 'content-range': 'bytes 0-1/500', 'content-length': '2' } })));
  const token = p.sign('https://cdn.example/seg', {}, undefined, 'media');
  await serve(p, async (base) => {
    const ok = await fetch(`${base}/hls/${token}/media`, { headers: { Range: 'bytes=0-1' } });
    assert.strictEqual(ok.status, 206);
    assert.strictEqual(await ok.text(), 'ab');
    const bad = await fetch(`${base}/hls/${token}/media`, { headers: { Range: 'bytes=900-' } });
    assert.strictEqual(bad.status, 416);
    assert.strictEqual(bad.headers.get('content-range'), 'bytes */500');
  });
});

test('playlists are rewritten; subtitles disguised as images come back as text', async () => {
  const p = makeProxy(async (url) => (url.endsWith('.m3u8')
    ? new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n', { status: 200 })
    : new Response('[Script Info]\nTitle: x', { status: 200, headers: { 'content-type': 'image/jpeg' } })));
  await serve(p, async (base) => {
    const pl = await (await fetch(`${base}/hls/${p.sign('https://cdn.example/a.m3u8', {}, undefined, 'playlist')}/x`)).text();
    assert.match(pl, /https:\/\/ai\.example\.com\/miruro\/tok\/hls\/[^/]+\/seg\.ts/);
    const sub = await fetch(`${base}/hls/${p.sign('https://cdn.example/s.jpeg', {}, undefined, 'subtitle-ass')}/sub.ass`);
    assert.strictEqual(sub.headers.get('content-type'), 'text/x-ssa; charset=utf-8');
  });
});

test('redirects to private addresses are refused', async () => {
  const p = new HlsProxy({
    secret: 'x', baseUrl: () => '', ttlSeconds: 60, logger: { warn() {} },
    fetch: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:6379/' } }),
    assertPublicUrl: async (url) => { if (url.includes('127.0.0.1')) throw new HlsProxy.ProxyError(403, 'Upstream address not allowed'); return new URL(url); }
  });
  await serve(p, async (base) => {
    const res = await fetch(`${base}/hls/${p.sign('https://cdn.example/a.m3u8', {}, undefined, 'playlist')}/x`);
    assert.strictEqual(res.status, 403);
  });
});

test('playlist bodies over the size cap fail cleanly', async () => {
  const huge = '#EXTM3U\n' + 'x'.repeat(6 * 1024 * 1024);
  const p = makeProxy(async () => new Response(huge, { status: 200 }));
  await serve(p, async (base) => {
    const res = await fetch(`${base}/hls/${p.sign('https://cdn.example/a.m3u8', {}, undefined, 'playlist')}/x`);
    assert.strictEqual(res.status, 502);
  });
});

test('non-media upstream content types are neutralised and sandboxed', async () => {
  const p = makeProxy(async () => new Response('<script>alert(1)</script>', { status: 200, headers: { 'content-type': 'text/html' } }));
  await serve(p, async (base) => {
    const res = await fetch(`${base}/hls/${p.sign('https://cdn.example/x', {}, undefined, 'media')}/media`);
    assert.strictEqual(res.headers.get('content-type'), 'video/mp2t');
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy'), /sandbox/);
  });
});

test('malformed multi-byte signatures are rejected, not thrown', () => {
  const token = proxy.sign('https://cdn.example/x', {});
  const [body] = token.split('.');
  assert.strictEqual(proxy.verify(`${body}.${'é'.repeat(32)}`), null);
});

test('HEAD does not download the body', async () => {
  let pulled = 0;
  const p = makeProxy(async () => new Response(new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(65536)); if (pulled > 50) c.close(); } }), { status: 200, headers: { 'content-type': 'video/mp2t' } }));
  await serve(p, async (base) => {
    const res = await fetch(`${base}/hls/${p.sign('https://cdn.example/x', {}, undefined, 'media')}/media`, { method: 'HEAD' });
    assert.strictEqual(res.status, 200);
  });
  assert.ok(pulled < 5, `pulled ${pulled} chunks`);
});

test('playback-time media and playlist results feed source health; subtitles do not', async () => {
  const SourceHealth = require('../lib/services/source_health');
  const health = new SourceHealth();
  health.noteHost('https://seg.cdn/a.ts', 'icarus');
  const p = makeProxy(async (url) => {
    if (url.includes('/blocked.ts') || url.includes('/sub.vtt')) return new Response('no', { status: 403 });
    return new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n', { status: 200 });
  });
  p.health = health;
  await serve(p, async (base) => {
    const seg = await fetch(`${base}/hls/${p.sign('https://seg.cdn/blocked.ts', {}, undefined, 'media')}/seg.ts`);
    assert.strictEqual(seg.status, 502, 'client still sees the usual status');
    assert.ok(health.isBenched('host', 'seg.cdn'));
    assert.strictEqual(health.providers.get('icarus').lastFailure, 'denied', 'attributed to the provider');
    await fetch(`${base}/hls/${p.sign('https://subs.cdn/sub.vtt', {}, undefined, 'subtitle', { w: 1 })}/sub.vtt`);
    assert.ok(!health.hosts.has('subs.cdn'), 'subtitle hosts are not stream sources');
    await (await fetch(`${base}/hls/${p.sign('https://seg.cdn/index.m3u8', {}, undefined, 'playlist')}/index.m3u8`)).text();
    assert.ok(!health.isBenched('host', 'seg.cdn'), 'a served playlist clears the back-off');
  });
});

test('upstream errors keep their real status and spot block pages', async () => {
  const { upstreamError } = HlsProxy;
  const err = upstreamError(new Response('x', { status: 403 }));
  assert.strictEqual(err.status, 502);
  assert.strictEqual(err.upstreamStatus, 403);
  const challenge = upstreamError(new Response('x', { status: 503, headers: { 'cf-mitigated': 'challenge' } }));
  assert.ok(challenge.challenge);
  const p = makeProxy(async () => new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 200 }));
  await assert.rejects(p.fetchPlaylist('https://cdn.example/m.m3u8', {}), e => e.failure === 'denied');
  const q = makeProxy(async () => new Response('{"error":"x"}', { status: 200 }));
  await assert.rejects(q.fetchPlaylist('https://cdn.example/m.m3u8', {}), e => e.failure === 'media');
});

test('non-http key URIs stay untouched and long upstream URLs still verify', () => {
  const body = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key-id"\n#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"\n#EXTINF:6,\nseg0.ts\n';
  const out = proxy.rewritePlaylist(body, 'https://cdn.example/v.m3u8', {}, undefined);
  assert.match(out, /URI="skd:\/\/key-id"/);
  assert.match(out, /URI="data:text\/plain;base64,AAAA"/);
  const longUrl = `https://cdn.example/seg.ts?sig=${'a'.repeat(6500)}`;
  assert.strictEqual(proxy.verify(proxy.sign(longUrl, { Referer: 'https://ref.example/' })).url, longUrl);
});

test('child playlist tokens get a fresh lifetime', async () => {
  const p = makeProxy(async () => new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n', { status: 200 }));
  const soon = Math.floor(Date.now() / 1000) + 30;
  await serve(p, async (base) => {
    const text = await (await fetch(`${base}/hls/${p.sign('https://cdn.example/a.m3u8', {}, soon, 'playlist')}/x`)).text();
    const child = p.verify(text.match(/\/hls\/([^/]+)\//)[1]);
    assert.ok(child.expiresAt > soon + 3000);
  });
});

test('telemetry follows signed fallback children and counts relayed media bytes only', async () => {
  const Stats = require('../lib/services/playback_stats');
  const p = makeProxy(async url => new Response(url.endsWith('m3u8') ? '#EXTM3U\n#EXTINF:6,\nseg.ts\n' : 'video-bytes'));
  p.stats = new Stats();
  let playlistBytes = 0;
  await serve(p, async base => {
    p.baseUrl = () => base;
    const playlist = p.rewritePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n', 'https://cdn.example/master', {}, undefined, base, { fallback: true });
    const child = playlist.split('\n').find(l => l && !l.startsWith('#'));
    assert.equal(p.verify(tokenOf(child)).fallback, true);
    const media = await (await fetch(child)).text();
    playlistBytes = Buffer.byteLength(media);
    const segment = media.split('\n').find(l => l && !l.startsWith('#'));
    assert.equal(p.verify(tokenOf(segment)).fallback, true);
    assert.equal(await (await fetch(segment)).text(), 'video-bytes');
    await fetch(segment, { method: 'HEAD' });
    const regular = p.proxyUrl('https://cdn.example/other.ts', {}, undefined, 'media', base);
    await (await fetch(regular)).text();
  });
  const w = p.stats.snapshot().window;
  assert.equal(w.fallbackBytes, 11 + playlistBytes);
  assert.equal(w.proxiedMediaBytes, 22);
});

test('telemetry counts each upstream HLS failure once without requiring source health', async () => {
  const Stats = require('../lib/services/playback_stats');
  const p = makeProxy(async () => new Response('denied', { status: 403 }));
  p.stats = new Stats();
  await serve(p, async base => {
    const url = p.proxyUrl('https://cdn.example/seg.ts?token=secret', {}, undefined, 'media', base);
    assert.equal((await fetch(url)).status, 502);
    assert.equal((await fetch(base + '/hls/bad/seg.ts')).status, 403);
  });
  const w = p.stats.snapshot().window;
  assert.equal(w.hlsFailures.total, 1);
  assert.equal(w.hlsFailures.byClass.denied, 1);
  assert.deepEqual(w.hlsFailures.byHost, [{ name: 'cdn.example', count: 1 }]);
});

test('mid-body HLS failures are counted once against the final redirected host', async () => {
  const Stats = require('../lib/services/playback_stats');
  const p = makeProxy(async url => {
    if (url.startsWith('https://entry.example/')) return new Response(null, { status: 302, headers: { Location: 'https://media.example/seg.ts' } });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(188, 0x47));
        setTimeout(() => controller.error(Object.assign(new Error('upstream reset'), { code: 'ECONNRESET' })), 20);
      }
    }));
  });
  p.stats = new Stats();
  await serve(p, async base => {
    const response = await fetch(p.proxyUrl('https://entry.example/seg.ts', {}, undefined, 'media', base));
    await assert.rejects(response.text());
  });
  const w = p.stats.snapshot().window;
  assert.equal(w.proxiedMediaBytes, 188);
  assert.equal(w.hlsFailures.total, 1);
  assert.equal(w.hlsFailures.byClass.network, 1);
  assert.equal(w.hlsFailures.byHost[0].name, 'media.example');
});

test('fallback subtitle playlists and segments count toward fallback bytes', async () => {
  const Stats = require('../lib/services/playback_stats');
  const p = makeProxy(async () => new Response('WEBVTT\n\n00:00.000 --> 00:03.000\nHello\n'));
  p.stats = new Stats();
  await serve(p, async base => {
    p.baseUrl = () => base;
    const url = p.subtitlePlaylistUrl('https://subs.example/en.vtt', {}, { base, durationSeconds: 6, fallback: true });
    const text = await (await fetch(url)).text();
    const child = text.split('\n').find(l => l && !l.startsWith('#'));
    assert.equal(p.verify(tokenOf(child)).fallback, true);
    const segment = await (await fetch(child)).text();
    assert.equal(p.stats.snapshot().window.fallbackBytes, Buffer.byteLength(text) + Buffer.byteLength(segment));
    assert.equal(p.stats.snapshot().window.proxiedMediaBytes, 0);
  });
});

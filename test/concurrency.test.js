const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_LEVEL = 'silent';
process.env.HLS_PROXY_SECRET = 'concurrent-test';
process.env.CACHE_ENABLED = 'false';
const addon = require('../addon');
const { createApp } = require('../server');

const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\nvariant.m3u8\n';
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nfirst.ts\n#EXTINF:6,\nsecond.ts\n#EXT-X-ENDLIST\n';
const VTT = 'WEBVTT\n\n00:01.000 --> 00:04.000\nShared fixture subtitles\n';
const PACKET = Buffer.alloc(188, 0xff);
PACKET.set([0x47, 0x41, 0, 0x10, 0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21, 0, 7, 0xd8, 0x61]);
const PREFIX = Buffer.concat([PACKET, PACKET]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const urls = body => body.split('\n').filter(line => line && !line.startsWith('#'));

test('concurrent catalog requests, watch requests and streams stay isolated under provider failures', { timeout: 10000 }, async () => {
  const count = 8;
  const ids = Array.from({ length: count }, (_, i) => 'concurrent-' + i);
  const upstream = { failedMasters: 0, activeProbes: 0, peakProbes: 0, activeBodies: 0, peakBodies: 0, subtitleDownloads: 0 };
  let releaseBodies;
  let allBodiesReady;
  let abortedBodyStarted;
  let upstreamSawAbort;
  const holdBodies = new Promise(resolve => { releaseBodies = resolve; });
  const bodiesStarted = new Promise(resolve => { allBodiesReady = resolve; });
  const abortableBodyStarted = new Promise(resolve => { abortedBodyStarted = resolve; });
  const bodyAborted = new Promise(resolve => { upstreamSawAbort = resolve; });

  function anime(id) {
    return { id, title: { english: id }, episode_counts: { sub: 1 }, episode_duration_minutes: 24, status: 'FINISHED' };
  }
  addon.apiClient.getAnime = async id => anime(id);
  addon.apiClient.listEpisodes = async () => [{ episode_number: 1, aired_on: '2026-10-01' }];
  addon.apiClient.listCharacters = async () => [];
  addon.apiClient.listAnimeWindowInfo = async () => ({ items: ids.map(anime), fetchedAt: null });
  addon.apiClient.getPlayback = async id => ({ tracks: [{ track: 'ssub', providers: [{
    provider: 'icarus',
    subtitles: [{ file: 'https://subs.example/shared.vtt', language: 'en', label: 'English' }],
    servers: ['bad.example', 'good.example'].map(host => ({
      server: host,
      headers: { Referer: 'https://ref.example/' },
      streams: [{ url: `https://${host}/${id}/master.m3u8`, format: 'hls' }]
    }))
  }] }] });

  addon.hlsProxy.fetchImpl = async (input, { headers, signal }) => {
    const url = new URL(input);
    if (url.hostname === 'bad.example') {
      upstream.failedMasters++;
      return new Response('Provider temporarily unavailable', { status: 503 });
    }
    if (url.hostname === 'subs.example') {
      upstream.subtitleDownloads++;
      await delay(25);
      return new Response(VTT);
    }
    if (url.pathname.endsWith('/master.m3u8')) return new Response(MASTER);
    if (url.pathname.endsWith('/variant.m3u8')) return new Response(MEDIA);
    if (headers.Range === 'bytes=0-4095') {
      upstream.peakProbes = Math.max(upstream.peakProbes, ++upstream.activeProbes);
      try {
        await delay(35);
        return new Response(PREFIX, { status: 206, headers: { 'content-range': 'bytes 0-375/376' } });
      } finally {
        upstream.activeProbes--;
      }
    }
    if (url.pathname.endsWith('/concurrent-0/second.ts')) {
      return new Response('Provider rate limited', { status: 429, headers: { 'retry-after': '1' } });
    }
    upstream.peakBodies = Math.max(upstream.peakBodies, ++upstream.activeBodies);
    if (upstream.activeBodies === count) allBodiesReady();
    if (headers.Range === 'bytes=0-15') {
      signal.addEventListener('abort', upstreamSawAbort, { once: true });
      abortedBodyStarted();
    }
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(PACKET.subarray(0, 32));
        await holdBodies;
        try {
          if (signal.aborted) controller.error(signal.reason);
          else {
            controller.enqueue(PACKET.subarray(32));
            controller.close();
          }
        } finally {
          upstream.activeBodies--;
        }
      }
    });
    return new Response(body, {
      status: 206,
      headers: { 'content-length': '188', 'content-range': 'bytes 0-187/376', 'content-type': 'video/mp2t' }
    });
  };

  const app = createApp();
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const pathTo = path => new URL(path, base).pathname + new URL(path, base).search;
  const request = (path, opts = {}) => fetch(base + pathTo(path), { signal: AbortSignal.timeout(5000), ...opts });
  const checked = async (path, kind = 'json') => {
    const response = await request(path);
    assert.strictEqual(response.status, 200, pathTo(path));
    return response[kind]();
  };
  const cfg = '/%7B%22route%22%3A%22server%22%7D';
  const catalog = () => checked('/catalog/anime/miruro_popular.json');
  let transfers = [];
  try {
    const [streams, shelves] = await Promise.all([
      Promise.all(ids.map(id => checked(`${cfg}/stream/anime/miruro:${id}:1.json`))),
      Promise.all(Array.from({ length: 8 }, catalog))
    ]);
    assert.ok(shelves.every(shelf => shelf.metas.length === count));
    assert.ok(streams.every(list => list.streams.length === 1));

    const masters = await Promise.all(streams.map(list => checked(list.streams[0].url, 'text')));
    const childUrls = masters.map(master => urls(master)[0]);
    assert(childUrls.every((url, i) => addon.hlsProxy.verify(new URL(url).pathname.split('/hls/')[1].split('/')[0]).url ===
      `https://good.example/${ids[i]}/variant.m3u8`));
    const videos = await Promise.all(childUrls.map(url => checked(url, 'text')));
    const subtitleUrls = masters.map(master => master.match(/TYPE=SUBTITLES[^\n]+URI="([^"]+)"/)[1]);
    const subtitles = await Promise.all(subtitleUrls.map(url => checked(url, 'text')));
    const segmentPath = playlist => urls(playlist)[0];

    transfers = videos.map(async video => {
      const res = await request(segmentPath(video), { headers: { Range: 'bytes=0-187' } });
      assert.strictEqual(res.status, 206);
      assert.strictEqual(res.headers.get('content-range'), 'bytes 0-187/376');
      assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), PACKET);
    });
    const watching = Promise.all(transfers);
    watching.catch(() => {});
    await Promise.race([bodiesStarted, watching]);
    assert.strictEqual(upstream.peakBodies, count);
    assert.ok(upstream.peakProbes > 1 && upstream.peakProbes <= 6);
    assert.ok(upstream.failedMasters >= count);

    const cancelled = new AbortController();
    const extra = request(segmentPath(videos[1]), {
      headers: { Range: 'bytes=0-15' }, signal: cancelled.signal
    }).then(res => res.arrayBuffer());
    extra.catch(() => {});
    await abortableBodyStarted;
    cancelled.abort();
    await assert.rejects(extra, { name: 'AbortError' });
    await bodyAborted;

    // Catalog, details, subtitles and one throttled media request coexist with
    // eight video streams whose bodies have started but have not finished.
    const [shelf, meta, captions, throttled] = await Promise.all([
      catalog(),
      checked('/meta/anime/miruro:concurrent-1.json'),
      Promise.all(subtitles.map(playlist => checked(segmentPath(playlist), 'text'))),
      request(urls(videos[0])[1], { headers: { Range: 'bytes=0-187' } })
    ]);
    assert.strictEqual(shelf.metas.length, count);
    assert.strictEqual(meta.meta.name, 'concurrent-1');
    assert.ok(captions.every(text => text.includes('Shared fixture subtitles')));
    assert.strictEqual(upstream.subtitleDownloads, 1);
    assert.strictEqual(throttled.status, 429);
    assert.strictEqual(throttled.headers.get('retry-after'), '1');
    await throttled.text();

    releaseBodies();
    await watching;
    assert.strictEqual(upstream.activeBodies, 0);
    assert.deepStrictEqual(await catalog(), shelf);
  } finally {
    releaseBodies();
    await Promise.allSettled(transfers);
    server.closeAllConnections();
    server.close();
  }
});

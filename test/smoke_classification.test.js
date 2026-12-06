const test = require('node:test');
const assert = require('node:assert/strict');
const { isProxiedMediaUrl, classifyDirectPlayback } = require('../scripts/smoke_classification');
const signed = Buffer.from(JSON.stringify({ u: 'https://cdn.example/seg.ts?token=secret', k: 'm', x: 9999999999 })).toString('base64url') + '.' + 'a'.repeat(43);
const proxy = 'https://addon.example/miruro/install/hls/' + signed + '/seg.ts';

test('smoke detects a proxy from route segments and media token shape', () => {
  assert.equal(isProxiedMediaUrl(proxy), true);
  assert.equal(isProxiedMediaUrl('https://cdn.example/video/hls/seg.ts'), false);
  assert.equal(isProxiedMediaUrl('https://other-addon-host.example/hls/' + signed + '/seg.ts'), true);
  assert.equal(isProxiedMediaUrl('https://addon.example/hls/not-a-token/seg.ts'), false);
  assert.equal(isProxiedMediaUrl('https://addon.example/hls/' + signed + '/seg.ts/extra'), false);
});

test('smoke counts working Direct, working proxied fallback and failures separately', () => {
  const classify = overrides => classifyDirectPlayback({ masterOk: true, variantOk: true, segmentStatus: 206, bytes: 50, mediaUrl: 'https://cdn.example/video/hls/seg.ts', ...overrides });
  assert.equal(classify({}), 'direct');
  assert.equal(classify({ mediaUrl: proxy }), 'fallback');
  assert.equal(classify({ segmentStatus: 403 }), 'failed');
  assert.equal(classify({ mediaUrl: proxy, bytes: 0 }), 'failed');
  assert.equal(classify({ masterOk: false }), 'failed');
  assert.equal(classify({ variantOk: false }), 'failed');
  assert.equal(classify({ mediaUrl: 'not a url' }), 'failed');
});

test('a segment URL minted by the proxy, without an expiry, is recognized as proxied', () => {
  const HlsProxy = require('../lib/services/hls_proxy');
  const proxy = new HlsProxy({ secret: 'fixture', baseUrl: () => 'https://addon.example/miruro/tok', ttlSeconds: 60 });
  const url = proxy.proxyUrl('https://cdn.example/a/seg-1.jpg', { Referer: 'https://r.example/' }, undefined, 'media');
  assert.equal(isProxiedMediaUrl(url), true);
});

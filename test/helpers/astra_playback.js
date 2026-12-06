const { EventEmitter } = require('node:events');
const HlsProxy = require('../../lib/services/hls_proxy');
const Playback = require('../../lib/services/playback_service');
const Health = require('../../lib/services/source_health');

const logger = { info() {}, debug() {}, warn() {} };
const play = { a: 'test', e: 1, t: 'original' };
const prefix = name => 'https://' + name + '.example';
const media = '#EXTM3U\n#EXTINF:6,\nfirst.ts\n#EXTINF:6,\nsecond.ts\n#EXT-X-ENDLIST';
const src = (name, provider=name, server='one') => ({
  provider, servers: [{ server, headers: { Referer: prefix(name) }, streams: [{ url: prefix(name) + '/master.m3u8' }] }]
});
const data = (...providers) => ({ tracks: [{ track: 'ssub', providers }], __fetchedAt: Date.now() });
function world(answer, intercept = () => null, excludedProviders = []) {
  const health = new Health();
  const calls = [];
  const api = { getPlayback: async () => answer };
  const proxy = new HlsProxy({ health, secret: 'local-fixture', logger, ttlSeconds: 60,
    baseUrl: () => prefix('addon'), assertPublicUrl: async () => {}, fetch: async (url, options) => {
      calls.push(url);
      return await intercept(url, options) || (url.endsWith('.m3u8') ? new Response(media) : new Response(Buffer.alloc(188, 0x47), { status: 206 }));
    }
  });
  return { api, proxy, health, calls, service: new Playback({ health, proxy, api, logger, excludedProviders }) };
}
function mockResponse() {
  return Object.assign(new EventEmitter(), {
    setHeader() {}, status(code) { this.code = code; return this; }, type() { return this; }, end() {}, json() {}
  });
}
async function child(proxy, url) {
  const res = mockResponse();
  await proxy.middleware()({ params: { token: new URL(url).pathname.split('/')[2] }, headers: {} }, res);
  return res.code;
}

module.exports = {logger,play,prefix,media,src,data,world,mockResponse,child};

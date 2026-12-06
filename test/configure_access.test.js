const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

process.env.LOG_LEVEL = 'silent';
process.env.CACHE_ENABLED = 'false';
process.env.HLS_PROXY_SECRET = 'configure-test-secret';
process.env.CONFIGURE_PASSWORD = 'page-password';
process.env.PUBLIC_URL = 'https://addon.example/miruro/token';
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.SLOW_DOWN_ENABLED = 'false';
const config = require('../lib/config');
const addon = require('../addon');
const { createApp } = require('../server');
const PREFIX = '/miruro/token';

async function serve(t, { password = 'page-password', username = 'miruro', prefix = '', stripped = false } = {}) {
  const saved = { configure: config.configure, publicUrl: config.server.publicUrl };
  config.configure = { username, password };
  config.server.publicUrl = prefix ? 'https://addon.example' + prefix : null;
  const app = createApp();
  config.configure = saved.configure;
  config.server.publicUrl = saved.publicUrl;
  const outer = express();
  // Model nginx removing the public install prefix, or an Express mount.
  if (stripped) outer.use((req, res, next) => { req.url = req.url.slice(prefix.length) || '/'; next(); });
  outer.use(stripped ? '/' : prefix || '/', app);
  const server = await new Promise(resolve => { const s = outer.listen(0, () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}` + prefix;
  return (path, opts = {}) => {
    // Node's fetch drops Host overrides. Use HTTP for the Cloudflare-host cases.
    if (opts.headers?.Host) return new Promise((resolve, reject) => {
      const req = http.request(base + path, opts, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
      });
      req.on('error', reject);
      req.end(opts.body);
    });
    return fetch(base + path, { redirect: 'manual', ...opts });
  };
}

function login(request, body = { username: 'miruro', password: 'page-password' }, headers = {}) {
  return request('/configure/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
const cookieOf = response => response.headers.get('set-cookie').split(';')[0];

test('status requires a Configure session and shares the public health snapshot without secrets', async t => {
  const now = Date.now();
  t.mock.method(addon.sourceHealth, 'now', () => now);
  addon.sourceHealth.recordFailure({ provider: 'icarus', url: 'https://blocked.example/video?token=secret-media', error: 'denied' });
  for (const stripped of [false, true]) {
    const request = await serve(t, { prefix: PREFIX, stripped });
    const denied = await request('/configure/api/status');
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.ok((await denied.json()).error);
    const cookie = cookieOf(await login(request));
    const response = await request('/configure/api/status', { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    const publicHealth = await (await request('/health/sources')).json();
    assert.deepEqual(body, publicHealth);
    assert.ok(body.providers.length);
    assert.ok(body.hosts.some(h => h.name === 'blocked.example'));
    assert.ok(body.playback.window.selections);
    assert.ok(body.playback.fallbackCap);
    assert.ok(body.persistence.lastLoad);
    assert.ok(body.discovery);
    assert.doesNotMatch(JSON.stringify(body), /https?:|token|secret|installKey|signedUrl|page-password/i);
  }
});

test('authenticated Configure has a corner status pill with a closed popover next to logout', async t => {
  const request = await serve(t);
  const cookie = cookieOf(await login(request));
  const html = await (await request('/configure', { headers: { Cookie: cookie } })).text();
  const header = html.match(/<header>[\s\S]*?<\/header>/)[0];
  assert.match(header, /class="corner"[\s\S]*id="statusPill"[\s\S]*class="logout"[^>]*>Log out<\/a>/);
  assert.match(header, /<div class="pop" id="statusPop"[^>]*\bhidden\b/);
  assert.match(header, /aria-expanded="false"/);
  assert.doesNotMatch(html, /\u2014/);
});

test('landing and configure variants render an accessible login without a Basic Auth challenge', async t => {
  const request = await serve(t);
  for (const path of ['/', '/configure', '/configure/', '/%7B%22audio%22%3A%22dub%22%7D/configure', '/CONFIGURE']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('www-authenticate'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const html = await response.text();
    assert.match(html, /autocomplete="username"/);
    assert.match(html, /autocomplete="current-password"/);
    assert.match(html, /method="post"/i);
    assert.doesNotMatch(html, /id="options"|id="previewForm"|\u2014/);
  }
});

test('unset configure password leaves the page and preview APIs open', async t => {
  t.mock.method(addon, 'get', async () => ({ metas: [] }));
  const request = await serve(t, { password: '' });
  assert.match(await (await request('/configure')).text(), /id="options"/);
  assert.equal((await request('/configure/api/catalog/anime/miruro_search/search=x.json')).status, 200);
  assert.equal((await login(request)).status, 303);
  assert.equal((await login(request)).headers.get('set-cookie'), null);
});

test('environment configure credentials use the default username', async t => {
  const app = createApp();
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/configure/login`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'miruro', password: 'page-password' })
  });
  assert.equal(response.status, 303);
  assert.match(response.headers.get('set-cookie'), /Path=\/miruro\/token\//);
});

test('JSON login sets a 30-day HttpOnly Lax cookie and opens Configure', async t => {
  const request = await serve(t);
  const response = await login(request);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/configure');
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /Max-Age=2592000/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.doesNotMatch(cookie, /Secure|page-password/);
  const page = await request('/configure', { headers: { Cookie: cookieOf(response) } });
  assert.match(await page.text(), /id="options"/);
});

test('form login accepts a configured username and rejects either wrong credential', async t => {
  const request = await serve(t, { username: 'owner' });
  for (const body of [{ username: 'wrong', password: 'page-password' }, { username: 'owner', password: 'wrong' }, { username: ['owner'], password: 'page-password' }]) {
    const response = await login(request, body);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match((await response.json()).error, /username or password/i);
  }
  const wrong = await request('/configure/login', { method: 'POST', body: new URLSearchParams({ username: 'owner', password: 'wrong' }) });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /role="alert"/);
  const response = await request('/configure/login', { method: 'POST', body: new URLSearchParams({ username: 'owner', password: 'page-password' }) });
  assert.equal(response.status, 303);
});

test('prefixed login, logout, cookie scope and redirects survive both stripped and mounted prefixes', async t => {
  for (const stripped of [false, true]) {
    const request = await serve(t, { prefix: PREFIX, stripped });
    // Behind a prefix-stripping proxy, redirects are absolute so the proxy
    // can't add the prefix a second time.
    const origin = stripped ? 'https://addon.example' : '';
    assert.match(await (await request('/configure')).text(), /action="\/miruro\/token\/configure\/login"/);
    const response = await login(request, undefined, { 'X-Forwarded-Proto': 'https' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), origin + PREFIX + '/configure');
    assert.match(response.headers.get('set-cookie'), /Path=\/miruro\/token\//);
    assert.match(response.headers.get('set-cookie'), /; Secure/);
    const page = await request('/configure', { headers: { Cookie: cookieOf(response) } });
    assert.match(await page.text(), /href="\/miruro\/token\/configure\/logout"/);
    const logout = await request('/configure/logout', { headers: { Cookie: cookieOf(response), 'X-Forwarded-Proto': 'https' } });
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get('location'), origin + PREFIX + '/configure');
    assert.match(logout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
    assert.match(logout.headers.get('set-cookie'), /Path=\/miruro\/token\//);
  }
});

test('logging in preserves an existing install configuration without allowing external redirects', async t => {
  const request = await serve(t, { prefix: PREFIX, stripped: true });
  const configure = '/%7B%22audio%22%3A%22dub%22%7D/configure';
  const html = await (await request(configure)).text();
  assert.match(html, /name="returnTo" value="\/%7B%22audio%22%3A%22dub%22%7D\/configure"/);
  const response = await request('/configure/login', { method: 'POST', body: new URLSearchParams({ username: 'miruro', password: 'page-password', returnTo: configure }) });
  assert.equal(response.headers.get('location'), 'https://addon.example' + PREFIX + configure);
  for (const returnTo of ['//evil.example/configure', '/\\evil.example/configure', 'https://evil.example/configure']) {
    const response = await login(request, { username: 'miruro', password: 'page-password', returnTo });
    assert.equal(response.headers.get('location'), 'https://addon.example' + PREFIX + '/configure');
  }
});

test('tampered, malformed and expired cookies cannot open Configure', async t => {
  const request = await serve(t);
  const response = await login(request);
  const cookie = cookieOf(response);
  const now = Date.now();
  for (const invalid of [cookie + 'x', cookie.split('=')[0] + '=garbage', cookie.split('=')[0] + '=%ZZ']) {
    assert.match(await (await request('/configure', { headers: { Cookie: invalid } })).text(), /autocomplete="username"/);
  }
  t.mock.method(Date, 'now', () => now + 30 * 24 * 60 * 60 * 1000 + 1000);
  assert.match(await (await request('/configure', { headers: { Cookie: cookie } })).text(), /autocomplete="username"/);
});

test('changing the configure password invalidates existing sessions', async t => {
  const first = await serve(t);
  const cookie = cookieOf(await login(first));
  const changed = await serve(t, { password: 'new-password' });
  assert.match(await (await changed('/configure', { headers: { Cookie: cookie } })).text(), /autocomplete="username"/);
  assert.equal((await login(changed, { username: 'miruro', password: 'new-password' })).status, 303);
});

test('five login attempts per 15 minutes, including successes, use the existing Cloudflare client identity', async t => {
  const request = await serve(t);
  const headers = { Host: 'addon.example', 'CF-Connecting-IP': '203.0.113.10' };
  for (let i = 0; i < 5; i++) assert.equal((await login(request, undefined, headers)).status, 303);
  const blocked = await login(request, undefined, headers);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await login(request, undefined, { ...headers, 'CF-Connecting-IP': '203.0.113.11' })).status, 303);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 15 * 60 * 1000 + 1);
  assert.equal((await login(request, undefined, headers)).status, 303);
});

test('untrusted hosts cannot evade login limits with forged Cloudflare IPs', async t => {
  const request = await serve(t);
  for (let i = 0; i < 6; i++) {
    const response = await login(request, { username: 'miruro', password: 'wrong' }, { Host: 'untrusted.example', 'CF-Connecting-IP': `203.0.113.${i}` });
    assert.equal(response.status, i === 5 ? 429 : 401);
  }
});

test('configure sessions do not replace ADDON_PASSWORD install keys', async t => {
  const saved = addon.access;
  const { createAccess } = require('../lib/middleware/access');
  addon.access = createAccess({ password: 'addon-password', secret: addon.hlsProxy.secret });
  let request;
  try { request = await serve(t); } finally { addon.access = saved; }
  const cookie = cookieOf(await login(request));
  assert.equal((await request('/manifest.json', { headers: { Cookie: cookie } })).status, 401);
  const unlock = await request('/unlock', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'addon-password' }) });
  const { key } = await unlock.json();
  assert.ok(key);
  assert.equal((await request('/' + encodeURIComponent(JSON.stringify({ key })) + '/manifest.json')).status, 200);
});

test('Configure APIs require a session and return no-store 401 JSON', async t => {
  const request = await serve(t);
  for (const path of ['/configure/api/catalog/anime/miruro_search/search=x.json', '/configure/api/meta/anime/x.json', '/configure/api/stream/anime/x:1.json', '/configure/api/%7B%22audio%22%3A%22dub%22%7D/stream/anime/x:1.json', '/unlock']) {
    const response = await request(path, path === '/unlock' ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } : {});
    assert.equal(response.status, 401, path);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok((await response.json()).error);
  }
});

test('authenticated preview uses the SDK handlers while every addon resource stays public', async t => {
  // Only replace upstream work. Keep real SDK routing, auth, manifests and play/HLS signing.
  t.mock.method(addon, 'get', async resource => ({
    [({ catalog: 'metas', meta: 'meta', stream: 'streams', subtitles: 'subtitles' })[resource]]: resource === 'meta' ? { id: 'x' } : [],
    cacheMaxAge: 3600, staleRevalidate: 7200, staleError: 86400
  }));
  t.mock.method(addon.playbackService, '_select', async () => ({ source: { headers: {} }, text: '#EXTM3U\n#EXTINF:6,\nseg.ts\n', finalUrl: 'https://cdn.example/index.m3u8' }));
  t.mock.method(addon.hlsProxy, 'fetchUpstream', async () => ({ res: new Response('#EXTM3U\n#EXTINF:6,\nseg.ts\n', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } }), url: 'https://cdn.example/index.m3u8' }));
  const request = await serve(t, { prefix: PREFIX, stripped: true });
  const cookie = cookieOf(await login(request));
  for (const resource of ['catalog/anime/miruro_search/search=x.json', 'meta/anime/x.json', 'stream/anime/x:1.json', 'subtitles/anime/x:1.json']) {
    for (const prefix of ['', '/%7B%22audio%22%3A%22dub%22%7D']) {
      assert.equal((await request(prefix + '/' + resource)).status, 200, resource);
      const preview = await request('/configure/api' + prefix + '/' + resource, { headers: { Cookie: cookie } });
      assert.equal(preview.status, 200, resource);
      assert.equal(preview.headers.get('cache-control'), 'no-store');
    }
  }
  const playToken = addon.playbackService.playToken({ id: 'x', episode: 1, option: 'original' });
  const hlsUrl = addon.hlsProxy.proxyUrl('https://cdn.example/index.m3u8', {}, undefined, 'playlist');
  for (const path of ['/manifest.json', '/%7B%22audio%22%3A%22dub%22%7D/manifest.json', '/health', '/health/sources', `/play/${playToken}/index.m3u8`, new URL(hlsUrl).pathname.replace(PREFIX, '')]) {
    assert.equal((await request(path)).status, 200, path);
  }
});

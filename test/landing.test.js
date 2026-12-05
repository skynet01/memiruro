const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const landingHtml = require('../lib/templates/landing_template');
const { CATALOGS } = require('../lib/constants');

const manifest = { name: 'Miruro', version: '1.1.0', description: 'd', logo: 'https://x/logo.png', catalogs: [] };

function runPage(pathname, { audio = 'all', route, shelves, routes = { server: true, defaultRoute: 'server' } } = {}) {
  const html = landingHtml(manifest, { catalogs: CATALOGS, routes });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script); // parses
  const defaultRoute = html.match(/var DEFAULT_ROUTE = "(\w+)"/)[1];
  const els = {};
  const el = id => (els[id] = els[id] || { value: id === 'audio' ? audio : '', textContent: '', href: '', addEventListener() {} });
  const routeInputs = ['server', 'cloudflare', 'direct'].map(v => ({ value: v, checked: v === (route || defaultRoute), addEventListener() {} }));
  const defaultsOn = CATALOGS.filter(c => c.defaultOn).map(c => c.key);
  const shelfInputs = CATALOGS.map(c => ({ value: c.key, checked: (shelves || defaultsOn).includes(c.key), addEventListener() {} }));
  vm.runInNewContext(script, {
    location: { pathname, origin: 'https://ai.example.com' },
    document: {
      getElementById: el,
      querySelectorAll: sel => (sel.includes('route') ? routeInputs : sel.includes('shelf') ? shelfInputs : [])
    },
    navigator: { clipboard: { writeText: async () => {} } },
    encodeURIComponent, JSON, setTimeout
  });
  return { els, html };
}

test('default choices give a plain manifest URL behind a path prefix', () => {
  assert.strictEqual(runPage('/miruro/tok/configure').els.url.textContent, 'https://ai.example.com/miruro/tok/manifest.json');
  assert.strictEqual(runPage('/miruro/tok/%7B%22audio%22%3A%22dub%22%7D/configure').els.url.textContent, 'https://ai.example.com/miruro/tok/manifest.json');
  assert.strictEqual(runPage('/configure').els.install.href, 'stremio://ai.example.com/manifest.json');
});

test('non-default choices are encoded into the install URL', () => {
  const url = runPage('/miruro/tok/configure', { audio: 'dub', route: 'direct', shelves: ['trending', 'updated'] }).els.url.textContent;
  const cfg = JSON.parse(decodeURIComponent(url.split('/miruro/tok/')[1].replace('/manifest.json', '')));
  assert.deepStrictEqual(cfg, { audio: 'dub', route: 'direct', shelves: 'trending,updated' });
});

test('the server route is hidden when no direct server URL is configured', () => {
  const { html } = runPage('/configure', { routes: { server: false, defaultRoute: 'cloudflare' }, route: 'cloudflare' });
  assert.ok(!html.includes('value="server"'));
  assert.match(html, /var DEFAULT_ROUTE = "cloudflare"/);
});

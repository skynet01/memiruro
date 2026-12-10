const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const landingHtml = require('../lib/templates/landing_template');
const { CATALOGS } = require('../lib/constants');

const manifest = { name: 'Miruro', version: '1.1.0', description: 'd', logo: 'https://x/logo.png', catalogs: [] };

function runPage(pathname, { audio = 'all', route, shelves, preview = false, statusResponse, routes = { server: true, defaultRoute: 'direct' } } = {}) {
  const html = landingHtml(manifest, { catalogs: CATALOGS, routes });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script); // parses
  const defaultRoute = html.match(/var DEFAULT_ROUTE = "(\w+)"/)[1];
  const els = {};
  const initial = { audio, quality: 'auto', subs: 'playlist', skip: 'off' };
  const node = () => ({ children: [], ownText: '', style: {}, attrs: {}, className: '',
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(' '); },
    set textContent(value) { this.ownText = String(value); this.children = []; },
    set innerHTML(value) { this.ownText = String(value).replace(/<[^>]+>/g, ''); this.children = []; },
    appendChild(child) { this.children.push(child); },
    classList: { add() {}, remove() {} },
    setAttribute(name, value) { this.attrs[name] = value; },
    contains(other) { return other === this; },
    focus() {},
    events: {}, handlers: {},
    // Like the DOM: every listener runs; events[name] calls them all.
    addEventListener(name, callback) {
      (this.handlers[name] = this.handlers[name] || []).push(callback);
      const all = this.handlers[name];
      this.events[name] = (...args) => { let out; for (const fn of all) out = fn(...args); return out; };
    }
  });
  const el = id => (els[id] = els[id] || Object.assign(node(), { value: initial[id] || '', href: '', hidden: false }));
  const fetched = [];
  if (preview) ['previewQuery', 'previewResults', 'previewStreams'].forEach(el);
  const routeInputs = ['direct', 'server', 'cloudflare'].map(v => ({ value: v, checked: v === (route || defaultRoute), addEventListener() {} }));
  const defaultsOn = CATALOGS.filter(c => c.defaultOn).map(c => c.key);
  const shelfInputs = CATALOGS.map(c => ({ value: c.key, checked: (shelves || defaultsOn).includes(c.key), addEventListener() {} }));
  vm.runInNewContext(script, {
    location: { pathname, origin: 'https://ai.example.com' },
    document: {
      getElementById: id => (id === 'entries' || (id === 'previewForm' && !preview) ? null : el(id)),
      querySelectorAll: sel => (sel.includes('route') ? routeInputs : sel.includes('shelf') ? shelfInputs : Object.values(els)),
      createElement: node,
      addEventListener() {}
    },
    setInterval: () => 0, clearInterval() {}, clearTimeout() {},
    navigator: { clipboard: { writeText: async () => {} } },
    encodeURIComponent, decodeURIComponent, JSON, setTimeout,
    fetch: async url => { fetched.push(url); return { ok: !!statusResponse, json: async () => statusResponse || {} }; }
  });
  return { els, html, fetched };
}

test('default choices give a plain manifest URL behind a path prefix', () => {
  assert.strictEqual(runPage('/miruro/tok/configure').els.url.textContent, 'https://ai.example.com/miruro/tok/manifest.json');
  // Reconfiguring keeps the existing install's choices.
  assert.strictEqual(runPage('/miruro/tok/%7B%22audio%22%3A%22dub%22%7D/configure').els.url.textContent,
    'https://ai.example.com/miruro/tok/' + encodeURIComponent('{"audio":"dub"}') + '/manifest.json');
  assert.strictEqual(runPage('/configure').els.install.href, 'stremio://ai.example.com/manifest.json');
});

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('status loads once for the pill and again on refresh, without install configuration in its URL', async () => {
  const { els, fetched } = runPage('/miruro/tok/%7B%22key%22%3A%22install-secret%22%7D/configure', {
    statusResponse: { providers: [], hosts: [] }
  });
  await settle();
  assert.deepStrictEqual(fetched, ['https://ai.example.com/miruro/tok/configure/api/status']);
  assert.strictEqual(els.statusPop.hidden, false, 'the stub starts visible; the real popover starts hidden');
  await els.statusRefresh.events.click();
  assert.strictEqual(fetched.length, 2);
  assert.strictEqual(els.statusLabel.textContent, 'All good');
});

test('status pill and popover summarize providers, hosts and plays at a glance', async () => {
  const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
  const { els } = runPage('/configure', { statusResponse: {
    excluded: ['kickassanime'],
    providers: [
      { name: 'icarus', samples: 4, score: 0.9, startMs: 600, lastOkAt: ago(240) },
      { name: 'anikoto', samples: 3, score: 0.2, startMs: null, benchedForSeconds: 180, lastFailAt: ago(60), lastFailure: 'denied' },
      { name: 'kickassanime', samples: 2, score: 0.5, benchedForSeconds: 300 }
    ],
    hosts: [{ name: 'a.example', benchedForSeconds: 0 }, { name: 'b.example', benchedForSeconds: 60 }],
    discovery: { lastRun: { at: ago(3 * 3600) } },
    idIndex: { loadedAt: ago(7200), counts: { anilist: 20994 }, unmapped: { tt: 2 } },
    playback: { window: { selections: { ok: 8, failed: 2 }, api: { ok: 10, timeouts: 1 } },
      fallbackCap: { bytes: 1073741824, limitBytes: 214748364800, hit: false } }
  } });
  await settle();
  // The switched-off provider doesn't count as down.
  assert.strictEqual(els.statusLabel.textContent, '1 provider down');
  assert.strictEqual(els.statusDot.className, 'dot warn');
  const rows = els.srcs.textContent;
  assert.match(rows, /icarus/); assert.match(rows, /0\.6 s/);
  assert.match(rows, /anikoto/); assert.match(rows, /down/);
  assert.match(rows, /kickassanime/); assert.match(rows, /off/);
  const facts = els.facts.textContent;
  assert.match(facts, /8 plays this hour, 2 failed/);
  assert.match(facts, /Miruro API 1 errors/);
  assert.match(facts, /1 video hosts up, 1 benched/);
  assert.match(facts, /1 of 200 GiB today/);
  assert.match(facts, /Daily source check 3 h ago/);
  assert.match(facts, /Show index 20,994 titles, updated 2 h ago, 2 unmatched requests/);
});

test('status fetch errors show a short message and allow retry', async () => {
  const { els, fetched } = runPage('/configure');
  await settle();
  assert.strictEqual(els.statusLabel.textContent, 'Status unavailable');
  assert.strictEqual(els.popTitle.textContent, 'Could not load status');
  await els.statusRefresh.events.click();
  assert.strictEqual(fetched.length, 2);
});

test('non-default choices are encoded into the install URL', () => {
  const url = runPage('/miruro/tok/configure', { audio: 'dub', route: 'cloudflare', shelves: ['trending', 'updated'] }).els.url.textContent;
  const cfg = JSON.parse(decodeURIComponent(url.split('/miruro/tok/')[1].replace('/manifest.json', '')));
  assert.deepStrictEqual(cfg, { audio: 'dub', route: 'cloudflare', shelves: 'trending,updated' });
});

test('the server route is hidden when no direct server URL is configured', () => {
  const { html } = runPage('/configure', { routes: { server: false, defaultRoute: 'cloudflare' }, route: 'cloudflare' });
  assert.ok(!html.includes('value="server"'));
  assert.match(html, /var DEFAULT_ROUTE = "cloudflare"/);
});

test('locked page hides options until unlocked', () => {
  const html = landingHtml(manifest, { catalogs: CATALOGS, routes: { server: true, defaultRoute: 'direct' }, locked: true });
  assert.match(html, /<form id="lock">/);
  assert.match(html, /<div id="options" hidden>/);
  assert.match(html, /var LOCKED = true/);
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
});

test('quality, subtitles and templates go into the URL only when changed', () => {
  const { els } = runPage('/miruro/tok/%7B%22quality%22%3A%22720%22%2C%22name%22%3A%22%7Baddon%7D%20%7Bresolution%7D%22%7D/configure');
  const cfg = JSON.parse(decodeURIComponent(els.url.textContent.split('/miruro/tok/')[1].replace('/manifest.json', '')));
  assert.deepStrictEqual(cfg, { quality: '720', name: '{addon} {resolution}' });
  assert.strictEqual(runPage('/configure').els.url.textContent, 'https://ai.example.com/manifest.json', 'defaults stay plain');
});

test('a slash in a template never reaches the URL as a path separator or %2F', () => {
  const encoded = encodeURIComponent(JSON.stringify({ name: '{option} / {resolution}' }));
  const { els } = runPage('/miruro/tok/' + encoded + '/configure');
  const segment = els.url.textContent.split('/miruro/tok/')[1].replace('/manifest.json', '');
  assert.ok(!segment.includes('/') && !/%2F/i.test(segment), segment);
  assert.deepStrictEqual(JSON.parse(decodeURIComponent(segment)), { name: '{option} / {resolution}' });
});

test('subtitle override and auto-skip survive reconfiguration behind a prefix', () => {
  const config = { subs: 'both', skip: 'intro+outro' };
  const prefix = '/miruro/example';
  const encoded = encodeURIComponent(JSON.stringify(config));
  const { els } = runPage(prefix + '/' + encoded + '/configure');
  assert.strictEqual(els.url.textContent, 'https://ai.example.com' + prefix + '/' + encoded + '/manifest.json');
});

test('subtitle languages restore and omit defaults or invalid input from install URLs', () => {
  for (const value of [['pl', 'es'], 'all', 'pl,es']) {
    const encoded = encodeURIComponent(JSON.stringify({ sublangs: value }));
    const { els } = runPage('/miruro/tok/' + encoded + '/configure');
    const config = JSON.parse(decodeURIComponent(els.url.textContent.split('/miruro/tok/')[1].replace('/manifest.json', '')));
    assert.deepStrictEqual(config.sublangs, value === 'all' ? 'all' : ['pl', 'es']);
    assert.strictEqual(els.sublangs.value, value === 'all' ? 'all' : 'pl, es');
  }
  for (const sublangs of [['en', 'es'], '', ['xx']]) {
    const { els } = runPage('/' + encodeURIComponent(JSON.stringify({ sublangs })) + '/configure');
    assert.strictEqual(els.url.textContent, 'https://ai.example.com/manifest.json');
  }
  const { els, html } = runPage('/configure');
  assert.strictEqual(els.sublangs.value, 'en, es');
  assert.match(html, /<label[^>]*for="sublangs"/);
});

test('edited subtitle languages update the install link and the preview request', () => {
  const { els, fetched } = runPage('/miruro/tok/configure', { preview: true });
  els.sublangs.value = ' ES, xx, en, es ';
  els.sublangs.events.input();
  const prefix = 'https://ai.example.com/miruro/tok/' + encodeURIComponent(JSON.stringify({ sublangs: ['es', 'en'] }));
  assert.strictEqual(els.url.textContent, prefix + '/manifest.json');
  els.previewQuery.value = 'Frieren';
  els.previewForm.events.submit({ preventDefault() {} });
  assert.deepStrictEqual(fetched.filter(url => !url.endsWith('/configure/api/status')), ['https://ai.example.com/miruro/tok/configure/api/' + encodeURIComponent(JSON.stringify({ sublangs: ['es', 'en'] })) + '/catalog/anime/miruro_search/search=Frieren.json']);
  els.sublangs.value = 'all';
  els.sublangs.events.input();
  assert.match(decodeURIComponent(els.url.textContent), /"sublangs":"all"/);
});

test('configure page offers a Trellis URL only when INTERNAL_URL is configured', () => {
  const landingHtml = require('../lib/templates/landing_template');
  const manifest = { name: 'Miruro', version: '1', description: 'd', catalogs: [] };
  const withInternal = landingHtml(manifest, { internalUrl: 'http://miruro-addon:61328' });
  assert.match(withInternal, /id="copyInternal"/);
  assert.match(withInternal, /var internalBase = "http:\/\/miruro-addon:61328";/);
  const without = landingHtml(manifest, {});
  assert.doesNotMatch(without, /id="copyInternal"/);
  assert.match(without, /var internalBase = "";/);
});

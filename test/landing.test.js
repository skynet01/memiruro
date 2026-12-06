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
  const node = () => ({ children: [], ownText: '',
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(' '); },
    set textContent(value) { this.ownText = String(value); this.children = []; },
    appendChild(child) { this.children.push(child); },
    events: {}, addEventListener(name, callback) { this.events[name] = callback; }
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
      createElement: node
    },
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

test('status loads only on opening or refresh, without install configuration in its URL', async () => {
  const { els, fetched } = runPage('/miruro/tok/%7B%22key%22%3A%22install-secret%22%7D/configure', {
    statusResponse: { providers: [], hosts: [] }
  });
  assert.deepStrictEqual(fetched, []);
  els.serverStatus.open = false;
  await els.serverStatus.events.toggle();
  assert.deepStrictEqual(fetched, []);
  els.serverStatus.open = true;
  await els.serverStatus.events.toggle();
  assert.deepStrictEqual(fetched, ['https://ai.example.com/miruro/tok/configure/api/status']);
  await els.statusRefresh.events.click();
  assert.strictEqual(fetched.length, 2);
  assert.match(els.statusContent.textContent, /No host data/);
});

test('status shows source states, recent hosts, relative checks and playback summaries', async () => {
  const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
  const { els } = runPage('/configure', { statusResponse: {
    providers: [
      { name: 'healthy', samples: 4, score: 0.9, startMs: 120, lastOkAt: ago(240) },
      { name: 'blocked', samples: 3, score: 0.2, startMs: null, benchedForSeconds: 180, lastFailAt: ago(60), lastFailure: 'denied' },
      { name: 'new', samples: 0, prior: true, score: 0.7999999999999999 }
    ],
    hosts: Array.from({ length: 12 }, (_, i) => ({ name: 'host' + i + '.example', samples: 1, lastOkAt: ago(600 - i * 10) })),
    discovery: { lastRun: { at: ago(300), titles: ['a', 'b'], changes: { promoted: ['healthy'], demoted: ['blocked'] } } },
    playback: { window: { startedAt: ago(900), selections: { ok: 8, failed: 2 }, paths: { direct: 4, fallback: 3, directNoProxy: 1 }, selectionMs: { p95: 250 }, api: { ok: 10, blocked: 2, timeouts: 1 } },
      fallbackCap: { day: '2026-12-06', bytes: 1073741824, limitBytes: 2147483648, hit: true } },
    persistence: { enabled: false }
  } });
  els.serverStatus.open = true;
  await els.serverStatus.events.toggle();
  const text = els.statusContent.textContent;
  for (const value of ['Up', 'Benched', '3 min left', 'Unknown', '0.9', '120 ms', '4 min ago', 'denied', '2 more', 'Promotions healthy', 'Demotions blocked', 'Titles probed 2', 'Plays OK 8', 'Plays failed 2', 'Direct 4', 'Fallback 3', 'directNoProxy 1', 'p95 selection 250 ms', 'Miruro API OK 10', 'Miruro API errors 3', 'Cap reached', '1 GiB / 2 GiB']) assert.ok(text.includes(value), value + ': ' + text);
  assert.ok(text.indexOf('host11.example') < text.indexOf('host10.example'));
  assert.ok(!text.includes('host0.example'));
  assert.ok(!text.includes('999999999'), 'scores are rounded for display');
  const nodes = node => [node, ...node.children.flatMap(nodes)];
  assert.ok(nodes(els.statusContent).some(n => n.title && n.dateTime && n.textContent === '4 min ago'));
});

test('status fetch errors leave a short message and allow retry', async () => {
  const { els, fetched } = runPage('/configure');
  els.serverStatus.open = true;
  await els.serverStatus.events.toggle();
  assert.match(els.statusMessage.textContent, /Could not load status/);
  assert.strictEqual(els.statusRefresh.disabled, false);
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
  assert.deepStrictEqual(fetched, ['https://ai.example.com/miruro/tok/configure/api/' + encodeURIComponent(JSON.stringify({ sublangs: ['es', 'en'] })) + '/catalog/anime/miruro_search/search=Frieren.json']);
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

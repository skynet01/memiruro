const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const landingHtml = require('../lib/templates/landing_template');

const manifest = { name: 'Miruro', version: '1.0.0', description: 'd', logo: 'https://x/logo.png', catalogs: [{ name: 'Miruro Trending' }] };

function runPage(pathname) {
  const html = landingHtml(manifest);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script); // parses
  const els = {};
  const el = id => (els[id] = els[id] || { value: 'all', textContent: '', href: '', addEventListener() {} });
  vm.runInNewContext(script, {
    location: { pathname, origin: 'https://ai.example.com' },
    document: { getElementById: el },
    navigator: { clipboard: { writeText: async () => {} } },
    encodeURIComponent, JSON, setTimeout
  });
  return els;
}

test('configure page builds manifest URLs behind a path prefix', () => {
  assert.strictEqual(runPage('/miruro/tok/configure').url.textContent, 'https://ai.example.com/miruro/tok/manifest.json');
  assert.strictEqual(runPage('/miruro/tok/').url.textContent, 'https://ai.example.com/miruro/tok/manifest.json');
  assert.strictEqual(runPage('/miruro/tok/%7B%22audio%22%3A%22dub%22%7D/configure').url.textContent, 'https://ai.example.com/miruro/tok/manifest.json');
  assert.strictEqual(runPage('/configure').install.href, 'stremio://ai.example.com/manifest.json');
});

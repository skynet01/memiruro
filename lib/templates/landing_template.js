/**
 * Landing / configure page. Builds install URLs from the page's own location,
 * so it works unchanged behind a reverse-proxy path prefix. Only non-default
 * choices go into the URL, so the default install URL stays plain.
 */

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

const ROUTE_TEXT = {
  direct: {
    title: 'Direct',
    body: 'Video goes straight from the source to your device, using the streaming server built into the Stremio apps for desktop, Android and Android TV. The addon only picks the fastest server when you press play. Apps without that streaming server (web, iOS) automatically fall back to the server route.'
  },
  server: {
    title: 'Through my server',
    body: 'All video goes through the addon server, which adds the headers the sources need. Works in every Stremio app, picks the fastest source when you press play and falls back automatically.'
  },
  cloudflare: {
    title: 'Through my server, via Cloudflare',
    body: 'Same as above, but the video also passes through Cloudflare. Use it if the direct server address is blocked on your network.'
  }
};

/**
 * @param {object} manifest
 * @param {object} opts - { catalogs, routes: { server: boolean, defaultRoute }, locked }
 */
const { DEFAULT_NAME, DEFAULT_DESCRIPTION, TAGS } = require('../transformers/stream_format');

module.exports = function landingHtml(manifest, { catalogs = [], routes = {}, locked = false } = {}) {
  const availableRoutes = ['direct', 'server', 'cloudflare'].filter(r => r !== 'server' || routes.server);
  const defaultRoute = availableRoutes.includes(routes.defaultRoute) ? routes.defaultRoute : availableRoutes[0];
  const defaults = catalogs.filter(c => c.defaultOn).map(c => c.key);

  const routeInputs = availableRoutes.map(r => `
      <label class="choice">
        <input type="radio" name="route" value="${r}"${r === defaultRoute ? ' checked' : ''}>
        <span><strong>${escapeHtml(ROUTE_TEXT[r].title)}</strong>${r === defaultRoute ? ' <em>default</em>' : ''}<br><small>${escapeHtml(ROUTE_TEXT[r].body)}</small></span>
      </label>`).join('');

  const shelfInputs = catalogs.map(c => `
      <label class="check">
        <input type="checkbox" name="shelf" value="${escapeHtml(c.key)}"${c.defaultOn ? ' checked' : ''}>
        <span>${escapeHtml(c.name.replace(/^Miruro /, ''))}</span>
      </label>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(manifest.name)} for Stremio</title>
<link rel="icon" href="${escapeHtml(manifest.logo)}">
<style>
  :root { color-scheme: dark; --bg: #0b0b0f; --card: #15151c; --line: #26262f; --text: #ececf1; --muted: #9a9aa8; --accent: #f1a143; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text);
         font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; padding: 24px; }
  main { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 28px; }
  header { display: flex; gap: 14px; align-items: center; margin-bottom: 12px; }
  header img { width: 52px; height: 52px; border-radius: 12px; }
  h1 { font-size: 20px; margin: 0; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 22px 0 10px; }
  .version { color: var(--muted); font-size: 13px; }
  p { color: var(--muted); margin: 0 0 6px; }
  select { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font: inherit; }
  .choice { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; margin-bottom: 8px; cursor: pointer; }
  .choice small { color: var(--muted); }
  .choice em { color: var(--accent); font-style: normal; font-size: 12px; }
  .choice input { margin-top: 4px; accent-color: var(--accent); }
  .shelves { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 12px; }
  .check { display: flex; gap: 8px; align-items: center; cursor: pointer; }
  .check input { accent-color: var(--accent); }
  .actions { display: grid; gap: 10px; margin-top: 22px; }
  a.button, button { display: block; text-align: center; padding: 11px 14px; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
  a.primary { background: var(--accent); color: #111; border: 0; }
  button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
  code { display: block; margin-top: 12px; padding: 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; font-size: 12px; word-break: break-all; color: var(--muted); }
  .warn { color: var(--accent); font-size: 13px; min-height: 1em; margin-top: 8px; }
  input[type=password] { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font: inherit; margin: 6px 0 10px; }
  [hidden] { display: none !important; }
  details { margin-top: 22px; border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
  summary { cursor: pointer; font-weight: 600; }
  .field { display: block; font-size: 13px; color: var(--muted); margin: 10px 0; }
  textarea { width: 100%; margin-top: 4px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; resize: vertical; }
  .tags { margin: 10px 0 0; padding-left: 18px; color: var(--muted); font-size: 12px; }
  .tags code { display: inline; padding: 0 4px; margin: 0; border: 0; font-size: 12px; color: var(--text); }
  button.small { display: inline-block; padding: 6px 10px; font-size: 13px; }
</style>
</head>
<body>
<main>
  <header>
    <img src="${escapeHtml(manifest.logo)}" alt="">
    <div><h1>${escapeHtml(manifest.name)}</h1><div class="version">v${escapeHtml(manifest.version)}</div></div>
  </header>
  <p>${escapeHtml(manifest.description)}</p>

  <form id="lock"${locked ? '' : ' hidden'}>
    <h2>Password</h2>
    <p>This instance is password protected.</p>
    <input id="password" type="password" autocomplete="current-password" placeholder="Password">
    <button class="secondary" type="submit">Unlock</button>
    <div class="warn" id="lockerr"></div>
  </form>

  <div id="options"${locked ? ' hidden' : ''}>
  <h2>Audio</h2>
  <select id="audio">
    <option value="all">Original and dub</option>
    <option value="sub">Original only (burned-in or selectable subtitles)</option>
    <option value="dub">Dub only</option>
  </select>

  <h2>Playback route</h2>
  ${routeInputs}

  <h2>Quality</h2>
  <select id="quality">
    <option value="auto">Auto (all qualities, the player adapts)</option>
    <option value="best">Best only</option>
    <option value="1080">Up to 1080p</option>
    <option value="720">Up to 720p</option>
    <option value="480">Up to 480p</option>
  </select>

  <h2>Subtitles</h2>
  <select id="subs">
    <option value="both">In Stremio and inside the stream (external players)</option>
    <option value="stremio">Stremio's subtitle menu only</option>
    <option value="playlist">Inside the stream only</option>
  </select>

  <h2>Shelves</h2>
  <div class="shelves">${shelfInputs}</div>
  <div class="warn" id="warn"></div>

  <details>
    <summary>Stream name and description</summary>
    <p>Templates for each stream entry. Use the tags below; a new line in the box is a new line in Stremio, and lines whose tags are empty are dropped.</p>
    <label class="field">Name<textarea id="tplName" rows="2"></textarea></label>
    <label class="field">Description<textarea id="tplDesc" rows="4"></textarea></label>
    <button class="secondary small" type="button" id="tplReset">Reset to defaults</button>
    <ul class="tags">${Object.entries(TAGS).map(([tag, help]) => `<li><code>{${escapeHtml(tag)}}</code> ${escapeHtml(help)}</li>`).join('')}</ul>
  </details>

  <div class="actions">
    <a id="install" class="button primary" href="#">Install in Stremio</a>
    <button id="copy" class="secondary" type="button">Copy manifest URL</button>
  </div>
  <code id="url"></code>
  </div>
</main>
<script>
  var DEFAULT_ROUTE = ${JSON.stringify(defaultRoute)};
  var DEFAULT_SHELVES = ${JSON.stringify(defaults)};
  var LOCKED = ${locked ? 'true' : 'false'};
  var DEFAULT_NAME = ${JSON.stringify(DEFAULT_NAME).replace(/</g, '\\u003c')};
  var DEFAULT_DESC = ${JSON.stringify(DEFAULT_DESCRIPTION).replace(/</g, '\\u003c')};
  var KEY = null;

  // Base = this page's path minus /configure and any /<config> segment.
  var parts = location.pathname.split('/').filter(function (p) { return p; });
  if (parts[parts.length - 1] === 'configure') parts.pop();
  var tail = parts[parts.length - 1] || '';
  var existing = null;
  if (tail.indexOf('%7B') === 0 || tail.indexOf('%7b') === 0 || tail.charAt(0) === '{') {
    try { existing = JSON.parse(decodeURIComponent(parts.pop())); } catch (e) { existing = null; }
  }
  var path = parts.length ? '/' + parts.join('/') : '';
  var base = location.origin + path;

  var audio = document.getElementById('audio');
  var quality = document.getElementById('quality');
  var subs = document.getElementById('subs');
  var tplName = document.getElementById('tplName');
  var tplDesc = document.getElementById('tplDesc');
  tplName.value = DEFAULT_NAME;
  tplDesc.value = DEFAULT_DESC;
  function checked(name) {
    var out = [];
    var inputs = document.querySelectorAll('input[name="' + name + '"]');
    for (var i = 0; i < inputs.length; i++) if (inputs[i].checked) out.push(inputs[i].value);
    return out;
  }
  function config() {
    var cfg = {};
    if (KEY) cfg.key = KEY;
    if (audio.value !== 'all') cfg.audio = audio.value;
    var route = checked('route')[0] || DEFAULT_ROUTE;
    if (route !== DEFAULT_ROUTE) cfg.route = route;
    var shelves = checked('shelf');
    if (shelves.length && shelves.join(',') !== DEFAULT_SHELVES.join(',')) cfg.shelves = shelves.join(',');
    if (quality.value !== 'auto') cfg.quality = quality.value;
    if (subs.value !== 'both') cfg.subs = subs.value;
    if (tplName.value.trim() && tplName.value !== DEFAULT_NAME) cfg.name = tplName.value;
    if (tplDesc.value.trim() && tplDesc.value !== DEFAULT_DESC) cfg.desc = tplDesc.value;
    return cfg;
  }
  function manifestUrl() {
    var cfg = config();
    var prefix = Object.keys(cfg).length ? '/' + encodeURIComponent(JSON.stringify(cfg)) : '';
    return base + prefix + '/manifest.json';
  }
  function render() {
    var url = manifestUrl();
    document.getElementById('url').textContent = url;
    document.getElementById('install').href = 'stremio:' + url.slice(url.indexOf('//'));
    document.getElementById('warn').textContent = checked('shelf').length ? '' : 'No shelves selected: the default shelves will be installed.';
  }
  // Reconfiguring an existing install: start from its choices.
  if (existing && typeof existing === 'object') {
    if (existing.audio) audio.value = existing.audio;
    var setChecked = function (name, values) {
      var inputs = document.querySelectorAll('input[name="' + name + '"]');
      for (var i = 0; i < inputs.length; i++) inputs[i].checked = values.indexOf(inputs[i].value) !== -1;
    };
    if (existing.route) setChecked('route', [existing.route]);
    if (typeof existing.shelves === 'string') setChecked('shelf', existing.shelves.split(','));
    if (existing.quality) quality.value = existing.quality;
    if (existing.subs) subs.value = existing.subs;
    if (typeof existing.name === 'string') tplName.value = existing.name;
    if (typeof existing.desc === 'string') tplDesc.value = existing.desc;
  }
  document.getElementById('tplReset').addEventListener('click', function () {
    tplName.value = DEFAULT_NAME;
    tplDesc.value = DEFAULT_DESC;
    render();
  });

  function unlock(body) {
    return fetch(base + '/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); });
  }
  function opened(key) {
    KEY = key;
    document.getElementById('lock').hidden = true;
    document.getElementById('options').hidden = false;
    render();
  }
  if (LOCKED) {
    document.getElementById('lock').addEventListener('submit', function (e) {
      e.preventDefault();
      unlock({ password: document.getElementById('password').value }).then(function (r) {
        if (r.ok && r.body.key) opened(r.body.key);
        else document.getElementById('lockerr').textContent = (r.body && r.body.error) || 'Wrong password.';
      });
    });
    if (existing && existing.key) unlock({ key: existing.key }).then(function (r) { if (r.ok && r.body.key) opened(r.body.key); });
  }

  var all = document.querySelectorAll('input, select, textarea');
  for (var i = 0; i < all.length; i++) {
    all[i].addEventListener('change', render);
    all[i].addEventListener('input', render);
  }
  document.getElementById('copy').addEventListener('click', function () {
    var btn = this;
    navigator.clipboard.writeText(manifestUrl()).then(function () {
      btn.textContent = 'Copied';
      setTimeout(function () { btn.textContent = 'Copy manifest URL'; }, 1500);
    });
  });
  render();
</script>
</body>
</html>`;
};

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
  server: {
    title: 'Through my server',
    body: 'Video goes through the addon server, which adds the headers the sources need. Works in every Stremio app, picks the fastest source when you press play and falls back automatically.'
  },
  cloudflare: {
    title: 'Through my server, via Cloudflare',
    body: 'Same as above, but the video also passes through Cloudflare. Use it if the direct server address is blocked on your network.'
  },
  direct: {
    title: 'Direct',
    body: 'Your device fetches the video itself, using the streaming server built into the Stremio apps for desktop, Android and Android TV. No video goes through the addon server. Not for the web or iOS apps. Sources are picked when the episode list opens, with backups listed below each option.'
  }
};

/**
 * @param {object} manifest
 * @param {object} opts - { catalogs, routes: { server: boolean, defaultRoute } }
 */
module.exports = function landingHtml(manifest, { catalogs = [], routes = {} } = {}) {
  const availableRoutes = ['server', 'cloudflare', 'direct'].filter(r => r !== 'server' || routes.server);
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
</style>
</head>
<body>
<main>
  <header>
    <img src="${escapeHtml(manifest.logo)}" alt="">
    <div><h1>${escapeHtml(manifest.name)}</h1><div class="version">v${escapeHtml(manifest.version)}</div></div>
  </header>
  <p>${escapeHtml(manifest.description)}</p>

  <h2>Audio</h2>
  <select id="audio">
    <option value="all">Original and dub</option>
    <option value="sub">Original only (burned-in or selectable subtitles)</option>
    <option value="dub">Dub only</option>
  </select>

  <h2>Playback route</h2>
  ${routeInputs}

  <h2>Shelves</h2>
  <div class="shelves">${shelfInputs}</div>
  <div class="warn" id="warn"></div>

  <div class="actions">
    <a id="install" class="button primary" href="#">Install in Stremio</a>
    <button id="copy" class="secondary" type="button">Copy manifest URL</button>
  </div>
  <code id="url"></code>
</main>
<script>
  var DEFAULT_ROUTE = ${JSON.stringify(defaultRoute)};
  var DEFAULT_SHELVES = ${JSON.stringify(defaults)};

  // Base = this page's path minus /configure and any /<config> segment.
  var parts = location.pathname.split('/').filter(function (p) { return p; });
  if (parts[parts.length - 1] === 'configure') parts.pop();
  var tail = parts[parts.length - 1] || '';
  if (tail.indexOf('%7B') === 0 || tail.indexOf('%7b') === 0 || tail.charAt(0) === '{') parts.pop();
  var path = parts.length ? '/' + parts.join('/') : '';
  var base = location.origin + path;

  var audio = document.getElementById('audio');
  function checked(name) {
    var out = [];
    var inputs = document.querySelectorAll('input[name="' + name + '"]');
    for (var i = 0; i < inputs.length; i++) if (inputs[i].checked) out.push(inputs[i].value);
    return out;
  }
  function config() {
    var cfg = {};
    if (audio.value !== 'all') cfg.audio = audio.value;
    var route = checked('route')[0] || DEFAULT_ROUTE;
    if (route !== DEFAULT_ROUTE) cfg.route = route;
    var shelves = checked('shelf');
    if (shelves.length && shelves.join(',') !== DEFAULT_SHELVES.join(',')) cfg.shelves = shelves.join(',');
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
  var all = document.querySelectorAll('input, select');
  for (var i = 0; i < all.length; i++) all[i].addEventListener('change', render);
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

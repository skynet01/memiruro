/**
 * Landing / configure page. Builds install URLs from the page's own location,
 * so it works unchanged behind a reverse-proxy path prefix.
 */

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

module.exports = function landingHtml(manifest) {
  const catalogs = manifest.catalogs.map(c => `<li>${escapeHtml(c.name.replace(/^Miruro /, ''))}</li>`).join('');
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
  main { width: 100%; max-width: 440px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 28px; }
  header { display: flex; gap: 14px; align-items: center; margin-bottom: 12px; }
  header img { width: 52px; height: 52px; border-radius: 12px; }
  h1 { font-size: 20px; margin: 0; }
  .version { color: var(--muted); font-size: 13px; }
  p { color: var(--muted); margin: 0 0 18px; }
  label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
  select { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font: inherit; margin-bottom: 18px; }
  .actions { display: grid; gap: 10px; }
  a.button, button { display: block; text-align: center; padding: 11px 14px; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
  a.primary { background: var(--accent); color: #111; border: 0; }
  button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
  code { display: block; margin-top: 12px; padding: 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; font-size: 12px; word-break: break-all; color: var(--muted); }
  ul { margin: 18px 0 0; padding-left: 18px; color: var(--muted); font-size: 13px; columns: 2; }
</style>
</head>
<body>
<main>
  <header>
    <img src="${escapeHtml(manifest.logo)}" alt="">
    <div><h1>${escapeHtml(manifest.name)}</h1><div class="version">v${escapeHtml(manifest.version)}</div></div>
  </header>
  <p>${escapeHtml(manifest.description)}</p>
  <label for="audio">Audio</label>
  <select id="audio">
    <option value="all">Sub and dub</option>
    <option value="sub">Sub only (hard and soft subs)</option>
    <option value="dub">Dub only</option>
  </select>
  <div class="actions">
    <a id="install" class="button primary" href="#">Install in Stremio</a>
    <button id="copy" class="secondary" type="button">Copy manifest URL</button>
  </div>
  <code id="url"></code>
  <ul>${catalogs}</ul>
</main>
<script>
  // Base = this page's path minus /configure and any /<config> segment.
  var parts = location.pathname.split('/').filter(function (p) { return p; });
  if (parts[parts.length - 1] === 'configure') parts.pop();
  var tail = parts[parts.length - 1] || '';
  if (tail.indexOf('%7B') === 0 || tail.indexOf('%7b') === 0 || tail.charAt(0) === '{') parts.pop();
  var path = parts.length ? '/' + parts.join('/') : '';
  var base = location.origin + path;
  var audio = document.getElementById('audio');
  function manifestUrl() {
    var prefix = audio.value === 'all' ? '' : '/' + encodeURIComponent(JSON.stringify({ audio: audio.value }));
    return base + prefix + '/manifest.json';
  }
  function render() {
    var url = manifestUrl();
    document.getElementById('url').textContent = url;
    document.getElementById('install').href = 'stremio:' + url.slice(url.indexOf('//'));
  }
  audio.addEventListener('change', render);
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

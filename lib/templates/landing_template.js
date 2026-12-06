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

function moveIcon(direction) {
  const path = direction === 'up' ? 'M7 10l5-5 5 5M12 5v14' : 'M7 14l5 5 5-5M12 5v14';
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

const ROUTE_TEXT = {
  direct: {
    title: 'Direct',
    body: 'Video goes straight to your device in Stremio on desktop, Android and Android TV. Web and iOS fall back to the server.'
  },
  server: {
    title: 'Through my server',
    body: 'The addon server relays video. Works in every Stremio app.'
  },
  cloudflare: {
    title: 'Through my server, via Cloudflare',
    body: 'Use this if your network blocks the addon server address.'
  }
};

/**
 * @param {object} manifest
 * @param {object} opts - { catalogs, routes: { server: boolean, defaultRoute }, locked }
 */
const { DEFAULT_NAME, DEFAULT_DESCRIPTION, TAGS } = require('../transformers/stream_format');
const { DEFAULT_SUBTITLE_LANGUAGES, SUBTITLE_LANGUAGES, parseSubtitleLanguages } = require('../constants');

module.exports = function landingHtml(manifest, { catalogs = [], routes = {}, locked = false, login = null, logoutUrl = null, internalUrl = null } = {}) {
  const availableRoutes = ['direct', 'server', 'cloudflare'].filter(r => r !== 'server' || routes.server);
  const defaultRoute = availableRoutes.includes(routes.defaultRoute) ? routes.defaultRoute : availableRoutes[0];
  const defaults = catalogs.filter(c => c.defaultOn).map(c => c.key);

  const routeInputs = availableRoutes.map(r => `
      <label class="choice">
        <input type="radio" name="route" value="${r}"${r === defaultRoute ? ' checked' : ''}>
        <span><strong>${escapeHtml(ROUTE_TEXT[r].title)}</strong><br><small>${escapeHtml(ROUTE_TEXT[r].body)}</small></span>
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
  :root {
    color-scheme: dark;
    --bg: #0b0b0f; --card: #15151c; --line: #30303b; --text: #ececf1; --muted: #b0b0be; --accent: #f1a143;
    accent-color: var(--accent);
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, sans-serif; padding: 32px 24px; }
  main { width: 100%; max-width: 1060px; margin: auto; }
  main:has(#options[hidden]), main:has(#login) { max-width: 440px; }
  header { display: grid; grid-template-columns: 48px minmax(0, 1fr) auto; gap: 14px; align-items: center; margin-bottom: 24px; }
  header img { width: 48px; height: 48px; border-radius: 12px; background: var(--accent); }
  h1 { font-size: 24px; letter-spacing: -.02em; line-height: 1.2; margin: 0; }
  header p { margin: 4px 0 0; }
  header > div { min-width: 0; overflow-wrap: anywhere; }
  .logout { align-self: start; color: var(--muted); font-size: 13px; padding: 8px 0 8px 8px; white-space: nowrap; text-decoration: none; }
  .logout:hover { color: var(--text); text-decoration: underline; text-underline-offset: 3px; }
  #login .field + .field { margin-top: 12px; }
  .version { font-size: 13px; font-weight: 400; color: var(--muted); margin-left: 6px; }
  h2, summary { font-size: 18px; font-weight: 650; line-height: 1.35; margin: 0 0 12px; }
  p { color: var(--muted); margin: 0 0 8px; }
  .layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 16px; align-items: start; }
  .settings, .sidebar { display: grid; gap: 16px; min-width: 0; }
  .sidebar { position: sticky; top: 16px; max-height: calc(100vh - 32px); grid-template-rows: minmax(0, 1fr) auto; }
  #previewBox { overflow: auto; }
  .panel { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 20px; min-width: 0; }
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  legend, .field { color: var(--muted); font-size: 13px; font-weight: 550; }
  legend { padding: 0; margin-bottom: 6px; }
  .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 16px; }
  .field { display: block; }
  .field select, .field textarea, .field input { margin-top: 4px; }
  .field small { display: block; margin-top: 4px; }
  select, input[type="text"], input[type="search"], input[type="password"], textarea {
    width: 100%; min-width: 0; padding: 8px 10px; min-height: 42px; border-radius: 8px;
    border: 1px solid var(--line); background: var(--bg); color: var(--text); font: inherit;
  }
  ::placeholder { color: var(--muted); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .choice { display: flex; gap: 8px; align-items: flex-start; padding: 8px 0; cursor: pointer; }
  .choice + .choice { border-top: 1px solid var(--line); }
  .choice small { display: block; color: var(--muted); font-size: 13px; }
  .choice input { margin-top: 5px; }
  .shelves { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px 12px; }
  .shelf-group { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); }
  .check { display: flex; gap: 8px; align-items: center; min-height: 36px; cursor: pointer; }
  .check input {
    appearance: none; flex: 0 0 auto; margin: 0; width: 16px; height: 16px;
    border: 1px solid var(--muted); border-radius: 4px; background: var(--bg);
  }
  .check input:checked {
    border-color: var(--accent); background: var(--accent) center / 14px 14px no-repeat
      url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2314100d' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m5 12 4 4L19 6'/%3E%3C/svg%3E");
  }
  @media (forced-colors: active) {
    .check input { appearance: auto; }
  }
  a.button, button { min-height: 40px; text-align: center; padding: 8px 12px; border-radius: 8px; font: inherit; font-weight: 650; cursor: pointer; text-decoration: none; }
  a.primary { display: block; background: var(--accent); color: #14100d; border: 1px solid var(--accent); }
  a.primary:hover { background: #ffb862; }
  button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
  button.secondary:hover, .move button:hover { background: #20202a; }
  .actions { display: grid; gap: 8px; }
  code { display: block; margin-top: 12px; padding: 8px 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; font-size: 12px; overflow-wrap: anywhere; color: var(--muted); }
  .warn { color: var(--accent); font-size: 13px; }
  .warn:not(:empty) { margin-top: 8px; }
  input[type="password"] { margin: 4px 0 12px; }
  [hidden] { display: none !important; }
  summary { cursor: pointer; margin: 0; }
  details[open] summary { margin-bottom: 12px; }
  details .field { margin-top: 8px; }
  textarea { font: 13px/1.4 ui-monospace, monospace; resize: vertical; color: var(--text); }
  .tags { margin: 12px 0 0; padding-left: 18px; color: var(--muted); font-size: 13px; }
  .tags code { display: inline; padding: 0; margin: 0; border: 0; background: none; color: var(--text); }
  #tplReset { margin-top: 8px; }
  #serverStatus { margin-top: 16px; }
  .status-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; margin-bottom: 16px; }
  .status-toolbar p { margin: 0; font-size: 13px; }
  #statusRefresh:disabled { opacity: .6; cursor: wait; }
  .status-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; }
  .status-section { min-width: 0; overflow-wrap: anywhere; }
  .status-section h3 { font-size: 16px; margin: 0 0 12px; }
  .status-sources { list-style: none; margin: 0; padding: 0; }
  .status-sources li { border-top: 1px solid var(--line); padding: 12px 0; }
  .status-source-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 4px 12px; }
  .status-source-heading h4 { margin: 0; font-size: 14px; }
  .status-state { color: var(--muted); font-size: 13px; }
  .status-state.benched { color: var(--accent); }
  .status-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px 12px; margin: 8px 0 0; font-size: 13px; font-variant-numeric: tabular-nums; }
  .status-metrics dt { color: var(--muted); }
  .status-metrics dd { margin: 2px 0 0; }
  .entries, .results { list-style: none; margin: 0; padding: 0; }
  .entries li { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding-block: 4px; }
  .entries li + li { border-top: 1px solid var(--line); }
  .move { display: flex; gap: 4px; }
  .move button { display: grid; place-items: center; background: transparent; color: var(--text); border: 1px solid var(--line); width: 40px; height: 40px; padding: 0; }
  .row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; margin: 12px 0; }
  .row:last-child { margin-bottom: 0; }
  .results li + li { border-top: 1px solid var(--line); }
  .result { display: flex; align-items: center; gap: 10px; width: 100%; background: transparent; border: 0; color: var(--text); padding: 6px 4px; text-align: left; overflow-wrap: anywhere; }
  .result:hover { background: var(--bg); }
  .result img { flex: 0 0 auto; width: 30px; height: 42px; object-fit: cover; border-radius: 4px; }
  #previewStreams:not(:empty) { margin-top: 12px; min-width: 0; overflow-wrap: anywhere; }
  .stream { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr); gap: 8px; padding: 8px 0; border-top: 1px solid var(--line); }
  .stream .n { font-weight: 650; white-space: pre-line; }
  .stream .d { white-space: pre-line; color: var(--muted); font-size: 13px; }
  @media (max-width: 780px) {
    .layout { grid-template-columns: minmax(0, 1fr); }
    .sidebar { position: static; max-height: none; grid-template-rows: auto; }
    #previewBox { overflow: visible; }
    .status-grid { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 420px) {
    body { padding: 24px 12px; }
    .panel { padding: 16px; }
    .fields { grid-template-columns: minmax(0, 1fr); }
    .stream { grid-template-columns: minmax(0, 1fr); }
    header { gap: 10px; }
    header > div { display: contents; }
    header img { grid-row: 1 / span 2; align-self: start; }
    header h1 { grid-column: 2; grid-row: 1; }
    header p { grid-column: 2 / -1; grid-row: 2; margin-top: 0; }
    .logout { grid-column: 3; grid-row: 1; }
    .status-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
</head>
<body>
<main>
  <header>
    <img src="${escapeHtml(manifest.logo)}" alt="">
    <div>
      <h1>${escapeHtml(manifest.name)} <span class="version">v${escapeHtml(manifest.version)}</span></h1>
      <p>${escapeHtml(manifest.description)}</p>
    </div>
    ${!login && logoutUrl ? `<a class="logout" href="${escapeHtml(logoutUrl)}">Log out</a>` : ''}
  </header>

  ${login ? `<form id="login" method="post" action="${escapeHtml(login.action)}">
    <input type="hidden" name="returnTo" value="${escapeHtml(login.returnTo)}">
    <section class="panel" aria-labelledby="login-title">
      <h2 id="login-title">Log in to Configure</h2>
      <label class="field" for="username">Username
        <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required>
      </label>
      <label class="field" for="login-password">Password
        <input id="login-password" name="password" type="password" autocomplete="current-password" required>
      </label>
      <button class="secondary" type="submit">Log in</button>
      ${login.error ? `<p class="warn" role="alert">${escapeHtml(login.error)}</p>` : ''}
    </section>
  </form>` : `
  <form id="lock"${locked ? '' : ' hidden'}>
    <section class="panel">
      <h2>Unlock Miruro</h2>
      <label class="field" for="password">Password</label>
      <input id="password" type="password" autocomplete="current-password" required>
      <button class="secondary" type="submit">Unlock</button>
      <div class="warn" id="lockerr" role="status"></div>
    </section>
  </form>

  <div id="options"${locked ? ' hidden' : ''}>
    <div class="layout">
      <div class="settings">
        <section class="panel" aria-labelledby="playback-title">
          <h2 id="playback-title">Playback</h2>
          <fieldset>
            <legend>Route</legend>
            ${routeInputs}
          </fieldset>
          <div class="fields">
            <label class="field" for="audio">Audio
              <select id="audio">
                <option value="all">Original and dub</option>
                <option value="sub">Original only</option>
                <option value="dub">Dub only</option>
              </select>
            </label>
            <label class="field" for="quality">Quality
              <select id="quality">
                <option value="auto">Auto</option>
                <option value="best">Best only</option>
                <option value="1080">Up to 1080p</option>
                <option value="720">Up to 720p</option>
                <option value="480">Up to 480p</option>
              </select>
            </label>
            <label class="field" for="subs">Subtitles
              <select id="subs" aria-describedby="subs-skip">
                <option value="playlist">Inside the stream</option>
                <option value="stremio">Stremio menu only</option>
                <option value="both">Both (may show duplicates)</option>
              </select>
              <small id="subs-skip" hidden>Auto-skip uses subtitles inside the stream.</small>
            </label>
            <label class="field" for="sublangs">Subtitle languages
              <input id="sublangs" type="text" value="en, es" placeholder="en, es" aria-describedby="sublangs-help" spellcheck="false" autocapitalize="none">
              <small id="sublangs-help">Language codes in order, up to 10. Use all for every language.</small>
            </label>
            <label class="field" for="skip">Auto-skip
              <select id="skip">
                <option value="off">Off</option>
                <option value="intro">Intro</option>
                <option value="intro+outro">Intro and outro</option>
              </select>
            </label>
          </div>
        </section>

        <section class="panel" aria-labelledby="entries-title">
          <h2 id="entries-title">Entries and shelves</h2>
          <fieldset>
            <legend>Stream entries</legend>
            <ul class="entries" id="entries">
              ${[['original', 'Original'], ['dub', 'Dub'], ['multi', 'Multi-audio']].map(([kind, title]) => `
                <li data-kind="${kind}">
                  <label class="check"><input type="checkbox"${kind === 'multi' ? '' : ' checked'}><span>${title}</span></label>
                  <span class="move">
                    <button type="button" class="up" aria-label="Move ${title} up">${moveIcon('up')}</button>
                    <button type="button" class="down" aria-label="Move ${title} down">${moveIcon('down')}</button>
                  </span>
                </li>`).join('')}
            </ul>
          </fieldset>
          <div class="shelf-group">
            <fieldset>
              <legend>Discover shelves</legend>
              <div class="shelves">${shelfInputs}</div>
              <div class="warn" id="warn" role="status"></div>
            </fieldset>
          </div>
        </section>

        <details class="panel">
          <summary>Stream labels</summary>
          <p>Use tags to add details to each entry. Empty lines disappear in Stremio.</p>
          <label class="field">Name<textarea id="tplName" rows="2"></textarea></label>
          <label class="field">Description<textarea id="tplDesc" rows="4"></textarea></label>
          <button class="secondary" type="button" id="tplReset">Reset labels</button>
          <ul class="tags">${Object.entries(TAGS).map(([tag, help]) => `<li><code>{${escapeHtml(tag)}}</code> ${escapeHtml(help)}</li>`).join('')}</ul>
        </details>
      </div>

      <div class="sidebar">
        <section class="panel" id="previewBox" aria-labelledby="preview-title">
          <h2 id="preview-title">Preview</h2>
          <p>Search a title and pick a result to preview its first episode with your settings.</p>
          <form id="previewForm" class="row">
            <input id="previewQuery" type="search" aria-label="Anime title" placeholder="e.g. Jujutsu Kaisen" required>
            <button class="secondary" type="submit">Search</button>
          </form>
          <ul class="results" id="previewResults" aria-label="Search results"></ul>
          <div id="previewStreams" role="status"></div>
        </section>

        <section class="panel" aria-labelledby="install-title">
          <h2 id="install-title">Install</h2>
          <div class="actions">
            <a id="install" class="button primary" href="#">Install in Stremio</a>
            <button id="copy" class="secondary" type="button">Copy manifest URL</button>${internalUrl ? `
            <button id="copyInternal" class="secondary" type="button">Copy Trellis URL</button>` : ''}
          </div>
          <code id="url"></code>${internalUrl ? `
          <small>Trellis and other containers on the Docker network:</small>
          <code id="internalUrl"></code>` : ''}
        </section>
      </div>
    </div>
    <details class="panel" id="serverStatus">
      <summary>Server status</summary>
      <div class="status-toolbar">
        <button class="secondary" id="statusRefresh" type="button">Refresh</button>
        <p id="statusMessage" role="status" aria-live="polite"></p>
      </div>
      <div id="statusContent" class="status-grid"></div>
    </details>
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
  var sublangs = document.getElementById('sublangs');
  var DEFAULT_SUBTITLE_LANGUAGES = ${JSON.stringify(DEFAULT_SUBTITLE_LANGUAGES)};
  var SUBTITLE_LANGUAGES = ${JSON.stringify(SUBTITLE_LANGUAGES)};
  var parseSubtitleLanguages = ${parseSubtitleLanguages.toString()};
  sublangs.value = DEFAULT_SUBTITLE_LANGUAGES.join(', ');
  var skip = document.getElementById('skip');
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
    if (subs.value !== 'playlist') cfg.subs = subs.value;
    var languages = parseSubtitleLanguages(sublangs.value);
    if (JSON.stringify(languages) !== JSON.stringify(DEFAULT_SUBTITLE_LANGUAGES)) cfg.sublangs = languages;
    if (skip.value !== 'off') cfg.skip = skip.value;
    if (tplName.value.trim() && tplName.value !== DEFAULT_NAME) cfg.name = tplName.value;
    if (tplDesc.value.trim() && tplDesc.value !== DEFAULT_DESC) cfg.desc = tplDesc.value;
    var order = typeof entryOrder === 'function' ? entryOrder() : [];
    if (order.length && order.join(',') !== 'original,dub') cfg.order = order.join(',');
    return cfg;
  }
  // A "/" in a template value would reach the app as %2F, which a reverse
  // proxy may decode into a path separator. Escape it inside the JSON instead.
  var SLASH = String.fromCharCode(92) + 'u002f';
  function configSegment(cfg) {
    return encodeURIComponent(JSON.stringify(cfg).split('/').join(SLASH));
  }
  var internalBase = ${JSON.stringify(internalUrl || '').replace(/</g, '\\u003c')};
  function manifestUrl(root) {
    var cfg = config();
    var prefix = Object.keys(cfg).length ? '/' + configSegment(cfg) : '';
    return (root || base) + prefix + '/manifest.json';
  }
  function render() {
    var url = manifestUrl();
    document.getElementById('url').textContent = url;
    if (internalBase) document.getElementById('internalUrl').textContent = manifestUrl(internalBase);
    document.getElementById('install').href = 'stremio:' + url.slice(url.indexOf('//'));
    document.getElementById('warn').textContent = checked('shelf').length ? '' : 'No shelves selected: the default shelves will be installed.';
    subs.disabled = skip.value !== 'off';
    document.getElementById('subs-skip').hidden = !subs.disabled;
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
    if (existing.sublangs !== undefined) {
      var languages = parseSubtitleLanguages(existing.sublangs);
      sublangs.value = languages === 'all' ? 'all' : languages.join(', ');
    }
    if (existing.skip) skip.value = existing.skip;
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

  // Entries: order and inclusion.
  var DEFAULT_ORDER = ['original', 'dub'];
  var entriesList = document.getElementById('entries');
  function entryOrder() {
    var out = [];
    var items = entriesList ? entriesList.querySelectorAll('li') : [];
    for (var i = 0; i < items.length; i++) {
      var box = items[i].querySelector('input');
      if (box && box.checked) out.push(items[i].getAttribute('data-kind'));
    }
    return out;
  }
  if (entriesList) {
    entriesList.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button') : null;
      if (!btn) return;
      var li = btn.closest('li');
      if (btn.className === 'up' && li.previousElementSibling) entriesList.insertBefore(li, li.previousElementSibling);
      if (btn.className === 'down' && li.nextElementSibling) entriesList.insertBefore(li.nextElementSibling, li);
      render();
    });
    if (existing && typeof existing.order === 'string') {
      var wanted = existing.order.split(',');
      var items = entriesList.querySelectorAll('li');
      for (var i = 0; i < items.length; i++) items[i].querySelector('input').checked = wanted.indexOf(items[i].getAttribute('data-kind')) !== -1;
      wanted.slice().reverse().forEach(function (kind) {
        var li = entriesList.querySelector('li[data-kind="' + kind + '"]');
        if (li) entriesList.insertBefore(li, entriesList.firstChild);
      });
    }
  }

  // Preview: search, pick a title, show its first episode's entries.
  function configPrefix() {
    var cfg = config();
    return Object.keys(cfg).length ? '/' + configSegment(cfg) : '';
  }
  function getJson(path) {
    return fetch(base + '/configure/api' + configPrefix() + path).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  var serverStatus = document.getElementById('serverStatus');
  var statusRefresh = document.getElementById('statusRefresh');
  var statusMessage = document.getElementById('statusMessage');
  var statusContent = document.getElementById('statusContent');
  function duration(seconds) {
    if (seconds < 60) return Math.max(1, Math.ceil(seconds)) + ' sec';
    if (seconds < 3600) return Math.floor(seconds / 60) + ' min';
    if (seconds < 86400) return Math.floor(seconds / 3600) + ' hr';
    return Math.floor(seconds / 86400) + ' days';
  }
  function statusTime(value) {
    var date = value ? new Date(value) : null;
    if (!date || !Number.isFinite(date.getTime())) return 'No data';
    var seconds = (Date.now() - date.getTime()) / 1000;
    var time = el('time', '', Math.abs(seconds) < 1 ? 'Just now' : seconds >= 0 ? duration(seconds) + ' ago' : 'in ' + duration(-seconds));
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
    return time;
  }
  function metric(list, label, value) {
    var item = el('div');
    item.appendChild(el('dt', '', label));
    var description = el('dd');
    if (value && typeof value === 'object') description.appendChild(value);
    else description.textContent = value === undefined || value === null ? 'No data' : value;
    item.appendChild(description);
    list.appendChild(item);
  }
  function statusSection(title) {
    var section = el('section', 'status-section');
    section.appendChild(el('h3', '', title));
    statusContent.appendChild(section);
    return section;
  }
  function metrics(section) {
    var list = el('dl', 'status-metrics');
    section.appendChild(list);
    return list;
  }
  function sourceRows(title, rows, more) {
    var section = statusSection(title);
    if (!rows.length) { section.appendChild(el('p', '', 'No ' + title.toLowerCase().replace(/s$/, '') + ' data.')); return; }
    var list = el('ul', 'status-sources');
    section.appendChild(list);
    rows.forEach(function (source) {
      var row = el('li');
      var heading = el('div', 'status-source-heading');
      heading.appendChild(el('h4', '', source.name));
      var benched = source.benchedForSeconds > 0;
      var state = benched ? 'Benched, ' + duration(source.benchedForSeconds) + ' left' : source.samples > 0 ? 'Up' : 'Unknown / no data';
      var stateNode = el('span', 'status-state' + (benched ? ' benched' : ''), state);
      if (benched) stateNode.title = 'Until ' + new Date(Date.now() + source.benchedForSeconds * 1000).toLocaleString();
      heading.appendChild(stateNode);
      row.appendChild(heading);
      var values = metrics(row);
      metric(values, 'Score', source.score == null ? null : Math.round(source.score * 1000) / 1000);
      metric(values, 'Start time', source.startMs == null ? null : source.startMs + ' ms');
      metric(values, 'Samples', source.samples);
      metric(values, 'Checked OK', statusTime(source.lastOkAt));
      metric(values, 'Failed', statusTime(source.lastFailAt));
      metric(values, 'Failure class', source.lastFailure || 'None');
      list.appendChild(row);
    });
    if (more) section.appendChild(el('p', '', more + ' more hosts. Showing the 10 most recently active.'));
  }
  function gib(bytes) { return Math.round(bytes / 1073741824 * 100) / 100 + ' GiB'; }
  function renderStatus(data) {
    statusContent.textContent = '';
    sourceRows('Providers', data.providers || []);
    var hosts = (data.hosts || []).slice().sort(function (a, b) {
      function recent(source) { return Math.max(Date.parse(source.lastOkAt) || 0, Date.parse(source.lastFailAt) || 0); }
      return recent(b) - recent(a) || (b.samples || 0) - (a.samples || 0);
    });
    sourceRows('Hosts', hosts.slice(0, 10), Math.max(0, hosts.length - 10));
    var playback = data.playback || {};
    var window = playback.window || {};
    var selections = window.selections || {};
    var paths = window.paths || {};
    var api = window.api || {};
    var values = metrics(statusSection('Playback window'));
    metric(values, 'Since', statusTime(window.startedAt));
    metric(values, 'Plays OK', selections.ok);
    metric(values, 'Plays failed', selections.failed);
    metric(values, 'Direct', paths.direct);
    metric(values, 'Fallback', paths.fallback);
    metric(values, 'directNoProxy', paths.directNoProxy);
    metric(values, 'p95 selection', window.selectionMs && window.selectionMs.p95 != null ? window.selectionMs.p95 + ' ms' : null);
    metric(values, 'Miruro API OK', api.ok);
    var errors = ['decodeFailures', 'http400', 'blocked', 'other4xx', 'http5xx', 'timeouts', 'malformedEnvelopes', 'networkErrors'];
    metric(values, 'Miruro API errors', window.api ? errors.reduce(function (sum, key) { return sum + (api[key] || 0); }, 0) : null);
    var run = data.discovery && data.discovery.lastRun;
    values = metrics(statusSection('Daily discovery'));
    metric(values, 'Last run', statusTime(run && run.at));
    metric(values, 'Titles probed', run ? (run.titles || []).length : null);
    metric(values, 'Promotions', run && run.changes ? (run.changes.promoted || []).join(', ') || 'None' : null);
    metric(values, 'Demotions', run && run.changes ? (run.changes.demoted || []).join(', ') || 'None' : null);
    var cap = playback.fallbackCap;
    values = metrics(statusSection('Fallback cap'));
    metric(values, 'State', !cap ? null : !cap.limitBytes ? 'Disabled' : cap.hit ? 'Cap reached' : 'Available');
    metric(values, 'Used today', cap ? gib(cap.bytes) + (cap.limitBytes ? ' / ' + gib(cap.limitBytes) : '') : null);
    metric(values, 'UTC reset', statusTime(cap && cap.day ? Date.parse(cap.day + 'T00:00:00Z') + 86400000 : null));
    var persistence = data.persistence || {};
    values = metrics(statusSection('Health persistence'));
    metric(values, 'Redis', persistence.enabled === undefined ? null : persistence.enabled ? 'Enabled' : 'Disabled');
    ['Load', 'Save'].forEach(function (action) {
      var attempt = persistence['last' + action] || {};
      metric(values, 'Last ' + action.toLowerCase(), attempt.outcome);
      metric(values, action + ' attempted', statusTime(attempt.at));
      metric(values, action + ' succeeded', statusTime(persistence[action === 'Load' ? 'lastLoadedAt' : 'lastSavedAt']));
    });
  }
  function loadStatus() {
    if (statusRefresh.disabled) return;
    statusRefresh.disabled = true;
    statusMessage.textContent = 'Loading status...';
    return fetch(base + '/configure/api/status', { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('Status unavailable');
      return response.json();
    }).then(function (data) {
      renderStatus(data);
      statusMessage.textContent = 'Updated just now.';
      statusMessage.title = new Date().toLocaleString();
    }).catch(function () {
      statusMessage.textContent = 'Could not load status. Try Refresh.';
    }).finally(function () { statusRefresh.disabled = false; });
  }
  serverStatus.addEventListener('toggle', function () { if (serverStatus.open) return loadStatus(); });
  statusRefresh.addEventListener('click', loadStatus);

  var previewForm = document.getElementById('previewForm');
  if (previewForm) {
    previewForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var q = document.getElementById('previewQuery').value.trim();
      var list = document.getElementById('previewResults');
      var out = document.getElementById('previewStreams');
      list.textContent = '';
      out.textContent = '';
      if (!q) return;
      list.appendChild(el('li', '', 'Searching...'));
      getJson('/catalog/anime/miruro_search/search=' + encodeURIComponent(q) + '.json').then(function (res) {
        list.textContent = '';
        (res.metas || []).slice(0, 6).forEach(function (m) {
          var li = el('li');
          var result = el('button', 'result');
          result.type = 'button';
          if (m.poster) { var img = el('img'); img.src = m.poster; img.alt = ''; result.appendChild(img); }
          result.appendChild(el('span', '', m.name + (m.releaseInfo ? ' (' + m.releaseInfo + ')' : '')));
          result.addEventListener('click', function () { showStreams(m); });
          li.appendChild(result);
          list.appendChild(li);
        });
        if (!list.children.length) list.appendChild(el('li', '', 'No results.'));
      }).catch(function (err) { list.textContent = 'Search failed: ' + err.message; });
    });
  }
  function showStreams(m) {
    var out = document.getElementById('previewStreams');
    out.textContent = 'Loading ' + m.name + '...';
    getJson('/meta/anime/' + encodeURIComponent(m.id) + '.json').then(function (res) {
      var videos = (res.meta && res.meta.videos) || [];
      var video = videos.filter(function (v) { return v.available !== false; })[0];
      if (!video) throw new Error('no episodes');
      return getJson('/stream/anime/' + encodeURIComponent(video.id) + '.json').then(function (s) {
        out.textContent = '';
        out.appendChild(el('p', '', m.name + ', episode ' + (video.episode || 1) + ':'));
        (s.streams || []).forEach(function (st) {
          var row = el('div', 'stream');
          row.appendChild(el('div', 'n', st.name || ''));
          var d = el('div', 'd', st.title || st.description || '');
          if (st.subtitles && st.subtitles.length) d.appendChild(el('div', '', st.subtitles.length + ' subtitle tracks in Stremio'));
          row.appendChild(d);
          out.appendChild(row);
        });
        if (!(s.streams || []).length) out.appendChild(el('p', '', 'No entries for this episode right now.'));
      });
    }).catch(function (err) { out.textContent = 'Preview failed: ' + err.message; });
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
  if (internalBase) document.getElementById('copyInternal').addEventListener('click', function () {
    var btn = this;
    navigator.clipboard.writeText(manifestUrl(internalBase)).then(function () {
      btn.textContent = 'Copied';
      setTimeout(function () { btn.textContent = 'Copy Trellis URL'; }, 1500);
    });
  });
  render();
</script>`}
</body>
</html>`;
};

/** Process-local playback telemetry. No URLs or tokens are retained. */
const IdResolver = require('./id_resolver');
const MAP_LIMIT = 500;
const TOP_N = 10;
const TITLE_WINDOW_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const API_OUTCOMES = ['ok', 'decodeFailures', 'http400', 'blocked', 'other4xx', 'http5xx', 'timeouts', 'malformedEnvelopes', 'networkErrors'];
// Outage alerts contain only fixed text and local counts.
const MESSAGES = {
  'api-contract': ['Miruro API responses no longer match the expected contract', 'Miruro API contract has been healthy for 30 minutes'],
  'api-blocked': ['Miruro API mirrors are unavailable or upstream failures exceed half of calls', 'Miruro API calls are succeeding again'],
  'playback-failures': ['Playback failures exceeded the hourly threshold', 'Playback failures are below the hourly threshold'],
  'fallback-traffic': ['Direct fallback traffic exceeded the window threshold', 'Direct fallback traffic is below the window threshold'],
  'fallback-cap': ['Direct fallback daily byte cap reached', 'Direct fallback daily byte cap reset for the new UTC day'],
  'host-benched': ['A source host was benched more than three times in an hour', 'Source host bench counts are below the hourly threshold']
};

/** A fixed vocabulary prevents identifiers, query strings and signed paths escaping into telemetry. */
function endpointTemplate(path) {
  const clean = String(path).split('?')[0].replace(/^\/?(?:api\/)?/, '');
  if (/^v1\/anime(?:\/trending)?$/.test(clean)) return '/api/' + clean;
  if (/^v1\/anime\/[^/]+$/.test(clean)) return '/api/v1/anime/:id';
  if (/^v1\/anime\/[^/]+\/(characters|episodes)$/.test(clean)) return '/api/v1/anime/:id/' + clean.split('/').at(-1);
  if (/^v1\/anime\/[^/]+\/episodes\/[^/]+\/play$/.test(clean)) return '/api/v1/anime/:id/episodes/:episode/play';
  return '/api/other';
}
// Fixed logarithmic buckets: percentile upper bounds within about 10%.
const LATENCIES = [0, ...Array.from({ length: 160 }, (_, i) => Math.ceil(1.1 ** i))];

function envNumber(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function counter(now) {
  return {
    startedAt: new Date(now).toISOString(),
    selections: { ok: 0, failed: 0, byStatus: {}, byOption: {
      original: { ok: 0, failed: 0 }, dub: { ok: 0, failed: 0 }, multi: { ok: 0, failed: 0 }
    } },
    paths: { direct: 0, fallback: 0, directNoProxy: 0, proxied: 0 },
    fallbackBytes: 0, proxiedMediaBytes: 0, unmapped: {},
    api: { ...Object.fromEntries(API_OUTCOMES.map(key => [key, 0])), errors: new Map() },
    hlsFailures: { total: 0, byClass: {}, byHost: new Map() },
    benches: { hostTotal: 0, providerTotal: 0, hosts: new Map(), providers: new Map() },
    stale: { playCopies: 0, streamLists: 0 },
    latency: new Array(LATENCIES.length + 1).fill(0), latencyCount: 0, maxMs: 0
  };
}

function bump(map, key) {
  if (!map.has(key) && map.size >= MAP_LIMIT) key = 'other';
  map.set(key, (map.get(key) || 0) + 1);
}

function top(map) {
  return [...map].filter(([name]) => name !== 'other')
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_N).map(([name, count]) => ({ name, count }));
}

function view(c) {
  const percentile = fraction => {
    if (!c.latencyCount) return null;
    const target = Math.ceil(c.latencyCount * fraction);
    let n = 0;
    for (let i = 0; i < c.latency.length; i++) {
      n += c.latency[i];
      if (n >= target) return LATENCIES[i] ?? c.maxMs;
    }
    return null;
  };
  const { latency, latencyCount, maxMs, ...plain } = c;
  return structuredClone({ ...plain,
    api: { ...Object.fromEntries(API_OUTCOMES.map(key => [key, c.api[key]])), topErrors: top(c.api.errors) },
    hlsFailures: { ...c.hlsFailures, byHost: top(c.hlsFailures.byHost), otherHosts: c.hlsFailures.byHost.get('other') || 0 },
    benches: { ...c.benches, hosts: top(c.benches.hosts), providers: top(c.benches.providers),
      otherHosts: c.benches.hosts.get('other') || 0, otherProviders: c.benches.providers.get('other') || 0 },
    selectionMs: { count: latencyCount, p50: percentile(0.5), p95: percentile(0.95) }
  });
}

class PlaybackStats {
  constructor({ logger, now = () => Date.now(), fallbackWarnBytes = envNumber('PLAYBACK_STATS_FALLBACK_WARN_BYTES', 5 * 1024 ** 3),
    fallbackDailyCapBytes = envNumber('FALLBACK_DAILY_CAP_BYTES', 200 * 1024 ** 3) } = {}) {
    this.logger = logger;
    this.now = now;
    this.fallbackWarnBytes = fallbackWarnBytes;
    this.window = counter(now());
    this.lifetime = counter(now());
    this.titles = new Map();
    this.sourceMisses = new Map();
    this.timer = null;
    this.healthTimer = null;
    this.active = new Set();
    this.warnedTitles = new Set();
    this.hostBenches = new Map();
    this.contractEvents = [];
    this.lastContractAt = null;
    this.decodedSinceContract = 0;
    // Coalesce calls in the same millisecond. A ten-minute window has at
    // most 600,000 integer timestamps, independent of traffic volume.
    this.apiRecent = new Map();
    this.apiRecentTotal = 0;
    this.apiRecentFailed = 0;
    this.coolingSince = null;
    this.coolingUntil = 0;
    this.fallbackDailyCapBytes = fallbackDailyCapBytes;
    this.fallbackDay = new Date(now()).toISOString().slice(0, 10);
    this.fallbackDailyBytes = 0;
  }

  selection({ id, episode, title, option, status, path, ms }) {
    const outcome = status >= 200 && status < 300 ? 'ok' : 'failed';
    const normalized = option === 'dub' || option === 'multi' ? option : 'original';
    const bucket = LATENCIES.findIndex(bound => bound >= ms);
    for (const c of [this.window, this.lifetime]) {
      c.selections[outcome]++;
      const code = [200, 400, 404, 502, 503, 504].includes(status) ? status : 'other';
      c.selections.byStatus[code] = (c.selections.byStatus[code] || 0) + 1;
      c.selections.byOption[normalized][outcome]++;
      if (outcome === 'ok' && Object.hasOwn(c.paths, path)) c.paths[path]++;
      if (Number.isFinite(ms) && ms >= 0) {
        c.latency[bucket === -1 ? LATENCIES.length : bucket]++;
        c.latencyCount++;
        c.maxMs = Math.max(c.maxMs, ms);
      }
    }
    if (outcome === 'failed' && typeof id === 'string' && Number.isSafeInteger(episode)) this._titleFailure(id, episode, title);
  }

  unmapped(type, id) {
    const request = IdResolver.parseExternal(type, id);
    if (!request || request.episode == null) return;
    const { kind } = request;
    const scheme = kind.startsWith('tmdb_') ? 'tmdb' : kind;
    for (const c of [this.window, this.lifetime]) c.unmapped[scheme] = (c.unmapped[scheme] || 0) + 1;
  }

  sourceResult(id, episode, title, fetchedAt, empty) {
    if (!Number.isFinite(fetchedAt)) return;
    const key = JSON.stringify([id, episode]);
    const now = this.now();
    let entry = this.sourceMisses.get(key);
    if (!entry && !empty) return;
    if (!entry) {
      if (this.sourceMisses.size >= MAP_LIMIT) this.sourceMisses.delete(this.sourceMisses.keys().next().value);
      entry = { times: [], last: -Infinity, noticedAt: -Infinity };
      this.sourceMisses.set(key, entry);
    }
    // Cached responses, concurrent requests and rapid player retries count once.
    if (fetchedAt <= entry.last) return;
    entry.last = fetchedAt;
    if (!empty) { entry.times = []; return; }
    if (entry.times.length && fetchedAt - entry.times.at(-1) < 60000) return;
    entry.times = entry.times.filter(at => now - at < 24 * HOUR_MS).slice(-2);
    entry.times.push(fetchedAt);
    if (entry.times.length === 3 && now - entry.noticedAt >= 24 * HOUR_MS) {
      entry.noticedAt = now;
      const name = String(title || '').replace(/(?:https?:|\/play\/|\/hls\/)\S+/gi, '')
        .replace(/[^\p{L}\p{N} !?'()-]+/gu, ' ').replace(/ +/g, ' ').slice(0, 70).trim() || 'Unknown title';
      this._log('info', `NOTICE no-sources: ${name}, episode ${episode}. Miruro lists it as released but returned no sources on three separate checks. Try another addon or retry later.`);
    }
  }

  _titleFailure(id, episode, title) {
    const now = this.now();
    const key = JSON.stringify([id, episode]);
    let entry = this.titles.get(key);
    if (!entry) {
      if (this.titles.size >= MAP_LIMIT) this.titles.delete(this.titles.keys().next().value);
      entry = { times: [], warnedAt: -Infinity };
      this.titles.set(key, entry);
    }
    // Three timestamps suffice to establish the rolling threshold.
    entry.times = entry.times.filter(at => now - at < TITLE_WINDOW_MS).slice(-2);
    entry.times.push(now);
    if (entry.times.length === 3 && now - entry.warnedAt >= TITLE_WINDOW_MS) {
      entry.warnedAt = now;
      if (this.warnedTitles.size < MAP_LIMIT) this.warnedTitles.add(id);
      this._log('warn', 'Playback selection repeatedly failed ' + JSON.stringify({ id: id.slice(0, 200), episode,
        ...(typeof title === 'string' ? { title: title.slice(0, 200) } : {}), failures: 3, withinMinutes: 10 }));
    }
  }

  mediaBytes(bytes, fallback = false) {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    for (const c of [this.window, this.lifetime]) {
      c.proxiedMediaBytes += bytes;
      if (fallback) c.fallbackBytes += bytes;
    }
    if (fallback) this._fallbackBytes(bytes);
  }

  fallbackBodyBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    for (const c of [this.window, this.lifetime]) c.fallbackBytes += bytes;
    this._fallbackBytes(bytes);
  }

  _fallbackBytes(bytes) {
    this._rollDay();
    this.fallbackDailyBytes += bytes;
    if (this.fallbackDailyCapBytes && this.fallbackDailyBytes >= this.fallbackDailyCapBytes) this._alert('fallback-cap', true);
    if (this.window.fallbackBytes > this.fallbackWarnBytes) this._alert('fallback-traffic', true);
  }

  _rollDay() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day === this.fallbackDay) return;
    this.fallbackDay = day;
    this.fallbackDailyBytes = 0;
    this._alert('fallback-cap', false);
  }

  fallbackAllowed() {
    this._rollDay();
    return !this.fallbackDailyCapBytes || this.fallbackDailyBytes < this.fallbackDailyCapBytes;
  }

  _alert(kind, problem) {
    if (this.active.has(kind) === problem) return;
    if (problem) this.active.add(kind); else this.active.delete(kind);
    this._log(problem ? 'warn' : 'info', `${problem ? 'ALERT' : 'RECOVERED'} ${kind}: ${MESSAGES[kind][problem ? 0 : 1]}`);
  }

  apiOutcome(path, outcome, { contract = false, contentMiss = false } = {}) {
    if (!API_OUTCOMES.includes(outcome)) return;
    const endpoint = endpointTemplate(path);
    const now = Math.floor(this.now());
    for (const c of [this.window, this.lifetime]) {
      c.api[outcome]++;
      if (outcome !== 'ok') bump(c.api.errors, endpoint);
    }
    this._pruneApi(now);
    if (contentMiss) return;
    const calls = this.apiRecent.get(now) || { total: 0, failed: 0 };
    calls.total++;
    this.apiRecentTotal++;
    if (outcome !== 'ok') { calls.failed++; this.apiRecentFailed++; }
    this.apiRecent.set(now, calls);
    if (outcome === 'decodeFailures' || outcome === 'malformedEnvelopes' || (outcome === 'http400' && contract)) {
      this.lastContractAt = now;
      this.decodedSinceContract = 0;
      this.contractEvents = this.contractEvents.filter(event => now - event.at < TITLE_WINDOW_MS).slice(-4);
      this.contractEvents.push({ at: now, endpoint });
      if (this.contractEvents.length >= 5 || (this.contractEvents.length >= 3 && new Set(this.contractEvents.map(e => e.endpoint)).size >= 2)) {
        this._alert('api-contract', true);
      }
    }
    if (outcome === 'ok') {
      this.decodedSinceContract = Math.min(5, this.decodedSinceContract + 1);
      this.coolingSince = null;
      this.coolingUntil = 0;
      if (this.apiRecentTotal < 20 || this.apiRecentFailed * 2 <= this.apiRecentTotal) this._alert('api-blocked', false);
    } else if (this.apiRecentTotal >= 20 && this.apiRecentFailed / this.apiRecentTotal > 0.5) {
      this._alert('api-blocked', true);
    }
    this.tick();
  }

  _pruneApi(now) {
    for (const [at, calls] of this.apiRecent) {
      if (now - at < TITLE_WINDOW_MS) break;
      this.apiRecentTotal -= calls.total;
      this.apiRecentFailed -= calls.failed;
      this.apiRecent.delete(at);
    }
  }

  /** Earliest cooldown expiry if every mirror is cooling, otherwise zero. */
  apiCooling(until) {
    const now = this.now();
    // An expired gap breaks the continuous five-minute condition.
    if (this.coolingUntil <= now) this.coolingSince = null;
    this.coolingUntil = until;
    if (until > now) this.coolingSince ??= now;
    else this.coolingSince = null;
    this.tick();
  }

  tick() {
    const now = this.now();
    this._rollDay();
    this._pruneApi(now);
    if (this.lastContractAt !== null && now - this.lastContractAt >= 30 * 60000 && this.decodedSinceContract >= 5) {
      this._alert('api-contract', false);
    }
    if (this.coolingUntil <= now) this.coolingSince = null;
    if (this.coolingSince !== null && now - this.coolingSince > 5 * 60000) this._alert('api-blocked', true);
    let repeated = false;
    for (const [host, times] of this.hostBenches) {
      const recent = times.filter(at => now - at < HOUR_MS);
      if (recent.length) this.hostBenches.set(host, recent); else this.hostBenches.delete(host);
      if (recent.length > 3) repeated = true;
    }
    this._alert('host-benched', repeated);
  }

  hlsFailure(cls, url) {
    let host;
    try { host = new URL(url).host.toLowerCase(); } catch (_) { host = 'unknown'; }
    const kind = ['denied', 'rate', 'notfound', 'server', 'timeout', 'media', 'network'].includes(cls) ? cls : 'other';
    for (const c of [this.window, this.lifetime]) {
      c.hlsFailures.total++;
      c.hlsFailures.byClass[kind] = (c.hlsFailures.byClass[kind] || 0) + 1;
      bump(c.hlsFailures.byHost, host);
    }
  }

  bench(kind, name) {
    for (const c of [this.window, this.lifetime]) {
      c.benches[kind === 'host' ? 'hostTotal' : 'providerTotal']++;
      bump(kind === 'host' ? c.benches.hosts : c.benches.providers, name);
    }
    if (kind === 'host') {
      this.tick();
      if (!this.hostBenches.has(name) && this.hostBenches.size >= MAP_LIMIT) return;
      const times = (this.hostBenches.get(name) || []).slice(-3);
      times.push(this.now());
      this.hostBenches.set(name, times);
      this.tick();
    }
  }

  stalePlay() { for (const c of [this.window, this.lifetime]) c.stale.playCopies++; }
  staleList() { for (const c of [this.window, this.lifetime]) c.stale.streamLists++; }

  snapshot() {
    this.tick();
    return { window: view(this.window), lifetime: view(this.lifetime),
      fallbackCap: { day: this.fallbackDay, bytes: this.fallbackDailyBytes,
        limitBytes: this.fallbackDailyCapBytes, hit: !this.fallbackAllowed() } };
  }

  flush() {
    const c = this.window;
    const { ok, failed } = c.selections;
    const playbackProblem = (ok + failed >= 10 && failed / (ok + failed) > 0.1) || this.warnedTitles.size >= 3;
    this.tick();
    // An idle hour or a handful of failed retries cannot establish recovery.
    if (playbackProblem || (ok > 0 && failed / (ok + failed) <= 0.1)) {
      this._alert('playback-failures', playbackProblem);
    }
    this._alert('fallback-traffic', c.fallbackBytes > this.fallbackWarnBytes);
    const warn = playbackProblem || c.fallbackBytes > this.fallbackWarnBytes ||
      [...c.benches.hosts].some(([host, n]) => host !== 'other' && n > 3);
    this._log(warn ? 'warn' : 'info', 'Playback stats ' + JSON.stringify({ ...view(c), endedAt: new Date(this.now()).toISOString() }));
    this.window = counter(this.now());
    this.warnedTitles.clear();
  }

  start(intervalMs = envNumber('PLAYBACK_STATS_INTERVAL_MS', 60 * 60 * 1000)) {
    if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return false;
    if (!this.healthTimer) {
      this.healthTimer = setInterval(() => this.tick(), 30000);
      this.healthTimer.unref?.();
    }
    if (!intervalMs || this.timer) return false;
    this.timer = setInterval(() => this.flush(), intervalMs);
    this.timer.unref?.();
    return true;
  }

  stop() { clearInterval(this.timer); clearInterval(this.healthTimer); this.timer = null; this.healthTimer = null; }
  _log(level, line) { try { this.logger?.[level]?.(line); } catch (_) { /* telemetry must not break playback */ } }
}

module.exports = PlaybackStats;

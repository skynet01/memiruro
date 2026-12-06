/** Process-local playback telemetry. No URLs or tokens are retained. */
const MAP_LIMIT = 500;
const TOP_N = 10;
const TITLE_WINDOW_MS = 10 * 60 * 1000;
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
    fallbackBytes: 0, proxiedMediaBytes: 0,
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
    hlsFailures: { ...c.hlsFailures, byHost: top(c.hlsFailures.byHost), otherHosts: c.hlsFailures.byHost.get('other') || 0 },
    benches: { ...c.benches, hosts: top(c.benches.hosts), providers: top(c.benches.providers),
      otherHosts: c.benches.hosts.get('other') || 0, otherProviders: c.benches.providers.get('other') || 0 },
    selectionMs: { count: latencyCount, p50: percentile(0.5), p95: percentile(0.95) }
  });
}

class PlaybackStats {
  constructor({ logger, now = () => Date.now(), fallbackWarnBytes = envNumber('PLAYBACK_STATS_FALLBACK_WARN_BYTES', 5 * 1024 ** 3) } = {}) {
    this.logger = logger;
    this.now = now;
    this.fallbackWarnBytes = fallbackWarnBytes;
    this.window = counter(now());
    this.lifetime = counter(now());
    this.titles = new Map();
    this.timer = null;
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
  }

  fallbackBodyBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    for (const c of [this.window, this.lifetime]) c.fallbackBytes += bytes;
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
  }

  stalePlay() { for (const c of [this.window, this.lifetime]) c.stale.playCopies++; }
  staleList() { for (const c of [this.window, this.lifetime]) c.stale.streamLists++; }

  snapshot() { return { window: view(this.window), lifetime: view(this.lifetime) }; }

  flush() {
    const c = this.window;
    const { ok, failed } = c.selections;
    const warn = failed / (ok + failed) > 0.1 || c.fallbackBytes > this.fallbackWarnBytes ||
      [...c.benches.hosts].some(([host, n]) => host !== 'other' && n > 3);
    this._log(warn ? 'warn' : 'info', 'Playback stats ' + JSON.stringify({ ...view(c), endedAt: new Date(this.now()).toISOString() }));
    this.window = counter(this.now());
  }

  start(intervalMs = envNumber('PLAYBACK_STATS_INTERVAL_MS', 60 * 60 * 1000)) {
    if (!intervalMs || process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || this.timer) return false;
    this.timer = setInterval(() => this.flush(), intervalMs);
    this.timer.unref?.();
    return true;
  }

  stop() { clearInterval(this.timer); this.timer = null; }
  _log(level, line) { try { this.logger?.[level]?.(line); } catch (_) { /* telemetry must not break playback */ } }
}

module.exports = PlaybackStats;

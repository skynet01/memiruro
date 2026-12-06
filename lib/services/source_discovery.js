/**
 * Daily source discovery.
 *
 * Once a day (first run a few minutes after boot), sample a few popular and
 * airing titles, fetch their /play answer and probe every provider and
 * server, env-excluded ones included. Results go into source health, so
 * benched providers and hosts recover, new providers are noticed, and an
 * env-excluded provider becomes eligible for proxied plays after it has
 * passed several samples in a row (and drops out again after failing).
 *
 * Polite by design: Miruro lookups go through the shared upstream queue on
 * the low lane, the sample is small, and probes run two at a time.
 */

const { hostOf, retryAfterMs, classifyFailure } = require('./source_health');
const { flattenSources, PROVIDER_ORDER } = require('./playback_service');

function int(name, fallback) {
  const value = parseInt(process.env[name], 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

const DEFAULTS = {
  intervalMs: int('SOURCE_DISCOVERY_INTERVAL_MS', 24 * 60 * 60 * 1000),
  firstDelayMs: int('SOURCE_DISCOVERY_DELAY_MS', 5 * 60 * 1000),
  titles: int('SOURCE_DISCOVERY_TITLES', 4),
  // Title samples in a row before an env-excluded provider is used (two
  // daily runs at the default sample size), and failures before it is dropped.
  promoteAfter: int('SOURCE_DISCOVERY_PROMOTE_AFTER', 6),
  demoteAfter: int('SOURCE_DISCOVERY_DEMOTE_AFTER', 2)
};
const PROBE_CONCURRENCY = 2;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

class SourceDiscovery {
  /**
   * @param {object} deps - { api, playback (PlaybackService), health, logger, envExcluded, ...options }
   */
  constructor({ api, playback, health, logger, envExcluded = [], ...options }) {
    this.api = api;
    this.playback = playback;
    this.health = health;
    this.logger = logger;
    this.envExcluded = envExcluded;
    this.options = { ...DEFAULTS, ...options };
    this.running = null;
    this.timer = null;
  }

  /** Schedule runs (no-op when the interval is 0 or under tests). */
  start() {
    const { intervalMs, firstDelayMs } = this.options;
    if (!intervalMs || process.env.NODE_ENV === 'test' || this.timer) return false;
    const run = () => this.runOnce().catch(err => this.logger.warn('Source discovery failed', { error: err.message }));
    this.timer = setTimeout(() => {
      run();
      this.timer = setInterval(run, intervalMs);
      this.timer.unref?.();
    }, firstDelayMs);
    this.timer.unref?.();
    return true;
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.timer);
    this.timer = null;
  }

  /** A few popular and airing titles, interleaved and deduplicated. */
  async sampleTitles() {
    const lists = await Promise.allSettled([
      this.api.listAnimePage({ status: 'RELEASING', sort: '-popularity' }, 0),
      this.api.listAnimePage({ sort: '-popularity' }, 0)
    ]);
    const rows = lists.map(r => (r.status === 'fulfilled' ? r.value?.data || [] : []));
    const picked = new Map();
    for (let i = 0; picked.size < this.options.titles && i < Math.max(...rows.map(r => r.length), 0); i++) {
      for (const list of rows) {
        const row = list[i];
        if (row?.id && !picked.has(row.id) && picked.size < this.options.titles) picked.set(row.id, row);
      }
    }
    return [...picked.values()];
  }

  /** Latest episode with sources: airing titles' newest sub episode, else 1. */
  static episodeFor(anime) {
    const counts = anime?.episode_counts || {};
    const latest = Math.max(Number(counts.sub) || 0, Number(counts.raw) || 0, Number(counts.dub) || 0);
    return latest > 0 ? latest : 1;
  }

  runOnce() {
    if (!this.running) {
      this.running = this._run().finally(() => { this.running = null; });
    }
    return this.running;
  }

  async _run() {
    const started = Date.now();
    const deadline = AbortSignal.timeout(RUN_TIMEOUT_MS);
    const benchedBefore = this.health.benched();
    const state = this.health.discovery;
    const promotedBefore = new Set(state.promoted);
    const newProviders = [];
    const perProvider = {};
    let probes = 0;
    let passed = 0;
    const deferredHosts = new Map();
    const titles = await this.sampleTitles();
    for (const anime of titles) {
      if (deadline.aborted) break;
      const episode = SourceDiscovery.episodeFor(anime);
      let playback;
      try {
        // Low lane: user traffic always goes first.
        playback = await this.api.request(`v1/anime/${encodeURIComponent(anime.id)}/episodes/${episode}/play`, undefined, { priority: 'low' });
      } catch (err) {
        this.logger.debug('Source discovery lookup failed', { id: anime.id, episode, error: err.message });
        continue;
      }
      // Tracks sharing a server label can carry distinct URLs and headers.
      const seen = new Set();
      const sources = flattenSources(playback, []).filter((s) => {
        const key = JSON.stringify([s.provider, s.url, s.headers]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const okByProvider = {};
      const queue = [...sources];
      const worker = async () => {
        for (let source = queue.shift(); source && !deadline.aborted; source = queue.shift()) {
          if ((deferredHosts.get(hostOf(source.url)) || 0) > Date.now() || this.health.retryBlocked(source)) continue;
          probes++;
          const audio = source.track === 'dub' ? 'dub' : 'original';
          const ok = !!(await this.playback._race([source], deadline, { quality: 'auto', audio,
            onFailure: err => {
              const cls = classifyFailure(err);
              const wait = retryAfterMs(err.retryAfter);
              if (cls?.cls === 'rate' || wait) {
                const until = Date.now() + (wait || 60000);
                for (const url of [source.url, err.failedUrl]) {
                  const host = hostOf(url);
                  if (host) deferredHosts.set(host, Math.max(deferredHosts.get(host) || 0, until));
                }
              }
            }
          }));
          if (ok) passed++;
          okByProvider[source.provider] = okByProvider[source.provider] || ok;
        }
      };
      await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));
      for (const [provider, ok] of Object.entries(okByProvider)) {
        if (!state.known.includes(provider)) {
          state.known.push(provider);
          if (!PROVIDER_ORDER.includes(provider)) newProviders.push(provider);
        }
        const streak = Number(state.streaks[provider]) || 0;
        state.streaks[provider] = ok ? Math.max(0, streak) + 1 : Math.min(0, streak) - 1;
        const tally = perProvider[provider] || (perProvider[provider] = { ok: 0, of: 0 });
        tally.of++;
        if (ok) tally.ok++;
      }
    }

    // Env exclusions give way only to a run of healthy samples.
    const promoted = new Set(state.promoted);
    for (const provider of this.envExcluded) {
      const streak = Number(state.streaks[provider]) || 0;
      if (!promoted.has(provider) && streak >= this.options.promoteAfter) promoted.add(provider);
      if (promoted.has(provider) && streak <= -this.options.demoteAfter) promoted.delete(provider);
    }
    state.promoted = [...promoted].sort();
    state.lastRun = {
      at: new Date(started).toISOString(),
      ms: Date.now() - started,
      titles: titles.map(t => t.id),
      probes,
      passed,
      providers: perProvider
    };
    this.health.dirty = true;

    const benchedAfter = this.health.benched();
    const diff = (a, b) => a.filter(x => !b.includes(x));
    const summary = {
      titles: titles.length,
      probes,
      passed,
      providers: Object.entries(perProvider).map(([p, t]) => `${p} ${t.ok}/${t.of}`).join(', '),
      newProviders,
      promoted: state.promoted.filter(p => !promotedBefore.has(p)),
      demoted: [...promotedBefore].filter(p => !promoted.has(p)),
      benched: [...diff(benchedAfter.providers, benchedBefore.providers), ...diff(benchedAfter.hosts, benchedBefore.hosts)],
      recovered: [...diff(benchedBefore.providers, benchedAfter.providers), ...diff(benchedBefore.hosts, benchedAfter.hosts)],
      ms: Date.now() - started
    };
    state.lastRun.changes = Object.fromEntries(
      ['newProviders', 'promoted', 'demoted', 'benched', 'recovered'].map(key => [key, summary[key]])
    );
    for (const direction of ['promoted', 'demoted']) {
      for (const provider of summary[direction]) {
        const name = /^[a-z][a-z0-9_-]{0,39}$/i.test(provider) ? provider : 'unknown-provider';
        this.logger.info(`NOTICE provider-change: Provider ${name} ${direction} for proxied playback`);
      }
    }
    this.logger.info('Source discovery finished', summary);
    await this.health.save();
    return summary;
  }
}

module.exports = SourceDiscovery;

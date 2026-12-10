/** Weekly, read-only round trips for the airing/popular shelves. Never uses /play. */
const IdResolver = require('./id_resolver');
const { orderSeason, tmdbHintsAligned } = IdResolver;
const WEEK = 7 * 86400000;
class IdAudit {
  constructor({ api, index, resolver, logger, intervalMs = process.env.ID_AUDIT_INTERVAL_MS === undefined ? WEEK : Number(process.env.ID_AUDIT_INTERVAL_MS),
    firstDelayMs = 10 * 60000 } = {}) {
    Object.assign(this, { api, index, resolver, logger, intervalMs, firstDelayMs });
  }
  runOnce({ scheduled = false } = {}) {
    const last = this.index.snapshot().lastAudit;
    if (scheduled && last && Date.now() - Date.parse(last.at) < this.intervalMs) return Promise.resolve(last);
    if (!this.running) this.running = this._run().finally(() => { this.running = null; });
    return this.running;
  }
  async _run() {
    const titles = new Map();
    for (const filters of [{ status: 'RELEASING', sort: '-popularity' }, { sort: '-popularity' }]) {
      for (const row of (await this.api.listAnimePage(filters, 0, { priority: 'low' })).data) titles.set(row.id, row);
    }
    this.index.ingest([...titles.values()]);
    await this.index.flush();
    let checks = 0;
    let failed = 0;
    const examples = [];
    const lists = new Map();
    const episodesFor = async id => {
      if (!lists.has(id)) lists.set(id, await this.api.listEpisodes(id, { priority: 'low' }));
      return lists.get(id);
    };
    for (const title of titles.values()) {
      if (this.stopped) break;
      const episodes = (await episodesFor(title.id)).filter(ep => ep.kind !== 'special' && ep.episode_number < 10000);
      for (const [kind, values] of Object.entries(title.external_ids || {})) {
        if (!['imdb', 'tvdb', 'tmdb_tv', 'tmdb_movie', 'anidb', 'kitsu', 'mal', 'anilist'].includes(kind)) continue;
        for (const value of Array.isArray(values) ? values : [values]) {
          const candidates = await this.index.lookup(kind, String(value));
          const hints = candidates.flatMap(c => c.hints || []).filter(h => h.tmdb.includes(String(value)));
          const aligned = tmdbHintsAligned(hints);
          const all = [];
          for (const [order, candidate] of candidates.entries()) {
            for (const ep of await episodesFor(candidate.id)) all.push({ id: candidate.id, order, ep });
          }
          for (const ep of episodes) {
            const movie = title.format === 'MOVIE' || kind === 'tmdb_movie';
            const prefix = kind === 'imdb' ? String(value) : `${kind.startsWith('tmdb_') ? 'tmdb' : kind}:${value}`;
            let id = prefix;
            if (!movie) {
              if (['anidb', 'kitsu', 'mal', 'anilist'].includes(kind)) id += `:${ep.episode_number}`;
              else {
                const seasonRows = orderSeason(all.filter(r => r.ep.kind !== 'special' && r.ep.episode_number < 10000 &&
                  r.ep.aired_season_number === ep.aired_season_number));
                let season = ep.aired_season_number || 1;
                let episode = seasonRows?.findIndex(r => r.id === title.id && r.ep.episode_number === ep.episode_number) + 1;
                if (ep.aired_season_number == null) episode = ep.absolute_number || ep.episode_number;
                if (kind === 'tmdb_tv') {
                  const hint = candidates.find(c => c.id === title.id)?.hints?.find(h => h.tmdb.includes(String(value)) && h.season.tmdb > 0);
                  if (hint && !aligned) { season = hint.season.tmdb; episode = ep.episode_number + (hint.offset.tmdb || 0); }
                }
                id += `:${season}:${episode || ep.episode_number}`;
              }
            }
            checks++;
            let result;
            try { result = await this.resolver.resolve(movie ? 'movie' : 'series', id, { priority: 'low' }); } catch (_) { /* counted below */ }
            if (result?.id !== title.id || result?.episode !== (movie ? 1 : ep.episode_number)) {
              failed++;
              if (examples.length < 5 && /^(tt\d+|(?:tmdb|tvdb|anidb|kitsu|mal|anilist):\d+)(?::\d+)*$/.test(id)) examples.push(id);
            }
            // Yield during long-running shows so audit CPU work cannot hold a playback click.
            if (checks % 100 === 0) await new Promise(resolve => setImmediate(resolve));
          }
        }
      }
    }
    const summary = { at: new Date().toISOString(), titles: titles.size, checks, failed, examples };
    this.lastRun = summary;
    if (failed) this.logger.info(`NOTICE id-audit: ${failed} of ${checks} checks failed (${examples.join(', ') || 'no examples'})`);
    this.logger.info('ID audit finished', summary);
    if (!this.stopped) await this.index.recordAudit(summary);
    return summary;
  }
  start() {
    if (!(this.intervalMs > 0) || process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || this.timer) return false;
    this.stopped = false;
    const run = async () => {
      try { await this.runOnce({ scheduled: true }); } catch (_) { this.logger.warn('ID audit failed'); }
      if (this.stopped) return;
      const at = Date.parse(this.index.snapshot().lastAudit?.at);
      const delay = Number.isFinite(at) ? Math.max(60000, this.intervalMs - (Date.now() - at)) : this.intervalMs;
      this.timer = setTimeout(run, delay);
      this.timer.unref?.();
    };
    this.timer = setTimeout(run, this.firstDelayMs);
    this.timer.unref?.();
    return true;
  }
  stop() { this.stopped = true; clearTimeout(this.timer); clearInterval(this.timer); this.timer = null; }
}
module.exports = IdAudit;

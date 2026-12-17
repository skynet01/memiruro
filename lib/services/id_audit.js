/** Weekly, read-only round trips for the airing/popular shelves. Never uses /play. */
const IdResolver = require('./id_resolver');
const { orderSeason, tmdbHintsAligned } = IdResolver;
const WEEK = 7 * 86400000;
const catalogs = { imdb: 'IMDb', tvdb: 'TVDB', tmdb_tv: 'TMDB', tmdb_movie: 'TMDB',
  anidb: 'AniDB', kitsu: 'Kitsu', mal: 'MyAnimeList', anilist: 'AniList' };

function auditNotice(affected, total) {
  const top = affected[0];
  const scope = `Weekly catalog check flagged ${affected.length} of ${total} titles.`;
  const issue = { missing: 'found no match', wrong: 'matched the wrong video', error: 'could not finish the lookup' };
  const { name, catalog, coordinate, reason, episode } = top;
  const example = `${name}${coordinate} (${catalog}) - Miruro ${issue[reason]}.`;
  const action = reason === 'error' ? 'Retry later. If it persists, check the addon logs for lookup errors.'
    : `Search Miruro's own catalog for this title${episode ? ` and select episode ${episode}` : ''}. Report the catalog mismatch if it persists.`;
  return `NOTICE id-audit: ${scope} ${example} ${action}`;
}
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
    const failures = new Map();
    const lists = new Map();
    const episodesFor = async id => {
      if (!lists.has(id)) lists.set(id, await this.api.listEpisodes(id, { priority: 'low' }));
      return lists.get(id);
    };
    for (const title of titles.values()) {
      if (this.stopped) break;
      const episodes = (await episodesFor(title.id)).filter(ep => ep.kind !== 'special' && ep.episode_number < 10000);
      for (const [kind, values] of Object.entries(title.external_ids || {})) {
        if (!Object.hasOwn(catalogs, kind)) continue;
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
            let coordinate = '';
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
                coordinate = ` S${season}E${episode || ep.episode_number}`;
              }
            }
            checks++;
            let result;
            let reason;
            try { result = await this.resolver.resolve(movie ? 'movie' : 'series', id, { priority: 'low' }); } catch (_) { reason = 'error'; }
            if (result?.id !== title.id || result?.episode !== (movie ? 1 : ep.episode_number)) {
              failed++;
              if (!failures.has(title.id)) {
                const t = title.title;
                const raw = typeof t === 'string' ? t : t?.english || t?.romaji || t?.native;
                // A title must never inject a log line or a link into Telegram.
                const name = String(raw || '').replace(/https?:\S+/gi, '').replace(/[^\p{L}\p{N} !?'()-]+/gu, ' ')
                  .replace(/ +/g, ' ').slice(0, 55).trim() || 'Untitled';
                failures.set(title.id, { name, catalog: catalogs[kind], failed: 0,
                  coordinate: movie ? '' : coordinate || ` E${ep.episode_number}`,
                  episode: movie ? null : ep.episode_number, reason: reason || (result ? 'wrong' : 'missing') });
              }
              failures.get(title.id).failed++;
              if (examples.length < 5 && /^(tt\d+|(?:tmdb|tvdb|anidb|kitsu|mal|anilist):\d+)(?::\d+)*$/.test(id)) examples.push(id);
            }
            // Yield during long-running shows so audit CPU work cannot hold a playback click.
            if (checks % 100 === 0) await new Promise(resolve => setImmediate(resolve));
          }
        }
      }
    }
    const affected = [...failures.values()].sort((a, b) => b.failed - a.failed);
    const summary = { at: new Date().toISOString(), titles: titles.size, checks, failed, examples, affected };
    this.lastRun = summary;
    if (failed && !this.stopped) this.logger.info(auditNotice(affected, titles.size));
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

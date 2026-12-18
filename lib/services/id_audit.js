/** Weekly, read-only round trips for the airing/popular shelves. Never uses /play. */
const IdResolver = require('./id_resolver');
const { orderSeason, tmdbHintsAligned, seasonEpisodes } = IdResolver;
const WEEK = 7 * 86400000;
const catalogs = { imdb: 'IMDb', tvdb: 'TVDB', tmdb_tv: 'TMDB', tmdb_movie: 'TMDB',
  anidb: 'AniDB', kitsu: 'Kitsu', mal: 'MyAnimeList', anilist: 'AniList' };

function auditNotice(affected, total, failed, checks, missingTmdb) {
  const top = affected[0];
  const scope = `Catalog alert for ${affected.length} of ${total} titles. ${failed} of ${checks} ID checks failed. Playback wasn't tested.` +
    (missingTmdb ? ` ${missingTmdb} had no verified TMDB match.` : '');
  const issue = { missing: 'found no match', wrong: 'matched the wrong video', error: 'could not finish the lookup',
    numbering: 'could not verify the season numbering' };
  const { name, catalog, coordinate, reason, episode } = top;
  const example = `${name}${coordinate} (${catalog}) - Miruro ${issue[reason]}.`;
  const action = reason === 'error' ? 'Retry later. If it persists, check the addon logs.'
    : reason === 'numbering' ? "Use Miruro's catalog and check the episode title."
    : `Open Miruro's catalog${episode ? ` and select episode ${episode}` : ''}.`;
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
    const checkedTitles = new Set();
    const today = new Date().toISOString().slice(0, 10);
    let failed = 0;
    let missingTmdb = 0;
    let recoveredTmdb = 0;
    const examples = [];
    const failures = new Map();
    const lists = new Map();
    const episodesFor = async id => {
      if (!lists.has(id)) lists.set(id, await this.api.listEpisodes(id, { priority: 'low' }));
      return lists.get(id);
    };
    for (const title of titles.values()) {
      if (this.stopped) break;
      if (title.status === 'NOT_YET_RELEASED') continue;
      const episodes = (await episodesFor(title.id)).filter(ep => ep.kind !== 'special' && ep.episode_number < 10000 &&
        !(ep.aired_on > today) && !(title.next_airing?.episode_number <= ep.episode_number &&
          Date.parse(title.next_airing.air_at) > Date.now()));
      for (const [kind, values] of Object.entries(title.external_ids || {})) {
        if (!Object.hasOwn(catalogs, kind)) continue;
        for (const value of Array.isArray(values) ? values : [values]) {
          const candidates = await this.index.lookup(kind, String(value), { budgetMs: 250 });
          const hints = candidates.flatMap(c => c.hints || []).filter(h => h.tmdb.includes(String(value)));
          const aligned = tmdbHintsAligned(hints);
          const all = [];
          for (const [order, candidate] of candidates.entries()) {
            if (candidate.format === 'MOVIE' || candidate.hints?.length &&
                candidate.hints.every(h => h.season.tvdb === 0)) continue;
            for (const ep of seasonEpisodes(candidate, await episodesFor(candidate.id))) all.push({ id: candidate.id, order, ep });
          }
          const own = candidates.find(c => c.id === title.id);
          const noTmdbSeason = kind === 'tmdb_tv' && own && !own.hints?.some(h =>
            h.tmdb.includes(String(value)) && h.season.tmdb > 0 && h.season.tvdb > 0);
          const dates = noTmdbSeason && this.resolver.tmdbEpisodes
            ? await this.resolver.tmdbEpisodes.coordinates(String(value), () => this.stopped, episodes) : undefined;
          const extra = own && (kind === 'imdb' || kind === 'tvdb') && this.resolver.aniZip &&
            episodes.some(e => e.kind === 'regular' && !e.aired_season_number && !e.absolute_number)
            ? await this.resolver.aniZip.list(own, kind, String(value)) : [];
          for (const ep of own ? seasonEpisodes(own, episodes) : episodes) {
            if (this.stopped) break;
            const mapped = dates && this.resolver.tmdbEpisodes.coordinate(dates, ep);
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
                if (!ep.aired_season_number && !ep.absolute_number && extra.length) {
                  const hits = extra.filter(e => e.date === ep.aired_on);
                  if (hits.length === 1) { season = hits[0].season; episode = hits[0].episode; }
                }
                if (kind === 'tmdb_tv') {
                  const hint = candidates.find(c => c.id === title.id)?.hints?.find(h => h.tmdb.includes(String(value)) && h.season.tmdb > 0);
                  if (hint && !aligned) { season = hint.season.tmdb; episode = ep.episode_number + (hint.offset.tmdb || 0); }
                  if (mapped) { season = mapped.season; episode = mapped.episode; }
                }
                id += `:${season}:${episode || ep.episode_number}`;
                coordinate = ` S${season}E${episode || ep.episode_number}`;
              }
            }
            checks++;
            checkedTitles.add(title.id);
            let result;
            let reason;
            try {
              if (dates === null) reason = 'error';
              else if (dates === undefined || mapped) result = await this.resolver.resolve(movie ? 'movie' : 'series', id, {
                priority: 'low', onIncompleteSeason: () => { reason = 'numbering'; }
              });
            } catch (_) { reason = 'error'; }
            if (result?.id !== title.id || result?.episode !== (movie ? 1 : ep.episode_number)) {
              failed++;
              if (noTmdbSeason && !result && !reason) missingTmdb++;
              if (!failures.has(title.id)) {
                const t = title.title;
                const raw = typeof t === 'string' ? t : t?.english || t?.romaji || t?.native;
                // A title must never inject a log line or a link into Telegram.
                const name = String(raw || '').replace(/https?:\S+/gi, '').replace(/[^\p{L}\p{N} !?'()-]+/gu, ' ')
                  .replace(/ +/g, ' ').slice(0, 40).trim() || 'Untitled';
                failures.set(title.id, { name, catalog: catalogs[kind], failed: 0,
                  coordinate: movie ? '' : dates !== undefined && !mapped ? ` (Miruro episode ${ep.episode_number})` : coordinate || ` E${ep.episode_number}`,
                  episode: movie ? null : ep.episode_number, reason: reason || (result ? 'wrong' : 'missing') });
              }
              failures.get(title.id).failed++;
              if (examples.length < 5 && (dates === undefined || mapped) && /^(tt\d+|(?:tmdb|tvdb|anidb|kitsu|mal|anilist):\d+)(?::\d+)*$/.test(id)) examples.push(id);
            } else if (mapped) recoveredTmdb++;
            // Yield during long-running shows so audit CPU work cannot hold a playback click.
            if (checks % 100 === 0) await new Promise(resolve => setImmediate(resolve));
          }
        }
      }
    }
    const affected = [...failures.values()].sort((a, b) => b.failed - a.failed);
    const summary = { at: new Date().toISOString(), titles: checkedTitles.size, checks, failed, missingTmdb, recoveredTmdb, examples, affected };
    this.lastRun = summary;
    if (failed && !this.stopped) this.logger.info(auditNotice(affected, summary.titles, failed, checks, missingTmdb));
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

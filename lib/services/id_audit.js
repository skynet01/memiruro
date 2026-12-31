/** Weekly, read-only round trips for the airing/popular shelves. Never uses /play. */
const IdResolver = require('./id_resolver');
const { orderSeason, tmdbHintsAligned, seasonEpisodes } = IdResolver;
const WEEK = 7 * 86400000;
const INDEX_BUDGET_MS = 250;
const RETRY_MS = 3600000;
const pause = () => new Promise(resolve => setImmediate(resolve));
const catalogs = { imdb: 'IMDb', tvdb: 'TVDB', tmdb_tv: 'TMDB', tmdb_movie: 'TMDB',
  anidb: 'AniDB', kitsu: 'Kitsu', mal: 'MyAnimeList', anilist: 'AniList' };

// Rows whose place in their season can't be counted: one or more untagged
// episodes come first, and any of those could belong to the same season.
function shiftedRows(rows) {
  const shifted = new Set();
  let season, gap = false, afterGap = false;
  for (const ep of [...rows].sort((a, b) => a.episode_number - b.episode_number)) {
    if (!(ep.aired_season_number > 0)) { gap = afterGap = true; continue; }
    if (ep.aired_season_number !== season && !afterGap) gap = false;
    season = ep.aired_season_number;
    afterGap = false;
    if (gap) shifted.add(ep);
  }
  return shifted;
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The watcher puts each " | " part on its own line in Telegram.
function auditNotice({ affected, checks, failed, wrong, unfinished }) {
  const part = (field, label, text, advice) => {
    const titles = affected.filter(t => t[field]).sort((a, b) => b[field] - a[field]);
    if (!titles.length) return null;
    const total = titles.reduce((n, t) => n + t[field], 0);
    return `${label}: ${count(total, 'lookup')} on ${count(titles.length, 'title')}${text}, e.g. ${titles[0][field + 'Example']}. ${advice}`;
  };
  const verdict = unfinished ? 'Scan incomplete.' : wrong ? 'Scan finished, possible bug found.' : 'Scan finished, no bugs found.';
  return 'NOTICE id-audit: ' + [
    `${verdict} ${failed} of ${count(checks, 'lookup')} failed.`,
    part('wrong', 'Possible bug', ' opened the wrong episode', 'Needs a fix.'),
    part('unfinished', 'Scan problem', " didn't finish", 'Check the addon logs if it repeats.'),
    part('notFound', 'Not found', '', 'Miruro shows no streams instead of guessing. Usually missing season data, not a bug.')
  ].filter(Boolean).join(' | ');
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
  _reportFailure(problem) {
    if (!this.failing && !this.stopped) this.logger.info(`NOTICE id-audit: Scan failed. ${problem} Miruro will retry every hour.`);
    this.failing = true;
  }
  async _run() {
    const outages = this.index.outages;
    const titles = new Map();
    for (const filters of [{ status: 'RELEASING', sort: '-popularity' }, { sort: '-popularity' }]) {
      for (const row of (await this.api.listAnimePage(filters, 0, { priority: 'low' })).data) titles.set(row.id, row);
    }
    this.index.ingest([...titles.values()]);
    await this.index.flush();
    let checks = 0;
    const checkedTitles = new Set();
    const today = new Date().toISOString().slice(0, 10);
    const totals = { wrong: 0, notFound: 0, unfinished: 0 };
    let missingTmdb = 0;
    let recoveredTmdb = 0;
    let unplaced = 0;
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
          // Awaiting a cached value does not let I/O run, so pause before each ID's setup.
          await pause();
          const candidates = await this.index.lookup(kind, String(value), { budgetMs: INDEX_BUDGET_MS });
          const hints = candidates.flatMap(c => c.hints || []).filter(h => h.tmdb.includes(String(value)));
          const aligned = tmdbHintsAligned(hints);
          const all = [];
          for (const [order, candidate] of candidates.entries()) {
            if (candidate.format === 'MOVIE' || candidate.hints?.length &&
                candidate.hints.every(h => h.season.tvdb === 0)) continue;
            for (const ep of seasonEpisodes(candidate, await episodesFor(candidate.id))) all.push({ id: candidate.id, order, ep });
          }
          const own = candidates.find(c => c.id === title.id);
          const rows = own ? seasonEpisodes(own, episodes) : episodes;
          const shifted = shiftedRows(rows);
          const seasons = new Set(rows.map(e => e.aired_season_number).filter(n => n > 0));
          const localDates = new Map();
          for (const e of rows) localDates.set(e.aired_on, (localDates.get(e.aired_on) || 0) + 1);
          const lastTagged = Math.max(0, ...rows.filter(e => e.aired_season_number > 0).map(e => e.episode_number));
          // Sorting a long season once per episode held the server for seconds.
          const positions = new Map();
          const positionOf = ep => {
            const season = ep.aired_season_number;
            if (!positions.has(season)) {
              const ordered = orderSeason(all.filter(r => r.ep.kind !== 'special' && r.ep.episode_number < 10000 &&
                r.ep.aired_season_number === season)) || [];
              positions.set(season, new Map(ordered.map((r, i) => [`${r.id}:${r.ep.episode_number}`, i + 1])));
            }
            return positions.get(season).get(`${title.id}:${ep.episode_number}`);
          };
          const noTmdbSeason = kind === 'tmdb_tv' && own && !own.hints?.some(h =>
            h.tmdb.includes(String(value)) && h.season.tmdb > 0 && h.season.tvdb > 0);
          const dates = noTmdbSeason && this.resolver.tmdbEpisodes
            ? await this.resolver.tmdbEpisodes.coordinates(String(value), () => this.stopped, episodes) : undefined;
          const extra = own && (kind === 'imdb' || kind === 'tvdb') && this.resolver.aniZip &&
            rows.some(e => e.kind === 'regular' && !(e.aired_season_number > 0))
            ? await this.resolver.aniZip.list(own, kind, String(value)) : [];
          const extraDates = new Map();
          for (const e of extra) extraDates.set(e.date, extraDates.has(e.date) ? null : e);
          const targets = [];
          const claims = new Map();
          for (const [i, ep] of rows.entries()) {
            // Skipped rows never reach the pause after a check.
            if (i % 100 === 99) await pause();
            if (this.stopped) break;
            const mapped = dates && this.resolver.tmdbEpisodes.coordinate(dates, ep);
            const movie = title.format === 'MOVIE' || kind === 'tmdb_movie';
            const prefix = kind === 'imdb' ? String(value) : `${kind.startsWith('tmdb_') ? 'tmdb' : kind}:${value}`;
            let id = prefix;
            let coordinate = '';
            let proven = false;
            let numbered = false;
            if (!movie) {
              if (['anidb', 'kitsu', 'mal', 'anilist'].includes(kind)) id += `:${ep.episode_number}`;
              else {
                const tagged = ep.aired_season_number > 0;
                let season = tagged ? ep.aired_season_number : 1;
                let episode = tagged ? positionOf(ep) : ep.absolute_number || ep.episode_number;
                // Only ask for numbers a player would send. A guess here fails the check, not the mapping.
                let placed = tagged ? !shifted.has(ep)
                  : !seasons.size || (seasons.size === 1 && seasons.has(1) && ep.episode_number > lastTagged);
                // Ani.zip can place an uncertain row it doesn't contradict. Moving a known row takes a matching absolute number.
                const record = localDates.get(ep.aired_on) === 1 && extraDates.get(ep.aired_on);
                if (record && (!tagged || record.season === season) && (record.absolute && ep.absolute_number
                  ? record.absolute === ep.absolute_number : !placed)) {
                  season = record.season; episode = record.episode; placed = true;
                  proven = !!(record.absolute && ep.absolute_number);
                }
                if (kind === 'tmdb_tv') {
                  const hint = candidates.find(c => c.id === title.id)?.hints?.find(h => h.tmdb.includes(String(value)) && h.season.tmdb > 0);
                  if (hint && !aligned) { season = hint.season.tmdb; episode = ep.episode_number + (hint.offset.tmdb || 0); placed = true; }
                  if (dates !== undefined) placed = dates === null || !!mapped;
                  if (mapped) { season = mapped.season; episode = mapped.episode; }
                }
                if (!placed) { unplaced++; continue; }
                id += `:${season}:${episode || ep.episode_number}`;
                coordinate = ` S${season}E${episode || ep.episode_number}`;
                numbered = true;
              }
            }
            const target = { ep, id, coordinate, mapped, movie, proven, numbered };
            targets.push(target);
            if (numbered) claims.set(id, [...(claims.get(id) || []), target]);
          }
          for (const { ep, id, coordinate, mapped, movie, proven, numbered } of targets) {
            if (this.stopped) break;
            // Two episodes can't share one catalog number. Trust the proven one; otherwise the scan can't tell.
            const rivals = numbered ? claims.get(id) : [];
            if (rivals.length > 1 && !(proven && rivals.filter(t => t.proven).length === 1)) {
              unplaced++;
              if (unplaced % 100 === 0) await pause();
              continue;
            }
            checks++;
            checkedTitles.add(title.id);
            let result;
            let reason;
            try {
              if (dates === null) reason = 'error';
              else if (dates === undefined || mapped) result = await this.resolver.resolve(movie ? 'movie' : 'series', id, {
                priority: 'low', budgetMs: INDEX_BUDGET_MS, onIncompleteSeason: () => { reason = 'numbering'; }
              });
            } catch (_) { reason = 'error'; }
            if (result?.id !== title.id || result?.episode !== (movie ? 1 : ep.episode_number)) {
              // This row was placed by counting. Where catalog records exist, only a record that
              // contradicts the answer makes it a bug. Otherwise the count was off.
              const listed = !proven && result?.id === title.id && extra.length &&
                { record: extra.find(e => coordinate === ` S${e.season}E${e.episode}`),
                  answer: (await episodesFor(title.id)).find(e => e.episode_number === result.episode) };
              if (listed && (!listed.record || listed.record.date === listed.answer?.aired_on &&
                  (!listed.record.absolute || !listed.answer.absolute_number || listed.record.absolute === listed.answer.absolute_number))) {
                checks--;
                unplaced++;
                await pause();
                continue;
              }
              // This title was saved to the index moments ago, so an index without it isn't answering.
              const type = result ? 'wrong' : reason === 'error' || !own ? 'unfinished' : 'notFound';
              totals[type]++;
              if (type === 'notFound' && noTmdbSeason && !reason) missingTmdb++;
              if (!failures.has(title.id)) {
                const t = title.title;
                const raw = typeof t === 'string' ? t : t?.english || t?.romaji || t?.native;
                // A title must never inject a log line or a link into Telegram.
                const name = String(raw || '').replace(/https?:\S+/gi, '').replace(/[^\p{L}\p{N} !?'()-]+/gu, ' ')
                  .replace(/ +/g, ' ').slice(0, 40).trim() || 'Untitled';
                failures.set(title.id, { name, failed: 0, wrong: 0, notFound: 0, unfinished: 0 });
              }
              const failure = failures.get(title.id);
              failure.failed++;
              if (!failure[type]++) {
                const where = movie ? '' : dates !== undefined && !mapped ? ` (Miruro episode ${ep.episode_number})` : coordinate || ` E${ep.episode_number}`;
                const opened = result?.id === title.id ? `episode ${result.episode}` : 'another title';
                failure[type + 'Example'] = `${failure.name}${where} (${catalogs[kind]})` + (type !== 'wrong' ? ''
                  : ` opened ${opened}${movie ? '' : ` instead of ${result.id === title.id ? '' : 'episode '}${ep.episode_number}`}`);
              }
              if (examples.length < 5 && (dates === undefined || mapped) && /^(tt\d+|(?:tmdb|tvdb|anidb|kitsu|mal|anilist):\d+)(?::\d+)*$/.test(id)) examples.push(id);
            } else if (mapped) recoveredTmdb++;
            // One lookup in a 2,500-episode show costs about 10 ms. Yield after each, or the audit
            // holds up playback and makes the ID index time out and drop Redis.
            await pause();
          }
        }
      }
    }
    const affected = [...failures.values()].sort((a, b) => b.failed - a.failed);
    const failed = totals.wrong + totals.notFound + totals.unfinished;
    const indexLost = this.index.outages !== outages;
    const summary = { at: new Date().toISOString(), titles: checkedTitles.size, checks, failed, ...totals, indexLost,
      missingTmdb, recoveredTmdb, unplaced, examples, affected };
    this.lastRun = summary;
    if (indexLost) this._reportFailure('The ID index stopped answering partway through. Ignore this scan.');
    else {
      this.failing = false;
      if (failed && !this.stopped) this.logger.info(auditNotice(summary));
    }
    this.logger.info('ID audit finished', summary);
    // An unreliable scan is not saved, so the next one doesn't wait a week.
    if (!this.stopped && !indexLost) await this.index.recordAudit(summary);
    return summary;
  }
  /** @returns {Promise<boolean>} false when the scan has to be repeated */
  async _scheduledRun() {
    try { return !(await this.runOnce({ scheduled: true })).indexLost; } catch (_) {
      this.logger.warn('ID audit failed');
      this._reportFailure('It stopped before finishing.');
      return false;
    }
  }
  start() {
    if (!(this.intervalMs > 0) || process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || this.timer) return false;
    this.stopped = false;
    const run = async () => {
      const ok = await this._scheduledRun();
      if (this.stopped) return;
      const at = Date.parse(this.index.snapshot().lastAudit?.at);
      const delay = !ok ? Math.min(RETRY_MS, this.intervalMs) : Number.isFinite(at) ? Math.max(60000, this.intervalMs - (Date.now() - at)) : this.intervalMs;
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

/**
 * Resolve external video IDs through IdIndex first, then the existing IMDb
 * (Cinemeta) and AniList/MAL/Kitsu fallbacks when the index has no candidates.
 * Season-based requests share the guarded Miruro episode/cour ordering below.
 */

const { parseId, normalizeSearch } = require('../constants');

const EPISODE_CONCURRENCY = 4;
const INCOMPLETE_SEASON = Symbol('incomplete season coverage');
const MAX_SEARCH_PAGES = 3;
const ONE_DAY = 24 * 60 * 60;
const ANIME_COUNTRIES = /japan|china|korea|taiwan|hong kong/i;

function parseNumbers(rest) {
  const nums = rest.map(Number);
  return nums.every(n => Number.isSafeInteger(n) && n >= 0) ? nums : null;
}

/** Keep local episode order; only reorder cours when their evidence agrees. */
function orderSeason(rows) {
  const groups = [...new Set(rows.map(row => row.order))].map(order => {
    const local = rows.filter(row => row.order === order).sort((a, b) => a.ep.episode_number - b.ep.episode_number);
    const numbers = local.map(row => row.ep.absolute_number).filter(n => Number.isFinite(n) && n > 0);
    const dates = local.map(row => Date.parse(row.ep.aired_on)).filter(Number.isFinite);
    return { order, local, numbers, dates };
  });
  // Non-overlapping ranges establish a cour's position. Mixed evidence
  // without a common anchor cannot safely establish cross-cour order.
  const rangeOrder = (a, b) => !a.length || !b.length ? 0
    : Math.max(...a) < Math.min(...b) ? -1 : Math.max(...b) < Math.min(...a) ? 1 : 0;
  const compare = (a, b) => {
    const absolute = rangeOrder(a.numbers, b.numbers);
    const dated = rangeOrder(a.dates, b.dates);
    if (absolute && dated && absolute !== dated) return null;
    if (!absolute && !dated && (a.dates.length || b.dates.length) &&
        (a.numbers.length || b.numbers.length)) return null;
    return absolute || dated || a.order - b.order;
  };
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      if (compare(groups[i], groups[j]) === null) return null;
    }
  }
  groups.sort(compare);
  // Partial evidence plus list-order fallbacks must not form a cycle.
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      if (compare(groups[i], groups[j]) > 0) return null;
    }
  }
  return groups.flatMap(group => group.local);
}

function tmdbHintsAligned(hints) {
  return hints.length > 0 && hints.every(h => h.season.tmdb > 0 && h.season.tmdb === h.season.tvdb && !(h.offset.tmdb || h.offset.tvdb));
}

// Miruro sometimes tags regular TV episodes as season zero or omits the tag.
// Use a single corroborating catalog season only for an entry with no contrary tags.
function seasonEpisodes(candidate, episodes) {
  if (candidate.format !== 'TV') return episodes;
  const seasons = new Set((candidate.hints || []).map(h => h.season.tvdb));
  const [season] = seasons;
  if (seasons.size !== 1 || !(season > 0) || episodes.some(ep => ep.kind !== 'special' &&
      ep.aired_season_number > 0 && ep.aired_season_number !== season)) return episodes;
  return episodes.map(ep => ep.kind === 'regular' && !ep.aired_season_number
    ? { ...ep, aired_season_number: season } : ep);
}

/** An earlier row airs after this one, or a later row before it: the listed order may not be the aired order. */
function datesRunBackwards(rows, index) {
  const date = Date.parse(rows[index].ep.aired_on);
  return rows.some((row, i) => i < index ? Date.parse(row.ep.aired_on) > date : Date.parse(row.ep.aired_on) < date);
}

/** Anchor indexed coordinates to known season offsets, never to a bucket's first row. */
function indexedSeasonEpisode(inSeason, rows, candidates, season, episode) {
  const offsets = new Map();
  const bases = new Set();
  for (const candidate of candidates) {
    const hints = (candidate.hints || []).filter(h => h.season.tvdb === season);
    const known = new Set(hints.map(h => h.offset.tvdb || 0));
    if (known.size > 1) return INCOMPLETE_SEASON;
    if (!known.size) continue;
    const offset = [...known][0];
    if (!Number.isSafeInteger(offset) || offset < 0) return INCOMPLETE_SEASON;
    offsets.set(candidate.id, offset);
    if (offset === 0 && candidate.id !== inSeason[0]?.id) continue;
    for (const row of inSeason.filter(r => r.id === candidate.id)) {
      if (Number.isFinite(row.ep.absolute_number) && row.ep.absolute_number > 0) {
        bases.add(row.ep.absolute_number - row.ep.episode_number - offset);
      }
    }
  }
  if (bases.size > 1) return INCOMPLETE_SEASON;
  let base = [...bases][0];
  if (base === undefined) {
    const previous = rows.filter(r => r.ep.aired_season_number === season - 1 && r.ep.absolute_number > 0);
    const first = Math.min(...inSeason.map(r => r.ep.absolute_number).filter(n => n > 0));
    const last = Math.max(...previous.map(r => r.ep.absolute_number));
    if (first === last + 1) base = last;
  }
  const coordinates = new Map();
  for (const row of inSeason) {
    const offset = offsets.get(row.id);
    const absolute = row.ep.absolute_number;
    const coordinate = base !== undefined && absolute > 0 && !(offset > 0) ? absolute - base
      : offset !== undefined ? row.ep.episode_number + offset : null;
    // A row without a number cannot invalidate another row's explicit coordinate.
    // Never pack gaps or choose between two matches for the requested episode.
    if (coordinate === null && base !== undefined && absolute == null) continue;
    if (!Number.isSafeInteger(coordinate) || coordinate < 1 || coordinates.has(coordinate)) return INCOMPLETE_SEASON;
    coordinates.set(coordinate, row);
  }
  const hit = coordinates.get(episode);
  if (hit) return { id: hit.id, episode: hit.ep.episode_number };
  return INCOMPLETE_SEASON;
}

function toCandidate(a) {
  return { id: a.id, format: a.format, seasonYear: a.season_year || 0, status: a.status };
}

class IdResolver {
  /**
   * @param {object} deps
   * @param {object} deps.api - MiruroApiClient
   * @param {Function} deps.cacheWrap - (key, ttlSeconds, fn)
   * @param {Function} deps.fetchJson - (url) => json | null
   * @param {object} deps.logger
   * @param {object} deps.ttl - { hit, miss } seconds
   */
  constructor({ api, index, cacheWrap, fetchJson, logger, ttl, tmdbEpisodes, aniZip }) {
    this.aniZip = aniZip;
    this.tmdbEpisodes = tmdbEpisodes;
    this.api = api;
    this.index = index;
    this.animeIds = new Map();
    this.cache = cacheWrap;
    this.fetchJson = fetchJson;
    this.logger = logger;
    this.ttl = ttl;
  }

  _rememberAnime(id, anime) {
    this.animeIds.delete(id);
    this.animeIds.set(id, anime);
    if (this.animeIds.size > 500) this.animeIds.delete(this.animeIds.keys().next().value);
  }

  isAnime(id) { return this.animeIds.get(String(id).split(':')[0]) === true; }

  /** Cache hits long, misses (not anime / unmapped) for less. */
  _ttlFor(field) {
    return (data) => {
      const value = data?.[field];
      return (Array.isArray(value) ? value.length : value) ? this.ttl.hit : this.ttl.miss;
    };
  }

  /** Stream id prefixes this resolver understands (for the manifest). */
  static get prefixes() {
    return ['miruro:', 'tt', 'tmdb:', 'tvdb:', 'anidb:', 'kitsu:', 'mal:', 'anilist:'];
  }

  static parseExternal(type, id) {
    if (typeof id !== 'string') return null;
    const [prefix, raw, ...rest] = id.split(':');
    const imdb = /^tt\d+$/.test(prefix);
    if (!imdb && !['tmdb', 'tvdb', 'anidb', 'kitsu', 'mal', 'anilist'].includes(prefix)) return null;
    if (!imdb && !/^[1-9]\d*$/.test(raw || '')) return null;
    const coords = parseNumbers(imdb ? (raw === undefined ? [] : [raw, ...rest]) : rest);
    if (!coords || coords.length > 2 || (coords.length && coords.at(-1) === 0)) return null;
    const local = !imdb && !['tmdb', 'tvdb'].includes(prefix) && coords.length < 2;
    return { kind: imdb ? 'imdb' : prefix === 'tmdb' ? (type === 'movie' ? 'tmdb_movie' : 'tmdb_tv') : prefix,
      value: imdb ? prefix : raw, movie: type === 'movie', local,
      season: coords.length === 2 ? coords[0] : 1, episode: coords.length ? coords.at(-1) : null };
  }

  /**
   * @param {string} type - Stremio type of the request
   * @param {string} id - Stremio video id
   * @param {object} [opts] - { priority: 'high' } when a stream or subtitle
   *   request is waiting, so lookups don't queue behind catalog crawling.
   *   budgetMs overrides how long to wait for the index; background work can wait longer.
   * @returns {Promise<{ id: string, episode: number } | null>}
   */
  async resolve(type, id, { priority = 'low', onIncompleteSeason, budgetMs } = {}) {
    const opts = { priority };
    if (typeof id !== 'string') return null;

    const native = parseId(id);
    if (native) return { id: native.id, episode: native.episode || 1 };

    const parsed = IdResolver.parseExternal(type, id);
    if (!parsed) return null;
    const { kind, value, season, episode, local, movie } = parsed;
    const entrySpecific = ['anilist', 'mal', 'kitsu', 'anidb'].includes(kind);
    const candidates = await this.index?.lookup(kind, value, {
      siblings: !entrySpecific && episode != null && !movie,
      // A cold multi-entry lookup can exceed 5 ms. The fallback needs the direct show links.
      budgetMs: budgetMs ?? (episode && ((kind === 'tmdb_tv' && this.tmdbEpisodes) ||
        (this.aniZip && ['imdb', 'tvdb'].includes(kind))) ? 50 : undefined)
    }) || [];
    if (candidates.length) {
      if (kind === 'imdb') this._rememberAnime(value, true);
      candidates.sort((a, b) => a.seasonYear - b.seasonYear);
      if (entrySpecific) {
        const direct = candidates.filter(c => c.links[kind]?.includes(value));
        const own = direct.filter(c => c.external_ids[kind]?.includes(value));
        const preferred = own.length ? own : direct;
        if (preferred.length === 1) {
          if (local || episode == null || movie) return { id: preferred[0].id, episode: episode || 1 };
          return this._fromCandidates(preferred, season, episode, opts);
        }
        if (['anilist', 'mal', 'kitsu'].includes(kind)) {
          const id = await this._fromExternal(kind, Number(value), opts);
          return id ? { id, episode: episode || 1 } : null;
        }
        return null;
      }
      if (movie || episode == null) {
        const hit = candidates.find(c => movie ? c.format === 'MOVIE' : c.format !== 'MOVIE') || candidates[0];
        return { id: hit.id, episode: 1 };
      }
      if (kind === 'tmdb_tv' && this.tmdbEpisodes && season > 0 &&
          !candidates.some(c => c.hints?.some(h => h.tmdb.includes(value) && h.season.tmdb > 0 && h.season.tvdb > 0))) {
        return this.tmdbEpisodes.match(value, season, episode, candidates, this.api, priority);
      }
      const result = await this._fromCandidates(candidates, season, episode, { ...opts, indexed: true, kind, value,
        tmdb: kind === 'tmdb_tv' ? value : null });
      if (result !== INCOMPLETE_SEASON) return result;
      const fallback = kind === 'imdb' ? await this._fromImdbEpisode(value, season, episode, { ...opts, knownCandidates: candidates }) : null;
      if (!fallback) onIncompleteSeason?.();
      return fallback;
    }
    if (kind === 'imdb') {
      if (movie) return this._fromImdbMovie(value, opts);
      if (episode == null) {
        const rows = (await this._imdbCandidates(value, 'series', opts))
          .filter(c => c.format !== 'MOVIE').sort((a,b) => a.seasonYear - b.seasonYear);
        return rows.length ? { id: rows[0].id, episode: 1 } : null;
      }
      return this._fromImdbEpisode(value, season, episode, opts);
    }
    if (['anilist', 'mal', 'kitsu'].includes(kind)) {
      const miruroId = await this._fromExternal(kind, Number(value), opts);
      if (!miruroId) return null;
      if (local || episode == null) return { id: miruroId, episode: episode || 1 };
      const anime = await this.api.getAnime(miruroId, opts);
      return this._fromCandidates([toCandidate(anime)], season, episode, opts);
    }
    return null;
  }

  /**
   * The whole show for a series-wide id (IMDb, TVDB, TMDB) across every Miruro
   * entry it spans, numbered the way players number it: each aired season
   * restarts at episode 1, and every episode keeps the Miruro entry and
   * episode it actually lives in. A split release (Baki-Dou Part 2) or later
   * seasons then show up in one episode list.
   *
   * Only returned when it is certain: two or more entries, every episode
   * tagged with a season, and Miruro's absolute numbers running 1..N without
   * a gap or repeat. Anything else (a cour missing from the index, entries
   * without absolute numbers, misaligned TMDB seasons) returns null and the
   * caller keeps its single-entry listing.
   * @returns {Promise<{ primaryId: string, layout: Array<{ season, episode, id, ep }> } | null>}
   */
  async seriesLayout(type, id, { priority = 'low' } = {}) {
    if (typeof id !== 'string' || parseId(id)) return null;
    const parsed = IdResolver.parseExternal(type, id);
    if (!parsed || parsed.movie || parsed.episode != null || !['imdb', 'tvdb', 'tmdb_tv'].includes(parsed.kind)) return null;
    const candidates = (await this.index?.lookup(parsed.kind, parsed.value, { siblings: true }) || [])
      .filter(c => c.format !== 'MOVIE')
      .sort((a, b) => a.seasonYear - b.seasonYear);
    if (candidates.length < 2) return null;
    if (parsed.kind === 'tmdb_tv') {
      const hints = candidates.flatMap(c => c.hints || []).filter(h => h.tmdb.includes(parsed.value));
      if (hints.length && !tmdbHintsAligned(hints)) return null;
    }
    const lists = new Array(candidates.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const i = cursor++;
        lists[i] = await this.api.listEpisodes(candidates[i].id, { priority, status: candidates[i].status });
      }
    };
    await Promise.all(Array.from({ length: Math.min(EPISODE_CONCURRENCY, candidates.length) }, worker));
    const rows = [];
    lists.forEach((episodes, order) => {
      for (const ep of seasonEpisodes(candidates[order], episodes || [])) {
        if (ep.kind === 'special' || !(ep.episode_number > 0 && ep.episode_number < 10000)) continue;
        rows.push({ id: candidates[order].id, order, ep });
      }
    });
    if (!rows.length || rows.some(r => !(r.ep.aired_season_number > 0))) return null;
    const layout = [];
    for (const season of [...new Set(rows.map(r => r.ep.aired_season_number))].sort((a, b) => a - b)) {
      const ordered = orderSeason(rows.filter(r => r.ep.aired_season_number === season));
      if (!ordered) return null;
      ordered.forEach((row, i) => layout.push({ season, episode: i + 1, id: row.id, ep: row.ep }));
    }
    if (!layout.every((row, i) => row.ep.absolute_number === i + 1)) return null;
    if (new Set(layout.map(row => row.id)).size < 2) return null;
    const own = candidates.find(c => (c.external_ids?.[parsed.kind] || []).map(String).includes(String(parsed.value)));
    return { primaryId: (own || candidates[0]).id, layout };
  }

  // ==========================================================================
  // AniList / MAL / Kitsu
  // ==========================================================================

  /** @returns {Promise<string|null>} miruro id */
  async _fromExternal(kind, externalId, { priority = 'low' } = {}) {
    const result = await this.cache(`idmap:${kind}:${externalId}`, this._ttlFor('miruroId'), async () => {
      let lookupKind = kind;
      let lookupId = externalId;
      if (kind === 'kitsu') {
        const mapped = await this._kitsuMapping(externalId);
        if (!mapped) return { miruroId: null };
        ({ kind: lookupKind, id: lookupId } = mapped);
      }
      const matches = await this.api.lookupByExternalId(lookupKind, lookupId, { priority });
      const hit = matches.find(a => (a.external_ids?.[lookupKind] || []).includes(String(lookupId))) || matches[0];
      return { miruroId: hit?.id || null };
    });
    return result.miruroId;
  }

  async _kitsuMapping(kitsuId) {
    // Kitsu's JSON:API rejects any Accept other than application/vnd.api+json.
    const json = await this.fetchJson(`https://kitsu.app/api/edge/anime/${kitsuId}/mappings`, 'application/vnd.api+json');
    if (json === null) return null; // confirmed HTTP 404
    if (!Array.isArray(json?.data)) throw new Error('Malformed Kitsu mapping envelope');
    const mappings = json.data;
    const find = site => mappings.find(m => m?.attributes?.externalSite === site)?.attributes?.externalId;
    const anilist = find('anilist/anime');
    if (anilist && /^\d+$/.test(anilist)) return { kind: 'anilist', id: Number(anilist) };
    const mal = find('myanimelist/anime');
    if (mal && /^\d+$/.test(mal)) return { kind: 'mal', id: Number(mal) };
    return null;
  }

  // ==========================================================================
  // IMDb (Cinemeta)
  // ==========================================================================

  /**
   * Miruro entries sharing this IMDb id (one per season/cour), found by
   * searching Miruro for the Cinemeta title. Non-anime titles short-circuit.
   */
  async _imdbCandidates(imdbId, type, { priority = 'low' } = {}) {
    // Series lists change when a new season starts airing, so they are kept
    // for a day at most; movie mappings for the usual hit TTL.
    const ttl = (data) => {
      if (!data?.candidates?.length) return this.ttl.miss;
      return type === 'series' ? Math.min(this.ttl.hit, ONE_DAY) : this.ttl.hit;
    };
    // v2: entries linked by shared TVDB/TMDB ids are included (see below).
    const result = await this.cache(`idmap:imdb2:${type}:${imdbId}`, ttl, async () => {
      const json = await this.fetchJson(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`);
      if (json === null) return { candidates: [], anime: false }; // confirmed HTTP 404
      const meta = json?.meta;
      if (typeof meta?.name !== 'string' || !meta.name.trim() ||
          (meta.genres !== undefined && !Array.isArray(meta.genres))) {
        throw new Error('Malformed Cinemeta metadata envelope');
      }
      const genres = (meta.genres || []).map(g => String(g).toLowerCase());
      const looksAnime = genres.includes('animation') || genres.includes('anime');
      if (!looksAnime || (meta.country && !ANIME_COUNTRIES.test(meta.country))) {
        return { candidates: [], anime: false };
      }
      // Long franchises spread over many entries: keep paging while the
      // current page still contains this IMDb id (bounded).
      // Same normalized shape as user search, so both share cached pages.
      const filters = { q: normalizeSearch(meta.name), sort: '-popularity', is_adult: false };
      const candidates = [];
      const seen = [];
      for (let pageIndex = 0; pageIndex < MAX_SEARCH_PAGES; pageIndex++) {
        const page = await this.api.listAnimePage(filters, pageIndex, { priority });
        seen.push(...page.data);
        const matches = page.data.filter(a => (a.external_ids?.imdb || []).includes(imdbId));
        candidates.push(...matches.map(toCandidate));
        if (!matches.length || !page.has_more) break;
      }
      // Split releases (e.g. a Netflix "Part 2") often lack the IMDb id but
      // share the show's TVDB/TMDB id, and Miruro tags their episodes with
      // the same aired season and continuing absolute numbers. Without them,
      // Cinemeta's S1E14+ would find no episode.
      const shared = { tvdb: new Set(), tmdb_tv: new Set() };
      for (const a of seen) {
        if (!(a.external_ids?.imdb || []).includes(imdbId)) continue;
        for (const key of Object.keys(shared)) for (const v of a.external_ids?.[key] || []) shared[key].add(String(v));
      }
      const have = new Set(candidates.map(c => c.id));
      for (const a of seen) {
        if (have.has(a.id) || (a.external_ids?.imdb || []).length) continue;
        const linked = Object.keys(shared).some(key => (a.external_ids?.[key] || []).some(v => shared[key].has(String(v))));
        if (linked) { candidates.push(toCandidate(a)); have.add(a.id); }
      }
      return { candidates, anime: true };
    });
    this._rememberAnime(imdbId, result.anime === true || result.candidates.length > 0);
    return result.candidates;
  }

  async _fromImdbMovie(imdbId, opts) {
    const candidates = await this._imdbCandidates(imdbId, 'movie', opts);
    const movie = candidates.find(c => c.format === 'MOVIE') || candidates[0];
    return movie ? { id: movie.id, episode: 1 } : null;
  }

  /**
   * Cinemeta uses TVDB-style seasons. Miruro tags every episode with its
   * aired (TVDB) season and absolute number, so collect all episodes of the
   * requested season across the candidate entries and take the Nth.
   */
  async _fromImdbEpisode(imdbId, season, episode, { priority = 'low', knownCandidates } = {}) {
    if (season === 0) return null;
    const found = await this._imdbCandidates(imdbId, 'series', { priority });
    const candidates = [...new Map([...found, ...(knownCandidates || [])].map(c => [c.id, c])).values()];
    const result = await this._fromCandidates(candidates, season, episode, { priority, indexed: !!knownCandidates });
    return result === INCOMPLETE_SEASON ? null : result;
  }

  async _fromCandidates(input, season, episode, { priority = 'low', tmdb = null, indexed = false, kind, value } = {}) {
    if (season === 0 || !episode) return null;
    const candidates = input.filter(c => c.format !== 'MOVIE').filter(c => {
      const hints = (c.hints || []).filter(h => tmdb ? h.tmdb.includes(tmdb) && Number.isSafeInteger(h.season.tmdb)
        : Number.isSafeInteger(h.season.tvdb));
      return !hints.length || hints.some(h => (tmdb ? h.season.tmdb : h.season.tvdb) === season);
    }).sort((a, b) => a.seasonYear - b.seasonYear);
    if (!candidates.length) return null;

    // Check every relevant cour, but cap work in flight rather than truncating the franchise.
    const lists = new Array(candidates.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        const i = cursor++;
        const candidate = candidates[i];
        lists[i] = await this.api.listEpisodes(candidate.id, { priority, status: candidate.status });
      }
    };
    await Promise.all(Array.from({ length: Math.min(EPISODE_CONCURRENCY, candidates.length) }, worker));
    const rows = [];
    lists.forEach((episodes, order) => {
      for (const ep of seasonEpisodes(candidates[order], episodes)) {
        if (ep.kind === 'special' || !(ep.episode_number < 10000)) continue;
        rows.push({ id: candidates[order].id, order, ep });
      }
    });

    if (tmdb) {
      const hints = candidates.flatMap(c => c.hints || []).filter(h => h.tmdb.includes(tmdb));
      if (!hints.length) return null;
      const aligned = tmdbHintsAligned(hints);
      if (!aligned) {
        const hits = [];
        for (const candidate of candidates) for (const hint of candidate.hints || []) {
          if (!hint.tmdb.includes(tmdb) || hint.season.tmdb !== season || !(hint.season.tvdb > 0)) continue;
          const local = episode - (hint.offset.tmdb || 0);
          if (!(local > 0) || !Number.isSafeInteger(local)) continue;
          const row = rows.find(r => r.id === candidate.id && r.ep.episode_number === local &&
            r.ep.aired_season_number === hint.season.tvdb);
          if (row) hits.push({ id: row.id, episode: row.ep.episode_number });
        }
        const unique = [...new Map(hits.map(h => [h.id + ':' + h.episode, h])).values()];
        return unique.length === 1 ? unique[0] : null;
      }
    }

    const inSeason = orderSeason(rows.filter(r => r.ep.aired_season_number === season));
    if (!inSeason) return null;
    const bySeason = inSeason[episode - 1];
    if (indexed && season > 1 && inSeason.length) {
      const hit = indexedSeasonEpisode(inSeason, rows, candidates, season, episode);
      if (hit !== INCOMPLETE_SEASON && hit.id === bySeason?.id && hit.episode === bySeason.ep.episode_number &&
          !datesRunBackwards(inSeason, episode - 1)) return hit;
      // A crossover special can shift every later absolute number by one.
      if (this.aniZip && (kind === 'imdb' || kind === 'tvdb')) {
        const prior = hit === INCOMPLETE_SEASON ? null : hit;
        const verified = await this.aniZip.match(candidates, rows, kind, value, season, episode, prior);
        // Do not resurrect a contradicted coordinate via the IMDb search fallback.
        if (verified || prior) return verified;
      }
      return hit;
    }
    if (bySeason) {
      // A continuing S1 absolute range can expose a cour missing from the index.
      const absolute = inSeason.map(r => r.ep.absolute_number);
      const continuousOrder = absolute.every((n, i) => Number.isFinite(n) && n > 0 && (!i || n > absolute[i - 1]));
      if (season === 1 && continuousOrder && bySeason.ep.absolute_number !== episode) {
        if (tmdb && this.tmdbEpisodes) return this.tmdbEpisodes.match(tmdb, season, episode, candidates, this.api, priority);
        if (this.aniZip && (kind === 'imdb' || kind === 'tvdb')) {
          const verified = await this.aniZip.match(candidates, rows, kind, value, season, episode);
          if (verified) return verified;
        }
        return indexed ? INCOMPLETE_SEASON : null;
      }
      return { id: bySeason.id, episode: bySeason.ep.episode_number };
    }

    // Only when Miruro has no season tags at all, and only for season 1:
    // treat the request as an absolute episode number (long-runners listed
    // as one season). Cinemeta numbers restart each season, so S2E5 is not
    // absolute episode 5.
    if (indexed && inSeason.length) return INCOMPLETE_SEASON;
    const hasSeasonData = rows.some(r => r.ep.aired_season_number != null);
    if (hasSeasonData || season !== 1) return null;
    const byAbsolute = rows.find(r => r.ep.absolute_number === episode);
    if (byAbsolute) return { id: byAbsolute.id, episode: byAbsolute.ep.episode_number };
    // Last resort: a single entry with no season information at all.
    if (candidates.length === 1) return { id: candidates[0].id, episode };
    return null;
  }
}

/**
 * Small JSON GET for third-party metadata (Cinemeta, Kitsu).
 * Returns null only for a confirmed absence (404); transport errors, timeouts
 * and 5xx throw, so callers don't cache a temporary outage as "not anime".
 */
function createFetchJson(logger, timeoutMs = 10000) {
  return async (url, accept = 'application/json') => {
    let res;
    try {
      res = await fetch(url, {
        headers: { Accept: accept, 'User-Agent': 'stremio-addon-miruro' },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      logger.warn('Metadata lookup failed', { host: new URL(url).host, error: err.message });
      throw err;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
    return res.json();
  };
}

module.exports = IdResolver;
module.exports.createFetchJson = createFetchJson;

module.exports.orderSeason = orderSeason;
module.exports.seasonEpisodes = seasonEpisodes;

module.exports.tmdbHintsAligned = tmdbHintsAligned;

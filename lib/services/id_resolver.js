/**
 * Resolve external video IDs through IdIndex first, then the existing IMDb
 * (Cinemeta) and AniList/MAL/Kitsu fallbacks when the index has no candidates.
 * Season-based requests share the guarded Miruro episode/cour ordering below.
 */

const { parseId, normalizeSearch } = require('../constants');

const MAX_SEASON_CANDIDATES = 12;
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
  constructor({ api, index, cacheWrap, fetchJson, logger, ttl }) {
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
   *   request is waiting, so lookups don't queue behind catalog crawling
   * @returns {Promise<{ id: string, episode: number } | null>}
   */
  async resolve(type, id, { priority = 'low' } = {}) {
    const opts = { priority };
    if (typeof id !== 'string') return null;

    const native = parseId(id);
    if (native) return { id: native.id, episode: native.episode || 1 };

    const parsed = IdResolver.parseExternal(type, id);
    if (!parsed) return null;
    const { kind, value, season, episode, local, movie } = parsed;
    const candidates = await this.index?.lookup(kind, value) || [];
    if (candidates.length) {
      if (kind === 'imdb') this._rememberAnime(value, true);
      candidates.sort((a, b) => a.seasonYear - b.seasonYear);
      if (movie || episode == null) {
        const hit = candidates.find(c => movie ? c.format === 'MOVIE' : c.format !== 'MOVIE') || candidates[0];
        return { id: hit.id, episode: 1 };
      }
      if (local) {
        const direct = candidates.filter(c => c.links[kind]?.includes(value));
        const own = direct.filter(c => c.external_ids[kind]?.includes(value));
        const preferred = own.length ? own : direct;
        if (preferred.length === 1) return { id: preferred[0].id, episode };
        if (['anilist', 'mal', 'kitsu'].includes(kind)) {
          const id = await this._fromExternal(kind, Number(value), opts);
          return id ? { id, episode } : null;
        }
        return null;
      }
      return this._fromCandidates(candidates, season, episode, { ...opts, tmdb: kind === 'tmdb_tv' ? value : null });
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
  async _fromImdbEpisode(imdbId, season, episode, { priority = 'low' } = {}) {
    if (season === 0) return null;
    return this._fromCandidates(await this._imdbCandidates(imdbId, 'series', { priority }), season, episode, { priority });
  }

  async _fromCandidates(input, season, episode, { priority = 'low', tmdb = null } = {}) {
    if (season === 0 || !episode) return null;
    const candidates = input.filter(c => c.format !== 'MOVIE').sort((a, b) => a.seasonYear - b.seasonYear);
    // Truncating candidates would silently shift a missing cour.
    if (candidates.length > MAX_SEASON_CANDIDATES) return null;
    if (!candidates.length) return null;

    // A missing cour would shift positional mapping onto the wrong episode,
    // so any failure here fails the whole resolution (uncached). The lists
    // are independent, so fetch them together.
    const lists = await Promise.all(candidates.map(candidate =>
      this.api.listEpisodes(candidate.id, { priority, status: candidate.status })));
    const rows = [];
    lists.forEach((episodes, order) => {
      for (const ep of episodes) {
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
    if (bySeason) {
      // A continuing S1 absolute range can expose a cour missing from the index.
      const absolute = inSeason.map(r => r.ep.absolute_number);
      const continuousOrder = absolute.every((n, i) => Number.isFinite(n) && n > 0 && (!i || n > absolute[i - 1]));
      if (season === 1 && continuousOrder && bySeason.ep.absolute_number !== episode) return null;
      return { id: bySeason.id, episode: bySeason.ep.episode_number };
    }

    // Only when Miruro has no season tags at all, and only for season 1:
    // treat the request as an absolute episode number (long-runners listed
    // as one season). Cinemeta numbers restart each season, so S2E5 is not
    // absolute episode 5.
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

module.exports.tmdbHintsAligned = tmdbHintsAligned;

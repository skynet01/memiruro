/**
 * Maps the IDs other Stremio addons use onto Miruro anime + episode, so
 * Miruro streams show up when a user opens a title from Cinemeta search
 * (IMDb ids) or an anime metadata addon (Kitsu / MyAnimeList / AniList ids).
 *
 *   miruro:<id>[:<ep>]        native
 *   anilist:<id>[:<ep>]       Miruro lookup  (anilist_id_in)
 *   mal:<id>[:<ep>]           Miruro lookup  (mal_id_in)
 *   kitsu:<id>[:<ep>]         Kitsu mappings -> AniList / MAL -> lookup
 *   tt<id>[:<season>:<ep>]    Cinemeta title -> Miruro search filtered by
 *                             IMDb id -> season/episode via aired_season_number
 *
 * Every mapping (including "not anime / not found") is cached, so an
 * unrelated title costs upstream calls at most once per cache period.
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
  constructor({ api, cacheWrap, fetchJson, logger, ttl }) {
    this.api = api;
    this.cache = cacheWrap;
    this.fetchJson = fetchJson;
    this.logger = logger;
    this.ttl = ttl;
  }

  /** Cache hits long, misses (not anime / unmapped) for less. */
  _ttlFor(field) {
    return (data) => {
      const value = data?.[field];
      return (Array.isArray(value) ? value.length : value) ? this.ttl.hit : this.ttl.miss;
    };
  }

  /** Stream id prefixes this resolver understands (for the manifest). */
  static get prefixes() {
    return ['miruro:', 'tt', 'kitsu:', 'mal:', 'anilist:'];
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

    const [prefix, rawId, ...rest] = id.split(':');
    const numbers = parseNumbers(rest);
    if (!numbers) return null;

    if (prefix === 'anilist' || prefix === 'mal' || prefix === 'kitsu') {
      if (!/^\d+$/.test(rawId || '')) return null;
      const miruroId = await this._fromExternal(prefix, Number(rawId), opts);
      if (!miruroId) return null;
      return { id: miruroId, episode: numbers[0] || 1 };
    }

    if (/^tt\d+$/.test(prefix)) {
      // tt<id>:<season>:<episode> has no separate id segment.
      const imdbNumbers = rawId === undefined ? [] : parseNumbers([rawId, ...rest]);
      if (!imdbNumbers) return null;
      if (type === 'movie' || imdbNumbers.length === 0) return this._fromImdbMovie(prefix, opts);
      const [season, episode] = imdbNumbers;
      if (!episode) return null;
      return this._fromImdbEpisode(prefix, season, episode, opts);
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
      if (json === null) return { candidates: [] }; // confirmed HTTP 404
      const meta = json?.meta;
      if (typeof meta?.name !== 'string' || !meta.name.trim() ||
          (meta.genres !== undefined && !Array.isArray(meta.genres))) {
        throw new Error('Malformed Cinemeta metadata envelope');
      }
      const genres = (meta.genres || []).map(g => String(g).toLowerCase());
      const looksAnime = genres.includes('animation') || genres.includes('anime');
      if (!looksAnime || (meta.country && !ANIME_COUNTRIES.test(meta.country))) {
        return { candidates: [] };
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
      return { candidates };
    });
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
    const candidates = (await this._imdbCandidates(imdbId, 'series', { priority }))
      .filter(c => c.format !== 'MOVIE')
      .sort((a, b) => a.seasonYear - b.seasonYear)
      .slice(0, MAX_SEASON_CANDIDATES);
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

    const inSeason = orderSeason(rows.filter(r => r.ep.aired_season_number === season));
    if (!inSeason) return null;
    const bySeason = inSeason[episode - 1];
    if (bySeason) return { id: bySeason.id, episode: bySeason.ep.episode_number };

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

/**
 * Catalog definitions, genres and ID helpers.
 */

const ID_PREFIX = 'miruro:';
const CONTENT_TYPE = 'anime';

// AniList genres as used by the site's filter UI (Hentai deliberately omitted).
const GENRES = [
  'Action', 'Adventure', 'Comedy', 'Drama', 'Ecchi', 'Fantasy', 'Horror',
  'Mahou Shoujo', 'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance',
  'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller'
];

/**
 * Each catalog maps to one upstream query shape. Every shape is sent with
 * limit=15 (the only page size the API accepts for all of them).
 *
 * `search: true` is declared on one catalog only, so a Stremio search returns
 * one row instead of a duplicate row per catalog.
 */
const CATALOGS = [
  {
    id: 'miruro_trending',
    name: 'Miruro Trending',
    source: 'trending',
    genre: false
  },
  {
    id: 'miruro_popular',
    name: 'Miruro Most Popular',
    filters: { sort: '-popularity' },
    genre: true,
    search: true
  },
  {
    id: 'miruro_top_rated',
    name: 'Miruro Top Rated',
    filters: { sort: '-score' },
    genre: true
  },
  {
    // Newest titles that already have watchable (subbed) episodes.
    id: 'miruro_newest',
    name: 'Miruro Newest',
    filters: { tracks_in: 'sub', sort: '-started_on' },
    genre: true
  },
  {
    id: 'miruro_airing',
    name: 'Miruro Airing Now',
    filters: { status: 'RELEASING', sort: '-popularity' },
    genre: true
  },
  {
    id: 'miruro_updated',
    name: 'Miruro Recently Updated',
    filters: { sort: '-updated_at' },
    genre: true
  },
  {
    id: 'miruro_movies',
    name: 'Miruro Movies',
    filters: { format: 'MOVIE', sort: '-score' },
    genre: true
  },
  {
    id: 'miruro_dubbed',
    name: 'Miruro Dubbed',
    filters: { tracks_in: 'dub', sort: '-popularity' },
    genre: true
  },
  {
    id: 'miruro_upcoming',
    name: 'Miruro Upcoming',
    filters: { status: 'NOT_YET_RELEASED', sort: '-popularity' },
    genre: true
  }
];

const TRACK_LABELS = {
  sub: 'Hard Sub',
  ssub: 'Soft Sub',
  dub: 'Dub',
  raw: 'Raw'
};

// Order streams are listed in, best first.
const TRACK_ORDER = ['sub', 'ssub', 'dub', 'raw'];

/** AniList-style season for a date (Winter = Jan-Mar ... Fall = Oct-Dec). */
function currentSeason(date = new Date()) {
  const month = date.getUTCMonth();
  const season = ['WINTER', 'SPRING', 'SUMMER', 'FALL'][Math.floor(month / 3)];
  return { season, year: date.getUTCFullYear() };
}

function toMetaId(miruroId) {
  return `${ID_PREFIX}${miruroId}`;
}

/** Miruro ids are URL-safe base64-ish strings; they never contain ':'. */
function isMiruroId(id) {
  return typeof id === 'string' && id.startsWith(ID_PREFIX) && id.length > ID_PREFIX.length;
}

/**
 * Parse `miruro:<id>` or `miruro:<id>:<episode>`.
 * @returns {{ id: string, episode: number|null } | null}
 */
function parseId(stremioId) {
  if (!isMiruroId(stremioId)) return null;
  const [, id, ep] = stremioId.split(':');
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  if (ep === undefined) return { id, episode: null };
  const episode = Number(ep);
  if (!Number.isSafeInteger(episode) || episode < 1) return null;
  return { id, episode };
}

module.exports = {
  ID_PREFIX,
  CONTENT_TYPE,
  GENRES,
  CATALOGS,
  TRACK_LABELS,
  TRACK_ORDER,
  currentSeason,
  toMetaId,
  isMiruroId,
  parseId
};

/**
 * Catalog definitions, genres and ID helpers.
 */

const ID_PREFIX = 'miruro:';
const CONTENT_TYPE = 'anime';

const DEFAULT_NAME = '{addon}\n{option} {resolution}';
const DEFAULT_DESCRIPTION = '{backup}\n{flag} {audio}{burned}\n{video} {audioformat}\n{sublanguages}\n⌚ {duration}';
const TAGS = {
  addon: 'Addon name (Miruro)',
  option: 'Original, Dub or Multi-audio',
  flag: 'Audio language flag(s), e.g. 🇯🇵 or 🇬🇧',
  audio: 'Japanese audio or English dub',
  burned: '", English subtitles burned in" when they are',
  resolution: 'Best resolution: 4K, 1080p, 720p, 480p',
  tags: 'Video tags: resolution, HDR, DV, HEVC, AV1',
  audiotags: 'Audio codec and channels, e.g. DD+ 2.0, FLAC 2.0, AAC 5.1',
  video: 'Video format with emoji, e.g. 🎞️ 1080p HEVC HDR (empty without resolution)',
  audioformat: 'Audio codec and channels with emoji, e.g. 🔊 AAC 2.0 (empty when unknown)',
  quality: 'Your quality setting (Auto, Best, up to 1080p...)',
  duration: 'Episode length, e.g. 24 min',
  provider: 'Source picked for this entry, when known',
  backup: '"Backup 1", "Backup 2" on Direct backup entries',
  route: 'Direct, Server or Cloudflare',
  subtitles: 'Subtitle track count, e.g. 18 subtitles',
  sublanguages: 'Included subtitle languages, e.g. 💬 English, Spanish (up to three, then +N)',
  skip: 'Intro and outro times for the selected source'
};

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
    key: 'trending',
    name: 'Miruro Trending',
    source: 'trending',
    genre: false,
    defaultOn: true
  },
  {
    id: 'miruro_popular',
    key: 'popular',
    name: 'Miruro Most Popular',
    filters: { sort: '-popularity' },
    genre: true,
    search: true,
    defaultOn: true
  },
  {
    id: 'miruro_top_rated',
    key: 'top',
    name: 'Miruro Top Rated',
    filters: { sort: '-score' },
    genre: true,
    defaultOn: true
  },
  {
    // Newest titles that already have watchable (subbed) episodes.
    id: 'miruro_newest',
    key: 'newest',
    name: 'Miruro Newest',
    filters: { tracks_in: 'sub', sort: '-started_on' },
    genre: true,
    defaultOn: true
  },
  {
    id: 'miruro_airing',
    key: 'airing',
    name: 'Miruro Airing Now',
    filters: { status: 'RELEASING', sort: '-popularity' },
    genre: true,
    defaultOn: true
  },
  {
    id: 'miruro_movies',
    key: 'movies',
    name: 'Miruro Movies',
    filters: { format: 'MOVIE', sort: '-score' },
    genre: true,
    defaultOn: true
  },
  {
    // Off by default: overlaps Airing Now and Newest.
    id: 'miruro_updated',
    key: 'updated',
    name: 'Miruro Recently Updated',
    filters: { sort: '-updated_at' },
    genre: true,
    defaultOn: false
  }
];

/**
 * Search-only catalog, added to an install's manifest when none of its
 * chosen shelves carries search (so hiding Most Popular keeps search).
 */
const SEARCH_CATALOG = {
  id: 'miruro_search',
  key: 'search',
  name: 'Miruro',
  filters: { sort: '-popularity' },
  genre: false,
  search: true,
  searchOnly: true
};

/**
 * Catalogs Stremio calls for the library: the calendar (calendarVideosIds)
 * and new-episode notifications (lastVideosIds). Required extras keep them
 * off the board. Always in the manifest.
 */
const LIBRARY_CATALOGS = [
  { id: 'miruro_calendar', name: 'Miruro calendar', libraryExtra: 'calendarVideosIds' },
  { id: 'miruro_last_videos', name: 'Miruro new episodes', libraryExtra: 'lastVideosIds' }
];

const ROUTES = ['server', 'cloudflare', 'direct'];

const QUALITIES = ['auto', 'best', '1080', '720', '480'];
const ENTRY_KINDS = ['original', 'dub', 'multi'];
const DEFAULT_ORDER = ['original', 'dub'];

function parseOrder(raw) {
  if (typeof raw !== 'string') return DEFAULT_ORDER;
  const order = [...new Set(raw.split(',').map(s => s.trim()).filter(k => ENTRY_KINDS.includes(k)))];
  return order.length ? order : DEFAULT_ORDER;
}
const SUBTITLE_MODES = ['both', 'playlist', 'stremio'];
const DEFAULT_SUBTITLE_LANGUAGES = ['en', 'es'];
// ISO 639-1 codes, including languages outside the provider's common set.
const SUBTITLE_LANGUAGES = ('aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu').split(' ');

function parseSubtitleLanguages(raw) {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'all') return 'all';
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const languages = [...new Set(values.filter(value => typeof value === 'string')
    .map(value => value.trim().toLowerCase()).filter(value => SUBTITLE_LANGUAGES.includes(value)))].slice(0, 10);
  return languages.length ? languages : [...DEFAULT_SUBTITLE_LANGUAGES];
}
const SKIP_MODES = ['off', 'intro', 'intro+outro'];

/**
 * Normalise the user config from the install URL.
 * @returns {{ audio, route, shelves, quality, subs, sublangs, skip, name, desc }}
 */
function parseUserConfig(raw = {}) {
  const { sanitizeTemplate } = require('./transformers/stream_format');
  const audio = ['sub', 'dub'].includes(raw.audio) ? raw.audio : 'all';
  const route = ROUTES.includes(raw.route) ? raw.route : null;
  const known = new Set(CATALOGS.map(c => c.key));
  let shelves = typeof raw.shelves === 'string'
    ? raw.shelves.split(',').map(s => s.trim()).filter(k => known.has(k))
    : null;
  if (!shelves || !shelves.length) shelves = CATALOGS.filter(c => c.defaultOn).map(c => c.key);
  return {
    audio,
    route,
    shelves,
    quality: QUALITIES.includes(raw.quality) ? raw.quality : 'auto',
    // Entry order; 'multi' (one entry with both audio tracks) only when listed.
    order: parseOrder(raw.order),
    subs: SUBTITLE_MODES.includes(raw.subs) ? raw.subs : 'playlist',
    sublangs: parseSubtitleLanguages(raw.sublangs),
    skip: SKIP_MODES.includes(raw.skip) ? raw.skip : 'off',
    name: sanitizeTemplate(raw.name, DEFAULT_NAME),
    desc: sanitizeTemplate(raw.desc, DEFAULT_DESCRIPTION)
  };
}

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

/**
 * Search text as sent upstream and used in cache keys: lowercased, single
 * spaces, at most 100 characters, so "Frieren" and "frieren " share one
 * upstream call and one cache entry.
 */
function normalizeSearch(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 100).trim();
}

module.exports = {
  DEFAULT_NAME,
  DEFAULT_DESCRIPTION,
  TAGS,
  normalizeSearch,
  SEARCH_CATALOG,
  LIBRARY_CATALOGS,
  ROUTES,
  QUALITIES,
  SUBTITLE_MODES,
  DEFAULT_SUBTITLE_LANGUAGES,
  SUBTITLE_LANGUAGES,
  parseSubtitleLanguages,
  ENTRY_KINDS,
  DEFAULT_ORDER,
  parseUserConfig,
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

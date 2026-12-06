/**
 * Miruro anime records -> Stremio meta objects.
 */

const { CONTENT_TYPE, toMetaId } = require('../constants');
const config = require('../config');

const MAX_REGULAR_EPISODE = 10000;

/** TMDB serves `original` (multi-MB) by default; ask for a sensible size. */
function sized(url, size) {
  return typeof url === 'string' ? url.replace('image.tmdb.org/t/p/original/', `image.tmdb.org/t/p/${size}/`) : url;
}

function title(anime) {
  const t = anime?.title || {};
  return t.english || t.romaji || t.native || 'Untitled';
}

/** Strip the light HTML AniList descriptions carry. */
function cleanDescription(text) {
  if (!text) return undefined;
  return String(text)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function releaseInfo(anime) {
  const start = anime.season_year || (anime.started_on ? Number(String(anime.started_on).slice(0, 4)) : null);
  if (!start) return undefined;
  if (anime.status === 'RELEASING') return `${start}-`;
  const end = anime.ended_on ? Number(String(anime.ended_on).slice(0, 4)) : null;
  return end && end !== start ? `${start}-${end}` : String(start);
}

function formatLabel(format) {
  const labels = { TV: 'TV', TV_SHORT: 'TV Short', MOVIE: 'Movie', SPECIAL: 'Special', OVA: 'OVA', ONA: 'ONA', MUSIC: 'Music' };
  return labels[format] || format;
}

/** ISO time for a date string, or null when it doesn't parse. */
function isoTime(value) {
  if (value == null || value === '') return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

/** Compact meta used in catalog rows. */
function toCatalogMeta(anime) {
  const meta = {
    id: toMetaId(anime.id),
    type: CONTENT_TYPE,
    name: title(anime),
    // A blank tile is worse than the addon logo for titles without a cover.
    poster: anime.cover_url || config.buildFullUrl(config.addon.logo) || undefined,
    posterShape: 'poster',
    background: sized(anime.background_url, 'w1280') || anime.banner_url || anime.cover_url || undefined,
    // TMDB logos default to `original` (up to ~650 KB); w500 is plenty.
    logo: sized(anime.logo_url, 'w500') || undefined,
    description: cleanDescription(anime.description),
    releaseInfo: releaseInfo(anime)
  };
  if (Array.isArray(anime.genres) && anime.genres.length) meta.genres = anime.genres;
  return meta;
}

function toVideo(anime, episode) {
  const number = episode.episode_number;
  const video = {
    id: `${toMetaId(anime.id)}:${number}`,
    title: episode.title ? `${number}. ${episode.title}` : `Episode ${number}`,
    season: 1,
    episode: number,
    number,
    thumbnail: sized(episode.thumbnail_url, 'w500') || sized(anime.background_url, 'w780') || anime.banner_url || anime.cover_url || undefined,
    overview: episode.synopsis || undefined
  };
  if (episode.aired_on) {
    const released = new Date(`${episode.aired_on}T00:00:00Z`);
    if (!Number.isNaN(released.getTime())) video.released = released.toISOString();
  }
  return video;
}

/**
 * Episodes the API knows about but has no rows for (e.g. just aired) still
 * need a video entry so Stremio can request streams for them.
 */
function availableEpisodeCount(anime) {
  const counts = anime.episode_counts || {};
  return Math.max(0, counts.sub || 0, counts.dub || 0, counts.raw || 0);
}

/** Cross-links to AniList, MyAnimeList and IMDb from the record's external ids. */
function externalLinks(anime, { genreLink } = {}) {
  const ids = anime.external_ids || {};
  const first = key => (ids[key] || []).find(v => /^[\w-]+$/.test(String(v)));
  const links = [];
  const anilist = first('anilist');
  const mal = first('mal');
  const imdb = first('imdb');
  const anilistUrl = anilist && `https://anilist.co/anime/${anilist}`;
  const malUrl = mal && `https://myanimelist.net/anime/${mal}`;
  if (anilistUrl) {
    links.push({ name: 'AniList', category: 'Links', url: anilistUrl });
    if (Number.isFinite(anime.average_score) && anime.average_score > 0) {
      links.push({ name: `AniList ${(anime.average_score / 10).toFixed(1)}`, category: 'Ratings', url: anilistUrl });
    }
  }
  if (malUrl) {
    links.push({ name: 'MyAnimeList', category: 'Links', url: malUrl });
    if (Number.isFinite(anime.mal_score) && anime.mal_score > 0) {
      links.push({ name: `MAL ${anime.mal_score.toFixed(2)}`, category: 'Ratings', url: malUrl });
    }
  }
  if (imdb) links.push({ name: 'IMDb', category: 'Links', url: `https://www.imdb.com/title/${imdb}/` });
  for (const genre of anime.genres || []) {
    const url = (genreLink && genreLink(genre)) || `https://anilist.co/search/anime?genres=${encodeURIComponent(genre)}`;
    links.push({ name: genre, category: 'Genres', url });
  }
  return links;
}

function voiceCast(characters) {
  const credits = [];
  const ordered = [...characters].sort((a, b) => Number(b?.role === 'MAIN') - Number(a?.role === 'MAIN'));
  for (const character of ordered) {
    const actor = character?.voice_actors?.find(actor => actor?.language === 'Japanese' && actor.name);
    if (!actor) continue;
    credits.push({ name: actor.name, character: character.name?.full || character.name?.native || null, photo: actor.image_url || null });
    if (credits.length === 10) break;
  }
  return credits;
}

/**
 * IMDb season for this entry's episodes when the mapping is certain.
 * Only season 1 qualifies: for a later season one entry can't tell where
 * its season starts (a second cour tagged season 2 that begins at absolute
 * 25 looks like one beginning at 13), and wrong coordinates are worse than none.
 */
function imdbVideoSeason(anime, episodes, imdb) {
  if (!/^tt\d+$/.test(imdb || '') || anime.format === 'MOVIE' || !episodes.size) return null;
  if (Object.values(anime.title || {}).some(name => /\b(?:part|cour)\s*[-:]?\s*(?:\d+|[ivx]+)\b/i.test(name))) return null;
  const first = episodes.get(1);
  const season = first?.aired_season_number;
  if (season !== 1 || first.absolute_number > 1) return null;
  for (let n = 1; n <= episodes.size; n++) {
    const ep = episodes.get(n);
    if (ep?.aired_season_number !== season) return null;
    if (first.absolute_number != null && ep.absolute_number !== first.absolute_number + n - 1) return null;
  }
  return season;
}

/**
 * Full meta for the detail page.
 * @param {object} [opts] - { genreLink: (genre) => url }
 */
function toFullMeta(anime, episodes = [], opts = {}) {
  const meta = toCatalogMeta(anime);

  const byNumber = new Map();
  for (const ep of episodes) {
    // Specials are numbered 20001+ upstream and have no playable sources.
    if (Number.isSafeInteger(ep?.episode_number) && ep.episode_number > 0 &&
        ep.episode_number < MAX_REGULAR_EPISODE && ep.kind !== 'special') {
      byNumber.set(ep.episode_number, ep);
    }
  }
  let total = Math.max(availableEpisodeCount(anime), byNumber.size ? Math.max(...byNumber.keys()) : 0);
  total = Math.min(total, 5000);
  const available = availableEpisodeCount(anime);
  const imdb = (anime.external_ids?.imdb || [])[0];
  const imdbSeason = imdbVideoSeason(anime, byNumber, imdb);
  const next = anime.next_airing;
  // Rows only carry a date; the schedule has the broadcast time.
  const nextAirAt = Number.isSafeInteger(next?.episode_number) ? isoTime(next.air_at) : null;
  const videos = [];
  for (let n = 1; n <= total; n++) {
    const video = toVideo(anime, byNumber.get(n) || { episode_number: n });
    if (nextAirAt && n === next.episode_number) video.released = nextAirAt;
    if (imdbSeason && byNumber.has(n)) {
      Object.assign(video, { imdb_id: imdb, imdbSeason, imdbEpisode: n });
    }
    // Listed but not out yet (no sources): show as upcoming, not playable.
    if (available > 0 && n > available) video.available = false;
    videos.push(video);
  }
  // Next scheduled episode, so Stremio shows it as upcoming (with its date).
  // An unparsable date skips it instead of failing the whole meta.
  if (nextAirAt && next.episode_number > total && next.episode_number <= total + 1) {
    const upcoming = toVideo(anime, { episode_number: next.episode_number });
    upcoming.released = nextAirAt;
    upcoming.available = false;
    videos.push(upcoming);
  }
  meta.videos = videos;

  if (anime.episode_duration_minutes) meta.runtime = `${anime.episode_duration_minutes} min`;
  if (anime.country_of_origin) meta.country = anime.country_of_origin;
  // Some ids arrive with stray whitespace (e.g. a trailing tab).
  const trailer = String(anime.trailer_youtube_id || '').trim();
  if (/^[\w-]{6,20}$/.test(trailer)) {
    meta.trailers = [{ source: trailer, type: 'Trailer' }];
    meta.trailerStreams = [{ title: 'Trailer', ytId: trailer }];
  }
  // Nuvio and some clients use a wide image for rows (not the portrait cover).
  if (meta.background && meta.background !== anime.cover_url) meta.landscapePoster = meta.background;

  const links = externalLinks(anime, opts);
  if (links.length) meta.links = links;
  if (imdb) meta.imdb_id = imdb;

  const cast = voiceCast(opts.characters || []);
  if (cast.length) {
    meta.cast = [...new Set(cast.map(credit => credit.name))];
    meta.app_extras = { cast };
  }

  const studios = (anime.studios || []).filter(s => s.is_animation_studio || s.is_main).map(s => s.name);
  if (studios.length) meta.director = studios;
  if (anime.format && meta.releaseInfo) meta.releaseInfo = `${meta.releaseInfo} · ${formatLabel(anime.format)}`;

  // Single-episode titles (movies) open straight into playback.
  if (videos.length === 1) {
    meta.behaviorHints = { defaultVideoId: videos[0].id };
  }
  return meta;
}

module.exports = {
  externalLinks,
  title,
  cleanDescription,
  toCatalogMeta,
  toFullMeta,
  toVideo,
  availableEpisodeCount
};

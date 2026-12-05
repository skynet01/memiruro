/**
 * Miruro anime records -> Stremio meta objects.
 */

const { CONTENT_TYPE, toMetaId } = require('../constants');

const MAX_REGULAR_EPISODE = 10000;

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

function rating(anime) {
  if (typeof anime.average_score === 'number' && anime.average_score > 0) {
    return (anime.average_score / 10).toFixed(1);
  }
  if (typeof anime.mal_score === 'number' && anime.mal_score > 0) {
    return anime.mal_score.toFixed(1);
  }
  return undefined;
}

function formatLabel(format) {
  const labels = { TV: 'TV', TV_SHORT: 'TV Short', MOVIE: 'Movie', SPECIAL: 'Special', OVA: 'OVA', ONA: 'ONA', MUSIC: 'Music' };
  return labels[format] || format;
}

/** Compact meta used in catalog rows. */
function toCatalogMeta(anime) {
  const meta = {
    id: toMetaId(anime.id),
    type: CONTENT_TYPE,
    name: title(anime),
    poster: anime.cover_url || undefined,
    posterShape: 'poster',
    background: anime.background_url || anime.banner_url || undefined,
    logo: anime.logo_url || undefined,
    description: cleanDescription(anime.description),
    releaseInfo: releaseInfo(anime),
    imdbRating: rating(anime)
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
    thumbnail: episode.thumbnail_url || anime.banner_url || anime.cover_url || undefined,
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
  if (anilist) links.push({ name: 'AniList', category: 'Links', url: `https://anilist.co/anime/${anilist}` });
  if (mal) links.push({ name: 'MyAnimeList', category: 'Links', url: `https://myanimelist.net/anime/${mal}` });
  if (imdb) links.push({ name: 'IMDb', category: 'Links', url: `https://www.imdb.com/title/${imdb}/` });
  for (const genre of anime.genres || []) {
    const url = (genreLink && genreLink(genre)) || `https://anilist.co/search/anime?genres=${encodeURIComponent(genre)}`;
    links.push({ name: genre, category: 'Genres', url });
  }
  return links;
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
  const total = Math.max(availableEpisodeCount(anime), byNumber.size ? Math.max(...byNumber.keys()) : 0);
  const videos = [];
  for (let n = 1; n <= total; n++) {
    videos.push(toVideo(anime, byNumber.get(n) || { episode_number: n }));
  }
  meta.videos = videos;

  if (anime.episode_duration_minutes) meta.runtime = `${anime.episode_duration_minutes} min`;
  if (anime.country_of_origin) meta.country = anime.country_of_origin;
  if (anime.trailer_youtube_id) {
    meta.trailers = [{ source: anime.trailer_youtube_id, type: 'Trailer' }];
  }

  const links = externalLinks(anime, opts);
  if (links.length) meta.links = links;
  const imdb = (anime.external_ids?.imdb || [])[0];
  if (imdb) meta.imdb_id = imdb;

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

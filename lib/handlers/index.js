/**
 * Stremio resource handlers. Each returns an empty-but-valid response on
 * error so one upstream blip never breaks the Stremio UI.
 */

const constants = require('../constants');
const { toCatalogMeta, toFullMeta } = require('../transformers/meta_transformer');
const { toStremioStreams } = require('../transformers/stream_transformer');

class CatalogHandler {
  constructor(apiClient, logger, config) {
    this.api = apiClient;
    this.logger = logger;
    this.config = config;
    this.catalogs = new Map(constants.CATALOGS.map(c => [c.id, c]));
  }

  async handle({ id, extra = {} }) {
    const catalog = this.catalogs.get(id);
    if (!catalog) return { metas: [] };
    try {
      const skip = Math.max(0, Number(extra.skip) || 0);
      const items = catalog.source === 'trending'
        ? await this._trending(skip)
        : await this._list(catalog, extra, skip);
      return {
        // No post-filtering: Stremio's next skip is the count we return, so a
        // short page would make it re-request the same upstream page. Adult
        // titles are already hidden upstream unless the opt-in header is sent.
        metas: items.map(toCatalogMeta),
        cacheMaxAge: this.config.cache.ttl.catalog,
        staleRevalidate: 6 * 60 * 60,
        staleError: 24 * 60 * 60
      };
    } catch (err) {
      this.logger.error('Catalog handler error', { catalog: id, error: err.message });
      return { metas: [] };
    }
  }

  async _trending(skip) {
    const { season, year } = constants.currentSeason();
    const all = await this.api.trendingSeason(season, year);
    const pageSize = this.config.api.pageSize * 2;
    return all.slice(skip, skip + pageSize);
  }

  async _list(catalog, extra, skip) {
    const search = typeof extra.search === 'string' ? extra.search.trim() : '';
    const genre = constants.GENRES.includes(extra.genre) ? extra.genre : null;

    let filters;
    if (search) {
      if (!catalog.search) return [];
      // Same shape the site's search page sends.
      filters = { q: search.slice(0, 100), sort: '-popularity', is_adult: false };
      if (genre) filters.genre_all = genre;
    } else {
      filters = { ...catalog.filters };
      if (genre && catalog.genre) filters.genre_all = genre;
    }

    // Exactly items [skip, skip + pageSize): works whether the client steps
    // by items received (current Stremio) or by fixed page sizes.
    return this.api.listAnimeWindow(filters, skip);
  }
}

class MetaHandler {
  constructor(apiClient, logger, config) {
    this.api = apiClient;
    this.logger = logger;
    this.config = config;
    // Genre chips open this addon's Most Popular shelf filtered by that genre.
    const manifestUrl = encodeURIComponent(`${config.getPublicUrl()}/manifest.json`);
    this._genreLink = genre => constants.GENRES.includes(genre)
      ? `stremio:///discover/${manifestUrl}/${constants.CONTENT_TYPE}/miruro_popular?genre=${encodeURIComponent(genre)}`
      : undefined;
  }

  async handle({ id }) {
    const parsed = constants.parseId(id);
    if (!parsed) return { meta: null };
    try {
      const [anime, episodes] = await Promise.all([
        this.api.getAnime(parsed.id),
        this.api.listEpisodes(parsed.id).catch((err) => {
          this.logger.warn('Episode list failed, using episode counts', { id: parsed.id, error: err.message });
          return [];
        })
      ]);
      if (!anime?.id) return { meta: null };
      const airing = anime.status === 'RELEASING' || anime.status === 'NOT_YET_RELEASED';
      return {
        meta: toFullMeta(anime, episodes, { genreLink: this._genreLink }),
        cacheMaxAge: airing ? this.config.cache.ttl.metaAiring : this.config.cache.ttl.meta,
        staleRevalidate: 60 * 60,
        staleError: 24 * 60 * 60
      };
    } catch (err) {
      this.logger.error('Meta handler error', { id, error: err.message });
      return { meta: null };
    }
  }
}

class StreamHandler {
  /**
   * @param {object} deps - { api, logger, config, proxy, playback, resolver }
   */
  constructor({ api, logger, config, proxy, playback, resolver }) {
    this.api = api;
    this.logger = logger;
    this.config = config;
    this.proxy = proxy;
    this.playback = playback;
    this.resolver = resolver;
  }

  async handle({ type, id, config: userConfig = {} }) {
    try {
      // Native miruro ids plus IMDb / Kitsu / MAL / AniList ids from other addons.
      const parsed = await this.resolver.resolve(type, id);
      if (!parsed) return { streams: [] };
      const [playback, anime] = await Promise.all([
        this.api.getPlayback(parsed.id, parsed.episode),
        this.api.getAnime(parsed.id).catch(() => null)
      ]);
      const streams = toStremioStreams(playback, {
        id: parsed.id,
        episode: parsed.episode,
        audio: ['sub', 'dub'].includes(userConfig.audio) ? userConfig.audio : 'all',
        durationMinutes: anime?.episode_duration_minutes || null,
        service: this.playback,
        proxy: this.proxy,
        excludedProviders: this.config.streams.excludedProviders
      });
      if (!streams.length) {
        this.logger.warn('No playable streams', { id: parsed.id, episode: parsed.episode });
        return { streams: [] };
      }
      // Sources are chosen when a stream is clicked, so the list itself can be
      // cached briefly by the client.
      return { streams, cacheMaxAge: 10 * 60, staleRevalidate: 0 };
    } catch (err) {
      this.logger.error('Stream handler error', { id, error: err.message });
      return { streams: [] };
    }
  }
}

module.exports = { CatalogHandler, MetaHandler, StreamHandler };

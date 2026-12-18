/**
 * Stremio resource handlers. Each returns an empty-but-valid response on
 * error so one upstream blip never breaks the Stremio UI.
 */

const constants = require('../constants');
const { toCatalogMeta, toFullMeta, toVideo, availableEpisodeCount } = require('../transformers/meta_transformer');
const { buildStreams, subtitleTracks } = require('../transformers/stream_transformer');
const PlaybackService = require('../services/playback_service');
const { remainingSeconds } = require('../clients/miruro_api_client');

// How long the stream list waits for the prewarm so it can show quality tags.
const TAG_WAIT_MS = 1500;

/**
 * Answer within `ms` even if upstream is slow: the work keeps running in the
 * background and fills the cache, so the next request is fast.
 */
function withinDeadline(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise(resolve => {
      timer = setTimeout(() => resolve(typeof fallback === 'function' ? fallback() : fallback), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

const LIST_DEADLINE_MS = 15000;
const STREAM_DEADLINE_MS = 12000;
const RESPONSE_RESERVE_MS = 100;

function optionalBudget(deadline, maximum) {
  return Math.max(0, Math.min(maximum, deadline - Date.now() - RESPONSE_RESERVE_MS));
}

class CatalogHandler {
  constructor(apiClient, logger, config) {
    this.api = apiClient;
    this.logger = logger;
    this.config = config;
    this.catalogs = new Map([...constants.CATALOGS, constants.SEARCH_CATALOG].map(c => [c.id, c]));
  }

  handle(args) {
    const library = constants.LIBRARY_CATALOGS.find(c => c.id === args.id);
    if (library) return this._library(args.extra?.[library.libraryExtra], args.config);
    return withinDeadline(this._handle(args), LIST_DEADLINE_MS, { metas: [], cacheMaxAge: 30 });
  }

  async _handle({ id, extra = {}, config: userConfig }) {
    const catalog = this.catalogs.get(id);
    if (!catalog) return { metas: [] };
    try {
      const skip = Math.max(0, Number(extra.skip) || 0);
      const { items, fetchedAt } = catalog.source === 'trending'
        ? await this._trending(skip)
        : await this._list(catalog, extra, skip);
      const ttl = catalog.source === 'trending' ? this.config.cache.ttl.trending : this.config.cache.ttl.catalog;
      return {
        // No post-filtering: Stremio's next skip is the count we return, so a
        // short page would make it re-request the same upstream page. Adult
        // titles are already hidden upstream unless the opt-in header is sent.
        metas: items.map(toCatalogMeta),
        // Only what is left of the server copy, so the two ages don't add up.
        cacheMaxAge: remainingSeconds(fetchedAt, ttl),
        staleRevalidate: 60 * 60,
        staleError: 24 * 60 * 60
      };
    } catch (err) {
      this.logger.error('Catalog handler error', { catalog: id, error: err.message });
      return { metas: [] };
    }
  }

  /**
   * Calendar / notifications: full metas (with dated videos) for library
   * titles that are still airing. Finished titles can't get new episodes,
   * so they cost one cached lookup and are left out.
   */
  _library(idList, userConfig) {
    const ids = [...new Set(String(idList || '').split(',')
      .map(x => constants.parseId(x.trim()))
      .filter(Boolean)
      .map(p => p.id))].slice(0, 100);
    const metas = new Array(ids.length);
    const opts = { genreLink: this._genreLinker(userConfig) };
    let next = 0;
    let partial = false;
    let maxAge = 60 * 60;
    const fill = async () => {
      while (next < ids.length) {
        const index = next++;
        const id = ids[index];
        try {
          const anime = await this.api.getAnime(id);
          if (!anime?.id || anime.status === 'FINISHED' || anime.status === 'CANCELLED') continue;
          const episodes = await this.api.listEpisodes(id, { status: anime.status }).catch(err => {
            partial = true;
            this.logger.debug('Library episode list failed', { id, error: err.message });
            return [];
          });
          metas[index] = toFullMeta(anime, episodes, opts);
          const left = this.api.animeTtlLeft?.(anime);
          if (left > 0) maxAge = Math.min(maxAge, left);
        } catch (err) {
          // A title removed upstream (400/404) is a final answer: it must not
          // keep the whole response "incomplete" (30 s client cache) forever.
          const permanent = !err?.overloaded && (err?.status === 404 || err?.status === 400);
          if (!permanent) partial = true;
          this.logger.debug('Library lookup failed', { id, error: err.message });
        }
      }
    };
    const response = incomplete => ({
      // Stremio treats the ordinary 'metas' field as previews.
      metasDetailed: metas.filter(Boolean),
      cacheMaxAge: incomplete ? 30 : maxAge,
      staleRevalidate: incomplete ? 0 : 60 * 60
    });
    const workers = Math.min(ids.length, 4, Math.max(1, this.config.api.maxConcurrent));
    const done = Promise.all(Array.from({ length: workers }, fill)).then(() => response(partial));
    return withinDeadline(done, LIST_DEADLINE_MS, () => response(true));
  }

  _genreLinker(userConfig) {
    return MetaHandler.prototype._genreLinker.call(this, userConfig);
  }

  async _trending(skip) {
    const { season, year } = constants.currentSeason();
    const { data, fetchedAt } = await this.api.trendingSeasonInfo(season, year);
    const pageSize = this.config.api.pageSize * 2;
    return { items: data.slice(skip, skip + pageSize), fetchedAt };
  }

  async _list(catalog, extra, skip) {
    const search = typeof extra.search === 'string' ? constants.normalizeSearch(extra.search) : '';
    const genre = constants.GENRES.includes(extra.genre) ? extra.genre : null;

    const none = { items: [], fetchedAt: null };
    if (catalog.searchOnly && !search) return none;
    let filters;
    if (search) {
      if (!catalog.search) return none;
      // Same shape the site's search page sends; case and spacing are
      // normalized so "Frieren" and "frieren" share one cache entry.
      filters = { q: search, sort: '-popularity', is_adult: false };
      if (genre) filters.genre_all = genre;
    } else {
      filters = { ...catalog.filters };
      if (genre && catalog.genre) filters.genre_all = genre;
    }

    // Exactly items [skip, skip + pageSize): works whether the client steps
    // by items received (current Stremio) or by fixed page sizes.
    return this.api.listAnimeWindowInfo(filters, skip);
  }
}

class MetaHandler {
  constructor(apiClient, logger, config, resolver) {
    this.api = apiClient;
    this.logger = logger;
    this.config = config;
    this.resolver = resolver;
  }

  /**
   * Genre chips open this addon's Most Popular shelf filtered by that genre.
   * The link must name the exact installed manifest URL (including the config
   * segment and any access key), or Stremio won't match it to the install.
   */
  _genreLinker(userConfig) {
    const segment = userConfig && Object.keys(userConfig).length
      ? `/${encodeURIComponent(JSON.stringify(userConfig).replace(/\//g, '\\u002f'))}` : '';
    const manifestUrl = encodeURIComponent(`${this.config.getPublicUrl()}${segment}/manifest.json`);
    return genre => (constants.GENRES.includes(genre)
      ? `stremio:///discover/${manifestUrl}/${constants.CONTENT_TYPE}/miruro_popular?genre=${encodeURIComponent(genre)}`
      : undefined);
  }

  handle(args) {
    return withinDeadline(this._handle(args, Date.now() + LIST_DEADLINE_MS), LIST_DEADLINE_MS, { meta: null, cacheMaxAge: 30 });
  }

  async _handle({ type, id, config: userConfig }, deadline) {
    try {
      const parsed = constants.parseId(id) || await this.resolver?.resolve(type, id);
      if (!parsed) return { meta: null };
      let partial = false;
      const [anime, episodes] = await Promise.all([
        this.api.getAnime(parsed.id),
        withinDeadline(this.api.listEpisodes(parsed.id).catch((err) => {
          this.logger.warn('Episode list failed, using episode counts', { id: parsed.id, error: err.message });
          partial = true;
          return [];
        }), optionalBudget(deadline, 4000), () => {
          partial = true;
          return [];
        })
      ]);
      if (!anime?.id) return { meta: null };
      const airing = anime.status === 'RELEASING' || anime.status === 'NOT_YET_RELEASED';
      const castBudget = optionalBudget(deadline, 2500);
      const characters = castBudget > 0 ? await withinDeadline(this.api.listCharacters(parsed.id).catch(err => {
        this.logger.debug('Character list failed', { id: parsed.id, error: err.message });
        return null;
      }), castBudget, null) : null;
      // Airing titles: no longer than the server copy has left, so a new
      // episode isn't held for the server TTL plus the client TTL.
      const airingAge = Math.min(this.config.cache.ttl.metaAiring, this.api.animeTtlLeft?.(anime) || Infinity);
      const meta = toFullMeta(anime, episodes, { genreLink: this._genreLinker(userConfig), characters });
      if (!constants.parseId(id)) {
        meta.id = id; meta.type = type || constants.CONTENT_TYPE;
        // A show split across Miruro entries (later seasons, a "Part 2")
        // lists every episode, each pointing at the entry that holds it.
        const whole = await withinDeadline(this.resolver?.seriesLayout?.(type, id).catch((err) => {
          this.logger.debug('Series layout failed', { id, error: err.message });
          return null;
        }) || Promise.resolve(null), optionalBudget(deadline, 4000), null);
        if (whole?.layout?.length) {
          const imdb = /^tt\d+$/.test(id.split(':')[0]) ? id.split(':')[0] : null;
          meta.videos = whole.layout.map(row => {
            const video = toVideo({ ...anime, id: row.id }, row.ep);
            // toVideo already gives `miruro:<entry>:<episode>` for the owning entry.
            Object.assign(video, { season: row.season, episode: row.episode, number: row.episode });
            if (imdb) Object.assign(video, { imdb_id: imdb, imdbSeason: row.season, imdbEpisode: row.episode });
            return video;
          });
          delete meta.behaviorHints;
        }
      }
      return {
        meta,
        // Placeholder episodes (list failed) must not stick in clients for hours.
        cacheMaxAge: partial || !characters ? 5 * 60 : (airing ? airingAge : this.config.cache.ttl.meta),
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

  async handle(args) {
    const context = {};
    const result = await withinDeadline(this._handle(args, Date.now() + STREAM_DEADLINE_MS, context), STREAM_DEADLINE_MS, { streams: [], cacheMaxAge: 30 });
    if (context.stale && result.streams?.length) this.playback.stats?.staleList();
    return result;
  }

  async _handle({ type, id, config: rawConfig = {} }, deadline, context = {}) {
    try {
      // Native miruro ids plus IMDb / Kitsu / MAL / AniList ids from other addons.
      const parsed = await this.resolver.resolve(type, id, { priority: 'high' });
      if (!parsed) {
        if (!/^tt\d+/.test(id) || this.resolver.isAnime?.(id)) this.playback.stats?.unmapped?.(type, id);
        return { streams: [] };
      }
      const userConfig = constants.parseUserConfig(rawConfig);
      const route = userConfig.route || this.config.streams.defaultRoute;
      // The few record fields needed here usually came with the catalog row,
      // lookup or detail page that led to this title: skip the detail call.
      let anime = this.api.briefFor?.(parsed.id) || null;
      if (!anime) {
        const animePromise = this.api.getAnime(parsed.id, { priority: 'high' })
          .then(result => { anime = result; })
          .catch(() => {});
        const metadataBudget = optionalBudget(deadline, 3000);
        if (metadataBudget > 0) await withinDeadline(animePromise, metadataBudget, null);
      }
      // Episodes Miruro says aren't out yet have no sources: answer at once
      // instead of asking /play (which replies 502 after a wait).
      const available = anime ? availableEpisodeCount(anime) : 0;
      const next = anime?.next_airing;
      const mayHaveAired = next?.episode_number === parsed.episode && next.air_at != null &&
        new Date(next.air_at).getTime() <= Date.now();
      // A lagging count cannot establish absence for episodes before the
      // next scheduled broadcast. Ask /play for those episodes instead.
      const uncertainCount = next?.episode_number > available + 1 && parsed.episode < next.episode_number;
      if (available > 0 && parsed.episode > available && !mayHaveAired && !uncertainCount) {
        const ttlLeft = this.api.animeTtlLeft?.(anime) || this.config.cache.ttl.metaAiringSoon;
        return { streams: [], cacheMaxAge: Math.min(15 * 60, ttlLeft) };
      }
      // The 60-second copy, shared with the prewarm and the click. If Miruro
      // is unreachable, list entries from the last good copy: the click
      // re-resolves and probes sources anyway.
      const released = parsed.episode > 0 && parsed.episode <= available && anime.status !== 'NOT_YET_RELEASED' &&
        !(next?.episode_number <= parsed.episode && !mayHaveAired);
      const record = (at, empty) => {
        if (!released) return;
        const t = anime.title;
        this.playback.stats?.sourceResult?.(parsed.id, parsed.episode,
          typeof t === 'string' ? t : t?.english || t?.romaji || t?.native, at, empty);
      };
      let playback;
      try {
        playback = await this.api.getPlayback(parsed.id, parsed.episode, {
          now: true, staleOk: true, foregroundMs: optionalBudget(deadline, 6000)
        });
      } catch (err) {
        if (err.noSourcesAt) record(err.noSourcesAt, true);
        throw err;
      }
      // Check the upstream response before audio, route and provider filters.
      if (!playback?.__stale && Array.isArray(playback?.tracks)) {
        const hasSource = playback.tracks.some(track => track.providers?.some(provider =>
          provider.servers?.some(server => server.streams?.some(stream => stream?.url))));
        record(playback.__fetchedAt, !hasSource);
      }
      if (playback?.__stale) {
        context.stale = true;
        this.playback.stats?.stalePlay();
      }

      const options = {
        id: parsed.id,
        episode: parsed.episode,
        route,
        audio: userConfig.audio,
        quality: userConfig.quality,
        subsMode: userConfig.subs,
        sublangs: userConfig.sublangs,
        skip: userConfig.skip,
        nameTemplate: userConfig.name,
        descTemplate: userConfig.desc,
        order: userConfig.order,
        service: this.playback,
        proxy: this.proxy,
        excludedProviders: route === 'direct' ? this.config.streams.excludedProviders
          : this.playback.health.excludedFor(this.config.streams.excludedProviders),
        // /play is served from the server host (no Cloudflare) unless the
        // user chose the Cloudflare route.
        base: this.proxy.baseForRoute(route === 'cloudflare' ? 'cloudflare' : 'server')
      };

      // Start picking sources now (first entry of each option), before the
      // metadata call finishes, so pressing play finds a fresh winner.
      const draft = buildStreams(playback, options);
      const seenOptions = new Set();
      const warming = [];
      const multi = [];
      const prewarmBudget = optionalBudget(deadline, TAG_WAIT_MS);
      const prewarmUntil = Date.now() + prewarmBudget;
      const formats = new Map();
      const formatKey = payload => JSON.stringify([payload.t, PlaybackService.groupOf(payload)]);
      // Backup format checks stop when the list stops waiting, not on a
      // separate timer that could fire after a late answer arrives.
      const formatAbort = new AbortController();
      const formatSignal = formatAbort.signal;
      if (prewarmBudget <= 0) formatAbort.abort();
      for (const stream of draft) {
        const payload = this.proxy.verifyPayload(stream.url.split('/play/')[1]?.split('/')[0]);
        if (!payload || Date.now() >= prewarmUntil) continue;
        if (seenOptions.has(payload.t)) {
          const work = this.playback.formatInfo(playback, payload, formatSignal)
            .then(info => { if (info && Date.now() < prewarmUntil) formats.set(formatKey(payload), info); })
            .catch(() => null);
          warming.push(work);
        } else {
          seenOptions.add(payload.t);
          if (payload.t !== 'multi') {
            const work = this.playback.prewarm(payload);
            if (work) warming.push(work.catch(() => null));
          }
        }
        if (payload.t === 'multi') multi.push(payload);
      }

      // Wait briefly for the prewarm, so entries can show real quality tags.
      if (multi.length) warming.push(this._prewarmMulti(multi, prewarmUntil));
      const remaining = prewarmUntil - Date.now();
      if (remaining > 0 && warming.length) await withinDeadline(Promise.all(warming), remaining, null);
      formatAbort.abort();
      const built = buildStreams(playback, {
        ...options,
        durationMinutes: anime?.episode_duration_minutes || null,
        country: anime?.country_of_origin || null,
        infoFor: (payload) => {
          const winner = payload && this.playback.peek(payload);
          return winner ? {
            tags: PlaybackService.tagsFor(winner, payload), provider: winner.source?.provider, skip: winner.source?.skip
          } : payload ? formats.get(formatKey(payload)) || null : null;
        }
      });

      // Multi-audio entries are kept only when a source with both audio
      // tracks was actually found (the prewarm decides).
      const streams = built
        .filter(s => !s.candidate || this.playback.peek(this.proxy.verifyPayload(s.url.split('/play/')[1]?.split('/')[0]) || {}))
        .map(({ candidate, ...s }) => s);

      if (!streams.length) {
        this.logger.warn('No playable streams', { id: parsed.id, episode: parsed.episode, route });
        return { streams: [] };
      }
      // Short client cache: reopening the episode a minute later prewarms again.
      return { streams, cacheMaxAge: 60, staleRevalidate: 0 };
    } catch (err) {
      this.logger.error('Stream handler error', { id, error: err.message });
      return { streams: [] };
    }
  }

  async _prewarmMulti(candidates, until) {
    for (const payload of candidates) {
      if (Date.now() >= until) return;
      const work = this.playback.prewarm(payload);
      if (!work) return;
      if (await work.catch(() => null)) return;
    }
  }
}

class SubtitlesHandler {
  constructor({ api, logger, config, proxy, resolver }) {
    this.api = api;
    this.logger = logger;
    this.excludedProviders = config.streams.excludedProviders;
    this.proxy = proxy;
    this.resolver = resolver;
  }

  handle(args) {
    return withinDeadline(this._handle(args), STREAM_DEADLINE_MS, { subtitles: [], cacheMaxAge: 30 });
  }

  async _handle({ type, id, config = {} }) {
    if (typeof id !== 'string' || id.startsWith(constants.ID_PREFIX)) return { subtitles: [] };
    try {
      const parsed = await this.resolver.resolve(type, id, { priority: 'high' });
      if (!parsed) return { subtitles: [] };
      const playback = await this.api.getPlayback(parsed.id, parsed.episode, { now: true });
      const userConfig = constants.parseUserConfig(config);
      const set = subtitleTracks(playback, userConfig.audio === 'dub' ? 'dub' : 'original', {
        proxy: this.proxy,
        excludedProviders: this.proxy.health?.excludedFor(this.excludedProviders) || this.excludedProviders,
        base: this.proxy.baseUrl(),
        sublangs: userConfig.sublangs
      });
      return { subtitles: set?.tracks || [], cacheMaxAge: 60 };
    } catch (err) {
      this.logger.debug('Subtitle lookup failed', { id, error: err.message });
      return { subtitles: [] };
    }
  }
}

module.exports = { CatalogHandler, MetaHandler, StreamHandler, SubtitlesHandler };

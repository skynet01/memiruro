/**
 * Miruro Stremio addon: manifest + handler wiring.
 */

const crypto = require('crypto');
const { addonBuilder } = require('stremio-addon-sdk');

const config = require('./lib/config');
const logger = require('./lib/logger');
const constants = require('./lib/constants');
const MiruroApiClient = require('./lib/clients/miruro_api_client');
const HlsProxy = require('./lib/services/hls_proxy');
const IdResolver = require('./lib/services/id_resolver');
const TmdbEpisodes = require('./lib/services/tmdb_episodes');
const AniZipEpisodes = require('./lib/services/anizip_episodes');
const IdIndex = require('./lib/services/id_index');
const IdAudit = require('./lib/services/id_audit');
const PlaybackService = require('./lib/services/playback_service');
const SourceHealth = require('./lib/services/source_health');
const SourceDiscovery = require('./lib/services/source_discovery');
const PlaybackStats = require('./lib/services/playback_stats');
const { cacheWrap } = require('./lib/cache');
const { CatalogHandler, MetaHandler, StreamHandler, SubtitlesHandler } = require('./lib/handlers');

let proxySecret = config.streams.proxySecret;
if (!proxySecret) {
  proxySecret = crypto.randomBytes(32).toString('hex');
  logger.warn('HLS_PROXY_SECRET not set; using a random secret. Stream URLs handed out before a restart will stop working.');
  if (config.access.password) {
    logger.warn('ADDON_PASSWORD is set without HLS_PROXY_SECRET: install URLs will stop working after every restart.');
  }
}

const playbackStats = new PlaybackStats({ logger });
const idIndex = new IdIndex({ logger });
const apiClient = new MiruroApiClient(config, logger, { stats: playbackStats, index: idIndex });
idIndex.api = apiClient;
// Provider and host health, saved to the shared Redis (own namespace) when
// one is configured. Loaded and saved by server.js, never on a request path.
const sourceHealth = new SourceHealth({
  stats: playbackStats,
  logger,
  store: SourceHealth.createRedisStore(config.cache.enabled ? config.cache.redisUrl : null, logger)
});
PlaybackService.useHealth(sourceHealth);
const hlsProxy = new HlsProxy({
  health: sourceHealth,
  secret: proxySecret,
  baseUrl: config.getPublicUrl,
  streamBaseUrl: () => config.server.streamUrl,
  ttlSeconds: config.streams.proxyTtlSeconds,
  logger
});

const catalogHandler = new CatalogHandler(apiClient, logger, config);
const aniZip = new AniZipEpisodes({ cacheWrap });
const idResolver = new IdResolver({
  aniZip,
  tmdbEpisodes: process.env.TMDB_API ? new TmdbEpisodes({ key: process.env.TMDB_API, cacheWrap, aniZip }) : null,
  api: apiClient,
  index: idIndex,
  cacheWrap,
  fetchJson: IdResolver.createFetchJson(logger),
  logger,
  ttl: { hit: config.cache.ttl.idMapHit, miss: config.cache.ttl.idMapMiss }
});
const idAudit = new IdAudit({ api: apiClient, index: idIndex, resolver: idResolver, logger });
const metaHandler = new MetaHandler(apiClient, logger, config, idResolver);
const playbackService = new PlaybackService({
  api: apiClient,
  proxy: hlsProxy,
  logger,
  excludedProviders: config.streams.excludedProviders,
  health: sourceHealth
});
const sourceDiscovery = new SourceDiscovery({
  api: apiClient,
  playback: playbackService,
  health: sourceHealth,
  logger,
  envExcluded: config.streams.excludedProviders
});
const streamHandler = new StreamHandler({
  api: apiClient,
  logger,
  config,
  proxy: hlsProxy,
  playback: playbackService,
  resolver: idResolver
});
const subtitlesHandler = new SubtitlesHandler({ api: apiClient, logger, config, proxy: hlsProxy, resolver: idResolver });

function catalogExtra(catalog) {
  const extra = [];
  if (catalog.search) extra.push({ name: 'search', isRequired: !!catalog.searchOnly });
  if (catalog.genre) extra.push({ name: 'genre', isRequired: false, options: constants.GENRES });
  extra.push({ name: 'skip', isRequired: false });
  return extra;
}

const manifest = {
  id: config.addon.id,
  version: config.addon.version,
  name: config.addon.name,
  description: config.addon.description,
  logo: config.buildFullUrl(config.addon.logo),
  background: config.buildFullUrl(config.addon.background),
  types: [constants.CONTENT_TYPE, 'series', 'movie'],
  resources: [
    'catalog',
    { name: 'meta', types: [constants.CONTENT_TYPE, 'series', 'movie'], idPrefixes: IdResolver.prefixes },
    // External metadata IDs share one resolver across all three resources.
    { name: 'stream', types: [constants.CONTENT_TYPE, 'series', 'movie'], idPrefixes: IdResolver.prefixes },
    { name: 'subtitles', types: [constants.CONTENT_TYPE, 'series', 'movie'], idPrefixes: IdResolver.prefixes }
  ],
  catalogs: [
    ...[...constants.CATALOGS, constants.SEARCH_CATALOG].map(catalog => ({
      type: constants.CONTENT_TYPE,
      id: catalog.id,
      name: catalog.name,
      extra: catalogExtra(catalog)
    })),
    ...constants.LIBRARY_CATALOGS.map(catalog => ({
      type: constants.CONTENT_TYPE,
      id: catalog.id,
      name: catalog.name,
      extra: [{ name: catalog.libraryExtra, isRequired: true, optionsLimit: 100 }],
      extraSupported: [catalog.libraryExtra],
      extraRequired: [catalog.libraryExtra]
    }))
  ],
  behaviorHints: {
    // Stremio asks lastVideosIds for the library and notifies about new episodes.
    newEpisodeNotifications: true,
    configurable: true,
    configurationRequired: false
  },
  config: [
    { key: 'audio', title: 'Audio', type: 'select', options: ['all', 'sub', 'dub'], default: 'all' },
    { key: 'route', title: 'Playback route', type: 'select', options: ['server', 'cloudflare', 'direct'], default: config.streams.defaultRoute },
    { key: 'shelves', title: 'Shelves (comma-separated keys)', type: 'text', default: constants.CATALOGS.filter(c => c.defaultOn).map(c => c.key).join(',') }
  ]
};

const builder = new addonBuilder(manifest);
builder.defineCatalogHandler(args => catalogHandler.handle(args));
builder.defineMetaHandler(args => metaHandler.handle(args));
builder.defineStreamHandler(args => streamHandler.handle(args));
builder.defineSubtitlesHandler(args => subtitlesHandler.handle(args));

// PUBLIC_URL can contain the access token as a path prefix; log the origin only.
function publicOrigin() {
  try { return new URL(config.getPublicUrl()).origin; } catch (_) { return 'invalid PUBLIC_URL'; }
}

logger.info('Addon initialized', {
  id: manifest.id,
  version: manifest.version,
  publicOrigin: config.server.publicUrl ? publicOrigin() : 'not set (using 127.0.0.1)',
  cache: config.cache.enabled ? (config.cache.redisUrl ? 'memory + redis' : 'memory') : 'disabled',
  upstream: `${config.api.maxConcurrent} concurrent, ${config.api.minIntervalMs}ms gap, mirrors: ${config.api.mirrors.length}`
});

module.exports = builder.getInterface();
module.exports.apiClient = apiClient;
module.exports.idIndex = idIndex;
module.exports.idAudit = idAudit;
module.exports.idResolver = idResolver;
module.exports.hlsProxy = hlsProxy;
module.exports.playbackService = playbackService;
module.exports.sourceHealth = sourceHealth;
module.exports.playbackStats = playbackStats;
module.exports.sourceDiscovery = sourceDiscovery;
module.exports.publicOrigin = publicOrigin;
module.exports.access = require('./lib/middleware/access').createAccess({ password: config.access.password, secret: proxySecret, logger });

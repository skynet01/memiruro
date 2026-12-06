/**
 * Centralized configuration for the Miruro Stremio addon.
 * Every environment variable is read here and nowhere else.
 */

const packageJson = require('../package.json');

function int(name, fallback) {
  const value = parseInt(process.env[name], 10);
  return Number.isFinite(value) ? value : fallback;
}

const config = {
  server: {
    port: int('PORT', 61328),
    // Full public base URL, including any reverse-proxy path prefix
    // (for example https://example.com/miruro/<token>). Used for
    // manifest images and the signed /hls proxy URLs.
    publicUrl: process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/+$/, '') : null,
    // Optional second base for /play and /hls that bypasses Cloudflare
    // (a DNS-only hostname pointing straight at this server).
    streamUrl: process.env.STREAM_PUBLIC_URL ? process.env.STREAM_PUBLIC_URL.replace(/\/+$/, '') : null,
    // Address other containers use, e.g. http://miruro-addon:61328 for Trellis.
    internalUrl: /^https?:\/\/[^/\s]+$/.test((process.env.INTERNAL_URL || '').replace(/\/+$/, '')) ? process.env.INTERNAL_URL.replace(/\/+$/, '') : null,
    env: process.env.NODE_ENV || 'development'
  },

  configure: {
    username: process.env.CONFIGURE_USERNAME || 'miruro',
    password: process.env.CONFIGURE_PASSWORD || null
  },

  api: {
    // Official mirrors (status.miruro.com). Same backend; tried in order,
    // a failing mirror cools down before it is preferred again.
    mirrors: (process.env.MIRURO_MIRRORS || 'https://www.miruro.tv,https://www.miruro.to,https://www.miruro.cx,https://www.miruro.bz')
      .split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean),
    mirrorCooldownMs: int('MIRURO_MIRROR_COOLDOWN_MS', 5 * 60 * 1000),
    // Failed requests are remembered briefly so client retries don't re-hit upstream.
    failureCacheMs: int('MIRURO_FAILURE_CACHE_MS', 2 * 60 * 1000),
    // Response bodies are gzip'd JSON XOR'd with this key
    // (see the site's catalog client, `miruro/catalog`).
    payloadKey: 'miruro/catalog',
    timeoutMs: int('MIRURO_TIMEOUT_MS', 10000),
    // The catalog API only accepts the exact page sizes the website uses.
    // 15 (the site's search page size) is accepted by every /v1/anime shape.
    pageSize: 15,
    // Seasonal trending uses the site's trending page size.
    trendingLimit: 200,
    // Upstream politeness: at most N requests in flight, and a minimum gap
    // between request starts. Cache misses queue behind these.
    maxConcurrent: int('MIRURO_MAX_CONCURRENT', 3),
    minIntervalMs: int('MIRURO_MIN_INTERVAL_MS', 250),
    // Slots only playback (high-lane) work may use, so two stalled catalog or
    // metadata calls can't delay a /play lookup. Low-lane work gets the rest.
    reservedHighSlots: int('MIRURO_RESERVED_HIGH_SLOTS', 1),
    maxRetries: 2,
    // Cap on requests waiting for the queue; beyond it requests fail fast.
    maxWaiting: int('MIRURO_MAX_WAITING', 200),
    mirrorProbeIntervalMs: int('MIRURO_MIRROR_PROBE_MS', 10 * 60 * 1000),
    // Never walk deeper than this many pages to resolve a Stremio skip.
    maxPages: int('MIRURO_MAX_PAGES', 20)
  },

  streams: {
    // Playback route when the install URL doesn't choose one:
    // 'direct' (video from the source to the client; falls back to proxying
    // on clients without Stremio's streaming server), 'server' (through this
    // server via STREAM_PUBLIC_URL, no Cloudflare) or 'cloudflare' (via PUBLIC_URL).
    defaultRoute: ['server', 'cloudflare', 'direct'].includes(process.env.DEFAULT_ROUTE)
      ? process.env.DEFAULT_ROUTE
      : 'direct',
    // Signs /hls and /play URLs. Set it so URLs survive restarts.
    proxySecret: process.env.HLS_PROXY_SECRET || null,
    // Lifetime of signed URLs; long enough to resume a video paused overnight.
    proxyTtlSeconds: int('HLS_PROXY_TTL_SECONDS', 24 * 60 * 60),
    // Providers whose media hosts refuse non-browser clients.
    excludedProviders: (process.env.EXCLUDED_PROVIDERS || 'kickassanime')
      .split(',').map(s => s.trim()).filter(Boolean)
  },

  cache: {
    enabled: process.env.CACHE_ENABLED !== 'false',
    // In-memory (L1) entry cap; Redis (L2) is the bulk store.
    maxSize: int('CACHE_MAX_SIZE', 500),
    redisUrl: process.env.CACHE_REDIS_URL || process.env.REDIS_URL || null,
    // Maintenance run (TTL cap on Redis keys, memo pruning); 0 disables it.
    maintenanceIntervalMs: int('CACHE_MAINTENANCE_MS', 6 * 60 * 60 * 1000),
    // Seconds
    ttl: {
      catalog: 2 * 60 * 60,
      trending: 60 * 60,
      meta: 12 * 60 * 60,
      metaAiring: 60 * 60,
      // Airing records around air time, or while the last aired episode has
      // no sources yet; and the cap while waiting for the next episode.
      metaAiringSoon: 10 * 60,
      metaAiringMax: 12 * 60 * 60,
      metaFinished: 3 * 24 * 60 * 60,
      // Confirmed-empty lists (upcoming titles): retried sooner than full ones.
      episodesEmpty: 20 * 60,
      charactersEmpty: 24 * 60 * 60,
      // Last good /play payload (key play:<id>:<ep>), read only as a fallback
      // when a lookup fails. Play URLs carry upstream tokens of unknown lifetime.
      stream: 20 * 60,
      // /play resolution: some providers' URLs expire ~90s after issue.
      playNow: 60,
      idMapHit: 7 * 24 * 60 * 60,
      idMapMiss: 24 * 60 * 60
    }
  },

  logging: {
    level: process.env.LOG_LEVEL || 'info',
    enabled: process.env.LOGGING_ENABLED !== 'false'
  },

  rateLimit: {
    enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    general: {
      windowMs: int('RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
      max: int('RATE_LIMIT_MAX', 600),
      message: 'Too many requests from this IP, please try again later.',
      standardHeaders: true,
      legacyHeaders: false
    },
    // /hls and /play serve every segment of a playing video, so they need a
    // far higher ceiling than metadata routes.
    hlsProxy: {
      windowMs: int('RATE_LIMIT_HLS_WINDOW_MS', 60 * 1000),
      max: int('RATE_LIMIT_HLS_MAX', 600),
      message: 'Too many stream requests from this IP, please try again later.',
      standardHeaders: true,
      legacyHeaders: false
    }
  },

  slowDown: {
    enabled: process.env.SLOW_DOWN_ENABLED !== 'false',
    general: {
      windowMs: int('SLOW_DOWN_WINDOW_MS', 15 * 60 * 1000),
      delayAfter: int('SLOW_DOWN_DELAY_AFTER', 400),
      delayMs: int('SLOW_DOWN_DELAY_MS', 200),
      maxDelayMs: int('SLOW_DOWN_MAX_DELAY_MS', 2000)
    }
  },

  // Optional instance password: locks the configure page and every Stremio
  // route behind a key derived from it (see lib/middleware/access.js).
  access: {
    password: process.env.ADDON_PASSWORD || null
  },

  addon: {
    id: process.env.ADDON_ID || 'community.miruro',
    version: process.env.ADDON_VERSION || packageJson.version,
    name: process.env.ADDON_NAME || 'Miruro',
    logo: process.env.ADDON_LOGO || '/images/logo.png',
    background: process.env.ADDON_BACKGROUND || '/images/background.png',
    description: process.env.ADDON_DESCRIPTION ||
      'Browse, search and stream anime from Miruro. Sub, soft-sub and dub tracks with multiple servers.'
  }
};

function getPublicUrl() {
  return config.server.publicUrl || `http://127.0.0.1:${config.server.port}`;
}

function buildFullUrl(relativePath) {
  if (!relativePath) return '';
  if (/^https?:\/\//.test(relativePath)) return relativePath;
  return `${getPublicUrl()}${relativePath}`;
}

module.exports = config;
module.exports.getPublicUrl = getPublicUrl;
module.exports.buildFullUrl = buildFullUrl;

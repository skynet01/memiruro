#!/usr/bin/env node

/**
 * Miruro Stremio addon server: Stremio routes, configure page, signed HLS proxy.
 *
 * Path prefixes (e.g. example.com/miruro/<token>/) are handled by the
 * reverse proxy stripping the prefix; set PUBLIC_URL to the full public base
 * including the prefix so absolute URLs (images, /hls) are correct. Every
 * redirect here is relative so it survives the prefix.
 */

const express = require('express');
const path = require('path');
const { getRouter } = require('stremio-addon-sdk');

const config = require('./lib/config');
const constants = require('./lib/constants');
const logger = require('./lib/logger');
const addonInterface = require('./addon');
const landingHtml = require('./lib/templates/landing_template');
const { createConfigureAccess } = require('./lib/middleware/configure_access');
const { setProxyHeaders } = require('./lib/services/hls_proxy');
const PlaybackService = require('./lib/services/playback_service');
const {
  createGeneralRateLimiter,
  createHlsProxyRateLimiter,
  createGeneralSlowDown
} = require('./lib/middleware/rate_limit_middleware');

process.on('uncaughtException', (err) => {
  // State may be corrupt: log and exit; Docker restarts the container.
  logger.error('Uncaught exception, exiting', { error: err?.message, stack: err?.stack });
  setTimeout(() => process.exit(1), 100).unref();
});

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (/Socket closed|Redis/i.test(message)) {
    logger.warn('Unhandled Redis error (non-fatal)', { error: message });
    return;
  }
  logger.error('Unhandled promise rejection', { reason: message });
});

// Config JSON sits in the first path segment and /hls tokens are long; keep both out of logs.
function redactPath(p) {
  return String(p)
    .replace(/^\/(%7[bB]|\{)[^/]*/, '/<config>')
    .replace(/^\/(hls|play)\/[^/]+/i, '/$1/<token>');
}

function requestLogger(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    const line = `${req.method} ${redactPath(req.path)} - ${res.statusCode}`;
    const meta = { duration: `${Date.now() - start}ms` };
    if (res.statusCode >= 500) logger.error(line, meta);
    else if (res.statusCode >= 400) logger.warn(line, meta);
    else if (req.path.startsWith('/hls/')) logger.debug(line, meta);
    else if (req.path.startsWith('/play/')) logger.info(line, meta);
    else logger.info(line, meta);
  });
  next();
}

function strictFfmpeg(userAgent) {
  const m = String(userAgent || '').match(/Lavf\/(\d+)\.(\d+)/);
  return !!m && (Number(m[1]) > 61 || (Number(m[1]) === 61 && Number(m[2]) >= 7));
}

/** GET /play/:token/:name - pick the fastest working source, serve its master playlist. */
function playRoute({ hlsProxy, playbackService }) {
  return async (req, res) => {
    const payload = hlsProxy.verifyPayload(req.params.token);
    if (!payload || typeof payload.a !== 'string' || !Number.isSafeInteger(payload.e)) {
      res.status(403).json({ error: 'Invalid or expired stream token' });
      return;
    }
    setProxyHeaders(res);
    try {
      // Direct tokens: if the request carries the group's headers it came
      // through Stremio's own proxy, which will add them to every source
      // request, so hand out absolute source URLs. Otherwise (no built-in
      // streaming server) fall back to proxying this play.
      const group = PlaybackService.groupOf(payload);
      const absolute = !!group &&
        (req.get('referer') || '') === (group.Referer || '') &&
        (!group.Origin || req.get('origin') === group.Origin) &&
        // FFmpeg 7.1+ (libavformat 61.7+) refuses the sources' .jpg segment
        // names; such players get the proxied playlist, which names them .ts.
        !strictFfmpeg(req.get('user-agent'));
      const playlist = await playbackService.resolve(payload, { base: hlsProxy.baseForHost(req.get('host')), absolute, head: req.method === 'HEAD' });
      res.status(200).type('application/vnd.apple.mpegurl').end(playlist);
    } catch (err) {
      const status = Number.isInteger(err.status) ? err.status : 502;
      logger.warn('Playback selection failed', { id: payload.a, episode: payload.e, option: payload.t, error: err.message });
      if (!res.headersSent) res.status(status).json({ error: err.message });
    }
  };
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Trust only local/private hops (nginx on the host, Docker bridge) so clients cannot spoof X-Forwarded-For.
  app.set('trust proxy', process.env.TRUST_PROXY === 'false' ? false : (process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal'));
  app.use(requestLogger);

  // The HLS proxy gets its own high ceiling (one request per segment) and is
  // excluded from the general limiter/slow-down, or playback would stall.
  const hlsLimiter = config.rateLimit.enabled ? createHlsProxyRateLimiter() : null;
  if (hlsLimiter) {
    app.use('/hls', hlsLimiter);
    app.use('/play', hlsLimiter);
  }
  app.get('/hls/:token/:name', addonInterface.hlsProxy.middleware());
  app.get('/play/:token/:name', playRoute(addonInterface));
  app.options(['/hls/:token/:name', '/play/:token/:name'], (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.sendStatus(204);
  });

  if (config.slowDown.enabled) app.use(createGeneralSlowDown());
  if (config.rateLimit.enabled) app.use(createGeneralRateLimiter());
  if (config.rateLimit.enabled || config.slowDown.enabled) {
    logger.info('Rate limiting enabled', {
      general: `${config.rateLimit.general.max} req / ${config.rateLimit.general.windowMs / 1000}s`,
      hls: `${config.rateLimit.hlsProxy.max} req / ${config.rateLimit.hlsProxy.windowMs / 1000}s`,
    });
  }

  // Optional password: unlock endpoint, then a guard on every Stremio route.
  const { access } = addonInterface;
  const pageOptions = {
    locked: access.enabled,
    catalogs: constants.CATALOGS,
    routes: { server: !!config.server.streamUrl, defaultRoute: config.streams.defaultRoute },
    internalUrl: config.server.internalUrl
  };
  const configureAccess = createConfigureAccess({
    ...config.configure,
    secret: addonInterface.hlsProxy.secret,
    publicUrl: config.server.publicUrl,
    renderLogin: login => landingHtml(addonInterface.manifest, { ...pageOptions, login })
  });
  app.post('/configure/login', configureAccess.limitLogin,
    express.urlencoded({ extended: false, limit: '2kb' }), express.json({ limit: '2kb' }), configureAccess.login);
  app.get('/configure/logout', configureAccess.logout);
  app.post('/unlock', configureAccess.requireApi, express.json({ limit: '2kb' }), access.unlock);
  app.use(access.guard);

  const sendLanding = (req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(landingHtml(addonInterface.manifest, {
      ...pageOptions,
      logoutUrl: configureAccess.enabled ? configureAccess.configureUrl(req) + '/logout' : null
    }));
  };
  app.get(['/', '/configure', '/:config/configure'], configureAccess.requirePage, sendLanding);

  const sendSourceStatus = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Providers switched off on purpose (EXCLUDED_PROVIDERS, not yet promoted)
    // so status views can show them as off instead of down.
    res.json({ ...addonInterface.sourceHealth.snapshot(),
      idIndex: { ...addonInterface.idIndex.snapshot(), unmapped: addonInterface.playbackStats.snapshot().lifetime.unmapped },
      excluded: addonInterface.sourceHealth.excludedFor(config.streams.excludedProviders) });
  };
  app.get('/configure/api/status', configureAccess.requireApi, sendSourceStatus);

  // The page uses a protected SDK namespace; installed Stremio URLs stay public.
  app.use('/configure/api', configureAccess.requireApi, access.guard, getRouter({
    manifest: addonInterface.manifest,
    get: async (...args) => {
      const result = await addonInterface.get(...args);
      const { cacheMaxAge, staleRevalidate, staleError, ...preview } = result;
      return preview;
    }
  }));

  app.get('/health', (req, res) => res.json({ ok: true, version: addonInterface.manifest.version }));
  // Provider and host health, back-off and the last discovery run.
  app.get('/health/sources', sendSourceStatus);

  app.use('/images', express.static(path.join(__dirname, 'public', 'images'), { maxAge: '7d' }));

  // Per-install manifest: only the shelves chosen on the configure page.
  const sendManifest = (rawConfig) => (req, res) => {
    const { shelves } = constants.parseUserConfig(rawConfig);
    const chosen = constants.CATALOGS.filter(c => shelves.includes(c.key));
    const keep = new Set(chosen.map(c => c.id));
    // Keep global search even when the search shelf is hidden.
    if (!chosen.some(c => c.search)) keep.add(constants.SEARCH_CATALOG.id);
    for (const c of constants.LIBRARY_CATALOGS) keep.add(c.id);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'max-age=3600');
    res.json({ ...addonInterface.manifest, catalogs: addonInterface.manifest.catalogs.filter(c => keep.has(c.id)) });
  };
  app.get('/manifest.json', (req, res) => sendManifest({})(req, res));
  app.get('/:config/manifest.json', (req, res) => {
    let raw = {};
    try { raw = JSON.parse(req.params.config); } catch (_) { /* fall back to defaults */ }
    sendManifest(raw && typeof raw === 'object' ? raw : {})(req, res);
  });

  app.use(getRouter(addonInterface));

  return app;
}

if (require.main === module) {
  const app = createApp();
  let maintenance = null;
  const server = app.listen(config.server.port, () => {
    const port = server.address().port;
    logger.info(`Miruro addon listening on http://127.0.0.1:${port}/manifest.json`);
    logger.info(`Public origin: ${addonInterface.publicOrigin()}`);
    addonInterface.apiClient.startMirrorProbes();
    // Health is restored in the background; until then the static order applies.
    const { sourceHealth, sourceDiscovery } = addonInterface;
    sourceHealth.load().finally(() => sourceHealth.startAutosave());
    sourceDiscovery.start();
    addonInterface.idIndex.start();
    addonInterface.idAudit.start();
    addonInterface.playbackStats.start();
    // Every 6 h: cap Redis keys at a week and drop expired in-memory entries.
    const { playbackService, hlsProxy } = addonInterface;
    maintenance = require('./lib/services/maintenance').startMaintenance({
      logger,
      prunables: [playbackService.choices, playbackService.bad, playbackService.keptPlayback, hlsProxy.subtitleMemo, hlsProxy.playlistMemo]
    });
  });
  // Longer than nginx's upstream keep-alive, so nginx never reuses a socket
  // Node is closing (which shows up as a 502 on /play).
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('error', (err) => {
    logger.error('Server error', { error: err.message });
    process.exit(1);
  });
  // docker stop: stop accepting, let in-flight requests finish briefly, exit.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      logger.info(`${signal} received, shutting down`);
      addonInterface.sourceDiscovery.stop();
      addonInterface.idIndex.stop();
      addonInterface.idAudit.stop();
      addonInterface.playbackStats.stop();
      maintenance?.stop();
      // Best effort: keep what was learned (bounded by the store timeout).
      addonInterface.sourceHealth.save().catch(() => {});
      server.close(() => setTimeout(() => process.exit(0), 300).unref());
      server.closeIdleConnections?.();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

module.exports = { createApp, redactPath, strictFfmpeg };

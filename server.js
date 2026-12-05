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
const { setProxyHeaders } = require('./lib/services/hls_proxy');
const {
  createGeneralRateLimiter,
  createHlsProxyRateLimiter,
  createGeneralSlowDown
} = require('./lib/middleware/rate_limit_middleware');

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
    .replace(/^\/(hls|play)\/[^/]+/, '/$1/<token>');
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
      const playlist = await playbackService.resolve(payload, hlsProxy.baseForHost(req.get('host')));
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

  const html = landingHtml(addonInterface.manifest, {
    catalogs: constants.CATALOGS,
    routes: {
      server: !!config.server.streamUrl,
      defaultRoute: config.streams.defaultRoute
    }
  });
  const sendLanding = (req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(html);
  };
  app.get('/', sendLanding);
  app.get('/configure', sendLanding);
  app.get('/:config/configure', sendLanding);

  app.get('/health', (req, res) => res.json({ ok: true, version: addonInterface.manifest.version }));

  app.use('/images', express.static(path.join(__dirname, 'public', 'images'), { maxAge: '7d' }));

  // Per-install manifest: only the shelves chosen on the configure page.
  const sendManifest = (rawConfig) => (req, res) => {
    const { shelves } = constants.parseUserConfig(rawConfig);
    const keep = new Set(constants.CATALOGS.filter(c => shelves.includes(c.key)).map(c => c.id));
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
  const server = app.listen(config.server.port, () => {
    const port = server.address().port;
    logger.info(`Miruro addon listening on http://127.0.0.1:${port}/manifest.json`);
    logger.info(`Public origin: ${addonInterface.publicOrigin()}`);
    addonInterface.apiClient.startMirrorProbes();
  });
  server.on('error', (err) => {
    logger.error('Server error', { error: err.message });
    process.exit(1);
  });
  // docker stop: stop accepting, let in-flight requests finish briefly, exit.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      logger.info(`${signal} received, shutting down`);
      server.close(() => process.exit(0));
      server.closeIdleConnections?.();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

module.exports = { createApp, redactPath };

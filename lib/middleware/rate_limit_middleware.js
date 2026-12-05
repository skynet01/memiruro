/**
 * Per-IP rate limiting and slow-down (in-memory; this addon runs as a single
 * instance). The /hls and /play routes get their own, much higher ceiling
 * because a playing video requests every segment through them.
 *
 * Clients are keyed by CF-Connecting-IP on the Cloudflare-fronted host (see
 * access.clientId) and by socket/X-Forwarded-For IP elsewhere, so limits work
 * behind Cloudflare without a real-IP setup.
 */

const rateLimit = require('express-rate-limit');
const { clientId } = require('./access');
const { isPrivateAddress } = require('../services/hls_proxy');

// Other containers on the same Docker network (e.g. an addon aggregator
// fetching on behalf of many users) and localhost are not rate limited.
const isInternal = req => isPrivateAddress(String(clientId(req)).replace(/^::ffff:/, ''));
const slowDown = require('express-slow-down');
const config = require('../config');
const logger = require('../logger');

function createRateLimiter(options) {
  return rateLimit({
    ...options,
    // Real client behind Cloudflare (header trusted only on the CF host).
    keyGenerator: req => clientId(req),
    skip: isInternal,
    validate: { keyGeneratorIpFallback: false, trustProxy: false, xForwardedForHeader: false },
    handler: (req, res) => {
      logger.warn('Rate limit exceeded', { ip: req.ip, route: req.baseUrl || '' });
      res.status(429).json({
        error: options.message || 'Too many requests, please try again later.',
        retryAfter: Math.ceil(options.windowMs / 1000)
      });
    }
  });
}

function createGeneralRateLimiter() {
  return createRateLimiter(config.rateLimit.general);
}

function createHlsProxyRateLimiter() {
  return createRateLimiter(config.rateLimit.hlsProxy);
}

function createGeneralSlowDown() {
  const { windowMs, delayAfter, delayMs, maxDelayMs } = config.slowDown.general;
  return slowDown({
    keyGenerator: req => clientId(req),
    skip: isInternal,
    windowMs,
    delayAfter,
    maxDelayMs,
    delayMs: used => Math.min(Math.max(0, used - delayAfter) * delayMs, maxDelayMs),
    validate: { delayMs: false, keyGeneratorIpFallback: false, trustProxy: false, xForwardedForHeader: false }
  });
}

module.exports = { createGeneralRateLimiter, createHlsProxyRateLimiter, createGeneralSlowDown };

/**
 * Per-IP rate limiting and slow-down (in-memory; this addon runs as a single
 * instance). The /hls and /play routes get their own, much higher ceiling
 * because a playing video requests every segment through them.
 *
 * Behind Cloudflare without a real-IP setup every viewer shares an edge IP,
 * so deployments like that should disable these (RATE_LIMIT_ENABLED=false,
 * SLOW_DOWN_ENABLED=false) and rely on the access token in the path.
 */

const rateLimit = require('express-rate-limit');
const slowDown = require('express-slow-down');
const config = require('../config');
const logger = require('../logger');

function createRateLimiter(options) {
  return rateLimit({
    ...options,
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
    windowMs,
    delayAfter,
    maxDelayMs,
    delayMs: used => Math.min(Math.max(0, used - delayAfter) * delayMs, maxDelayMs),
    validate: { delayMs: false }
  });
}

module.exports = { createGeneralRateLimiter, createHlsProxyRateLimiter, createGeneralSlowDown };

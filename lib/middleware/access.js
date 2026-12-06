/**
 * Optional instance password (ADDON_PASSWORD).
 *
 * When set, the configure page asks for the password and every Stremio route
 * (manifest, catalog, meta, stream, subtitles) requires an access key in the install
 * URL's config segment. The key is derived from the password, so changing the
 * password revokes every existing install. /play and /hls are not checked
 * here: their URLs are individually signed and only handed out by /stream.
 */

const crypto = require('crypto');

// Case-insensitive: Express routing is, so /MANIFEST.JSON must be guarded too.
const STREMIO_ROUTE = /^(manifest\.json$|catalog\/|meta\/|stream\/|subtitles\/)/i;

function deriveKey(password, secret) {
  return crypto.createHmac('sha256', secret).update(`addon-access:${password}`).digest('base64url').slice(0, 32);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Parse the `/<config>/...` segment of a Stremio path, if any. */
function configFromPath(path) {
  const segments = path.split('/').filter(Boolean);
  if (!segments.length) return { config: null, rest: '' };
  const first = segments[0];
  let decoded = first;
  try { decoded = decodeURIComponent(first); } catch (_) { /* keep raw */ }
  if (decoded.startsWith('{')) {
    let config = null;
    try { config = JSON.parse(decoded); } catch (_) { config = {}; }
    return { config: config && typeof config === 'object' ? config : {}, rest: segments.slice(1).join('/') };
  }
  return { config: null, rest: segments.join('/') };
}

/**
 * Fixed-window counter of WRONG unlock attempts (correct ones never count),
 * per client plus a global ceiling, so guessing stays slow and the owner's
 * own logins are never what locks people out.
 */
class AttemptLimiter {
  constructor({ perClient = 10, global = 300, windowMs = 15 * 60 * 1000, maxClients = 5000 } = {}) {
    Object.assign(this, { perClient, global, windowMs, maxClients });
    this.clients = new Map();
    this.globalCount = 0;
    this.windowStart = Date.now();
  }
  _roll() {
    if (Date.now() - this.windowStart > this.windowMs) {
      this.clients.clear();
      this.globalCount = 0;
      this.windowStart = Date.now();
    }
  }
  blocked(client) {
    this._roll();
    return this.globalCount >= this.global || (this.clients.get(client) || 0) >= this.perClient;
  }
  fail(client) {
    this._roll();
    this.globalCount++;
    if (this.clients.size >= this.maxClients && !this.clients.has(client)) return;
    this.clients.set(client, (this.clients.get(client) || 0) + 1);
  }
  /** Back-compat: check and count in one call. */
  allow(client) {
    if (this.blocked(client)) return false;
    this.fail(client);
    return true;
  }
}

/**
 * Client identity for limits. CF-Connecting-IP is only trusted when the
 * request came in on the Cloudflare-fronted host (TRUSTED_CF_HOSTS, or the
 * PUBLIC_URL host); elsewhere it could be forged.
 */
function clientId(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const trusted = cfHosts().has(host);
  return String((trusted && req.headers['cf-connecting-ip']) || req.ip || 'unknown').slice(0, 64);
}

let cachedCfHosts = null;
function cfHosts() {
  if (cachedCfHosts) return cachedCfHosts;
  const hosts = new Set();
  for (const h of String(process.env.TRUSTED_CF_HOSTS || '').split(',')) if (h.trim()) hosts.add(h.trim().toLowerCase());
  try { if (process.env.PUBLIC_URL) hosts.add(new URL(process.env.PUBLIC_URL).host.toLowerCase()); } catch (_) { /* ignore */ }
  cachedCfHosts = hosts;
  return hosts;
}

/**
 * @param {object} opts - { password, secret, logger }
 * @returns {{ enabled: boolean, accessKey: string|null, guard: Function, unlock: Function }}
 */
function createAccess({ password, secret, logger }) {
  const enabled = !!password;
  const accessKey = enabled ? deriveKey(password, secret) : null;
  const limiter = new AttemptLimiter();

  /** Rejects Stremio routes without a valid key in the config segment. */
  function guard(req, res, next) {
    if (!enabled) return next();
    const { config, rest } = configFromPath(req.path);
    // The SDK router accepts any first segment as config (not only JSON), so
    // check the path with and without its first segment.
    const segments = req.path.split('/').filter(Boolean);
    const isStremio = STREMIO_ROUTE.test(rest) || STREMIO_ROUTE.test(segments.join('/')) ||
      STREMIO_ROUTE.test(segments.slice(1).join('/'));
    if (!isStremio) return next();
    if (config && typeof config.key === 'string' && safeEqual(config.key, accessKey)) return next();
    res.status(401).json({ error: 'This addon instance is password protected. Reinstall it from the configure page.' });
  }

  /** POST /unlock { password } or { key } -> { key } */
  function unlock(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!enabled) return res.json({ key: null });
    const client = clientId(req);
    if (limiter.blocked(client)) {
      logger?.warn('Unlock rate limit hit', { client });
      return res.status(429).json({ error: 'Too many wrong attempts. Try again in 15 minutes.' });
    }
    const body = req.body || {};
    const ok = (typeof body.password === 'string' && body.password.length <= 256 && safeEqual(deriveKey(body.password, secret), accessKey)) ||
      (typeof body.key === 'string' && safeEqual(body.key, accessKey));
    if (!ok) {
      limiter.fail(client);
      return res.status(401).json({ error: 'Wrong password.' });
    }
    return res.json({ key: accessKey });
  }

  return { enabled, accessKey, guard, unlock };
}

module.exports = { createAccess, deriveKey, configFromPath, AttemptLimiter, clientId };

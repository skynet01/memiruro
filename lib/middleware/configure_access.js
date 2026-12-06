const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { clientId } = require('./access');

const COOKIE = 'miruro_configure';
const SESSION_SECONDS = 30 * 24 * 60 * 60;

/** Configure sessions are independent of the access keys in Stremio install URLs. */
function createConfigureAccess({ username = 'miruro', password, secret, publicUrl, renderLogin }) {
  const enabled = !!password;
  const hmac = value => crypto.createHmac('sha256', secret).update(value).digest();
  // Hash both inputs to fixed lengths before comparing, including wrong-length credentials.
  const equal = (a, b) => crypto.timingSafeEqual(hmac(a), hmac(b));
  const version = hmac('configure-version:' + JSON.stringify([username, password])).toString('base64url');
  const publicPath = publicUrl ? new URL(publicUrl).pathname.replace(/\/+$/, '') : '';
  const basePath = req => req.baseUrl || publicPath;
  const configureUrl = req => basePath(req) + '/configure';
  // A reverse proxy that strips the install prefix also rewrites relative
  // Location headers by adding it back, so behind PUBLIC_URL redirect with an
  // absolute URL; the browser then lands on the prefixed path exactly once.
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : '';
  const redirectTo = (req, path) => (!req.baseUrl && publicOrigin ? publicOrigin : '') + path;
  function returnPath(req) {
    const candidate = req.method === 'POST' ? req.body?.returnTo : req.path;
    return typeof candidate === 'string' && /^\/(?:[^/\\?#]+\/)?configure\/?$/i.test(candidate) ? candidate : '/configure';
  }
  const cookieOptions = req => ({
    httpOnly: true,
    secure: req.secure,
    sameSite: 'lax',
    path: basePath(req) + '/'
  });
  const sign = data => hmac('configure-session:' + data).toString('base64url');

  function authenticated(req) {
    if (!enabled) return true;
    const raw = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
    if (!raw || raw.length > 1024) return false;
    try {
      const token = decodeURIComponent(raw.slice(COOKIE.length + 1));
      const [data, signature, extra] = token.split('.');
      if (!data || !signature || extra !== undefined || !equal(signature, sign(data))) return false;
      const session = JSON.parse(Buffer.from(data, 'base64url').toString());
      return Number.isSafeInteger(session.exp) && session.exp > Math.floor(Date.now() / 1000) &&
        typeof session.version === 'string' && equal(session.version, version);
    } catch (_) {
      return false;
    }
  }

  function sendLogin(req, res, status = 200, error = '') {
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).type('html').send(renderLogin({ action: configureUrl(req) + '/login', returnTo: returnPath(req), error }));
  }

  function requirePage(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');
    if (authenticated(req)) return next();
    sendLogin(req, res);
  }

  function requireApi(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');
    if (authenticated(req)) return next();
    res.status(401).json({ error: 'Log in to Configure to continue.' });
  }

  function rejectLogin(req, res, status, error) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.is('application/json')) return res.status(status).json({ error });
    sendLogin(req, res, status, error);
  }

  const limitLogin = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    keyGenerator: clientId,
    skip: () => !enabled,
    validate: { keyGeneratorIpFallback: false, trustProxy: false, xForwardedForHeader: false },
    handler: (req, res) => rejectLogin(req, res, 429, 'Too many login attempts. Try again in 15 minutes.')
  });

  function login(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!enabled) return res.redirect(303, redirectTo(req, configureUrl(req)));
    const body = req.body || {};
    const userOk = equal(typeof body.username === 'string' ? body.username : '', username);
    const passwordOk = equal(typeof body.password === 'string' ? body.password : '', password);
    if (!userOk || !passwordOk) return rejectLogin(req, res, 401, 'Wrong username or password. Try again.');
    const data = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS, version })).toString('base64url');
    res.cookie(COOKIE, data + '.' + sign(data), { ...cookieOptions(req), maxAge: SESSION_SECONDS * 1000 });
    res.redirect(303, redirectTo(req, basePath(req) + returnPath(req)));
  }

  function logout(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.clearCookie(COOKIE, cookieOptions(req));
    res.redirect(303, redirectTo(req, configureUrl(req)));
  }

  return { enabled, requirePage, requireApi, limitLogin, login, logout, configureUrl };
}

module.exports = { createConfigureAccess };

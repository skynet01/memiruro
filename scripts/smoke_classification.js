/** Recognize our signed media route, including deployments under a path prefix. */
function isProxiedMediaUrl(url) {
  try {
    const media = new URL(url);
    const parts = media.pathname.split('/');
    const [route, token, name] = parts.slice(-3);
    if (route !== 'hls' || !name || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
    // This is classification, not verification. The addon verifies the HMAC.
    const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
    return payload.k === 'm' && typeof payload.u === 'string' && Number.isFinite(payload.x);
  } catch (_) { return false; }
}

function classifyDirectPlayback({ masterOk, variantOk, mediaUrl, segmentStatus, bytes }) {
  try {
    if (!masterOk || !variantOk || ![200, 206].includes(segmentStatus) || !(bytes > 0) ||
        !['http:', 'https:'].includes(new URL(mediaUrl).protocol)) return 'failed';
    return isProxiedMediaUrl(mediaUrl) ? 'fallback' : 'direct';
  } catch (_) { return 'failed'; }
}

module.exports = { isProxiedMediaUrl, classifyDirectPlayback };

const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');

process.env.CACHE_ENABLED = 'false';
process.env.LOG_LEVEL = 'silent';
const config = require('../lib/config');
const MiruroApiClient = require('../lib/clients/miruro_api_client');
const { decodePayload, buildQuery, PoliteQueue, MiruroApiError } = MiruroApiClient;

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const noCache = (key, ttl, fn) => fn();

function encode(obj) {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
  const k = Buffer.from('miruro/catalog');
  return Buffer.from(gz.map((b, i) => b ^ k[i % k.length]));
}

function response(status, obj, extraHeaders = {}) {
  const body = status === 200 ? encode(obj) : Buffer.from(JSON.stringify(obj));
  return {
    status,
    headers: { 'content-type': status === 200 ? 'application/octet-stream' : 'application/problem+json', ...extraHeaders },
    body
  };
}

test('decodePayload reverses XOR + gzip', async () => {
  assert.deepStrictEqual(await decodePayload(encode({ a: [1, 2] }), 'miruro/catalog'), { a: [1, 2] });
});

test('buildQuery skips empty values and comma-joins arrays', () => {
  assert.strictEqual(buildQuery({ q: '', sort: '-score', genre_all: ['Action', 'Comedy'], cursor: undefined, limit: 15 }),
    'sort=-score&genre_all=Action%2CComedy&limit=15');
});

test('listAnimePage walks cursors and always sends limit=15', async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    const cursor = new URL(url).searchParams.get('cursor');
    if (!cursor) return response(200, { data: [{ id: 'a' }], has_more: true, next_cursor: 'c1' });
    if (cursor === 'c1') return response(200, { data: [{ id: 'b' }], has_more: true, next_cursor: 'c2' });
    return response(200, { data: [{ id: 'c' }], has_more: false, next_cursor: null });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  const page = await client.listAnimePage({ sort: '-popularity' }, 2);
  assert.deepStrictEqual(page.data.map(x => x.id), ['c']);
  assert.strictEqual(urls.length, 3);
  for (const u of urls) assert.strictEqual(new URL(u).searchParams.get('limit'), '15');
  const past = await client.listAnimePage({ sort: '-popularity' }, 3);
  assert.deepStrictEqual(past.data, []);
});

test('request retries 503 then succeeds, but not 400', async () => {
  let calls = 0;
  const flaky = async () => (++calls === 1 ? response(503, { detail: 'busy' }) : response(200, { data: [] }));
  const client = new MiruroApiClient(config, logger, { fetch: flaky, cacheWrap: noCache, sleep: async () => {} });
  assert.deepStrictEqual(await client.request('v1/anime', { limit: 15 }), { data: [] });
  assert.strictEqual(calls, 2);

  let badCalls = 0;
  const bad = async () => { badCalls++; return response(400, { detail: 'Unsupported catalog request.' }); };
  const client2 = new MiruroApiClient(config, logger, { fetch: bad, cacheWrap: noCache, sleep: async () => {} });
  await assert.rejects(client2.request('v1/anime'), (err) => err instanceof MiruroApiError && err.status === 400);
  assert.strictEqual(badCalls, 1);
});

test('PoliteQueue caps concurrency and spaces starts', async () => {
  const queue = new PoliteQueue({ maxConcurrent: 2, minIntervalMs: 30, burst: 1 });
  let active = 0;
  let peak = 0;
  const starts = [];
  const task = () => new Promise((resolve) => {
    active++; peak = Math.max(peak, active); starts.push(Date.now());
    setTimeout(() => { active--; resolve(); }, 20);
  });
  await Promise.all(Array.from({ length: 5 }, () => queue.run(task)));
  assert.ok(peak <= 2, `peak ${peak}`);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 25, `gap ${starts[i] - starts[i - 1]}`);
});

test('fails over to the next mirror on network errors', async () => {
  const hits = [];
  const fetch = async (url) => {
    const origin = new URL(url).origin;
    hits.push(origin);
    if (origin === 'https://www.miruro.tv') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    return response(200, { data: [] });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  await client.request('v1/anime', { limit: 15 });
  await client.request('v1/anime', { limit: 15, sort: 'x' });
  assert.deepStrictEqual(hits.slice(0, 2), ['https://www.miruro.tv', 'https://www.miruro.to']);
});

test('cloudflare block fails over; 400 does not and is remembered', async () => {
  let calls = 0;
  const fetch = async (url) => {
    calls++;
    if (new URL(url).origin === 'https://www.miruro.tv') {
      return { status: 403, headers: { 'content-type': 'text/html' }, body: Buffer.from('<title>Attention Required! | Cloudflare</title>') };
    }
    return response(400, { detail: 'Unsupported catalog request.' });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  await assert.rejects(client.request('v1/anime', { limit: 99 }), (e) => e.status === 400);
  assert.strictEqual(calls, 2);
  await assert.rejects(client.request('v1/anime', { limit: 99 }), (e) => e.status === 400);
  assert.strictEqual(calls, 2, 'second call served from failure memory');
});

test('listAnimeWindow returns exact item offsets across pages', async () => {
  const pages = [0, 1, 2].map(p => Array.from({ length: 15 }, (_, i) => ({ id: `i${p * 15 + i}` })));
  const fetch = async (url) => {
    const cursor = new URL(url).searchParams.get('cursor');
    const p = cursor ? Number(cursor) : 0;
    return response(200, { data: pages[p], has_more: p < 2, next_cursor: p < 2 ? String(p + 1) : null });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  assert.deepStrictEqual((await client.listAnimeWindow({ sort: 'x' }, 10)).map(x => x.id), Array.from({ length: 15 }, (_, i) => `i${10 + i}`));
  assert.deepStrictEqual((await client.listAnimeWindow({ sort: 'x' }, 40)).map(x => x.id), ['i40', 'i41', 'i42', 'i43', 'i44']);
  assert.deepStrictEqual(await client.listAnimeWindow({ sort: 'x' }, 100), []);
});

test('mirrors are ordered by measured latency', () => {
  const client = new MiruroApiClient(config, logger, { fetch: async () => {}, cacheWrap: noCache });
  client._recordLatency('https://www.miruro.cx', 50);
  client._recordLatency('https://www.miruro.tv', 300);
  assert.deepStrictEqual(client._rankedHealthy().slice(0, 2), ['https://www.miruro.cx', 'https://www.miruro.tv']);
});

test('one hanging endpoint tries at most two mirrors and never cools them down', async () => {
  const hits = [];
  const fetch = async (url) => {
    hits.push(new URL(url).origin);
    if (url.includes('/episodes/1/play')) throw new Error('HTTP/2 timeout after 10000ms');
    return response(200, { data: [] });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  await assert.rejects(client.request('v1/anime/x/episodes/1/play'), /timeout/);
  assert.strictEqual(hits.length, 2, 'two mirrors, not four');
  assert.strictEqual(client._rankedHealthy().length, 4, 'no mirror cooled by one bad endpoint');
  assert.deepStrictEqual(await client.request('v1/anime', { a: 1 }), { data: [] }, 'other requests unaffected');
});

test('repeated failures across requests cool a mirror; all cooling -> one recovery probe', async () => {
  let calls = 0;
  const fetch = async () => { calls++; throw new Error('ECONNRESET'); };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  for (let i = 0; i < 6; i++) await assert.rejects(client.request('v1/anime', { a: i }));
  assert.strictEqual(client._rankedHealthy().length, 0, 'every mirror struck out');
  const before = calls;
  await assert.rejects(client.request('v1/anime', { a: 'r1' }));
  assert.strictEqual(calls - before, 1, 'one recovery probe');
  await assert.rejects(client.request('v1/anime', { a: 'r2' }), /cooling down/);
  assert.strictEqual(calls - before, 1, 'then fail fast');
});

test('/play 502 gets one quick retry, not the full ladder', async () => {
  let calls = 0;
  const sleeps = [];
  const fetch = async () => { calls++; return response(502, { detail: 'no sources' }); };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async ms => { sleeps.push(ms); } });
  await assert.rejects(client.request('v1/anime/x/episodes/99/play'));
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(sleeps, [300]);
});

test('queue rejects work beyond its waiting cap', async () => {
  const queue = new PoliteQueue({ maxConcurrent: 1, minIntervalMs: 0, maxWaiting: 2 });
  const slow = () => new Promise(r => setTimeout(r, 20));
  const runs = [queue.run(slow), queue.run(slow), queue.run(slow), queue.run(slow)];
  const results = await Promise.allSettled(runs);
  assert.strictEqual(results.filter(r => r.status === 'rejected').length, 1);
});

test('http2Get rejects truncated and oversized bodies', async () => {
  const http2 = require('http2');
  const { http2Get } = MiruroApiClient;
  const server = http2.createServer();
  const sessions = new Set();
  server.on('stream', (stream, headers) => {
    if (headers[':path'] === '/big') {
      stream.respond({ ':status': 200 });
      stream.end(Buffer.alloc(2048));
    } else if (headers[':path'] === '/short') {
      stream.respond({ ':status': 200, 'content-length': '100' });
      stream.end('{"partial":');
    } else {
      // Partial body, then the server stalls.
      stream.respond({ ':status': 200 });
      stream.write('{"partial":');
    }
  });
  server.on('session', s => {
    sessions.add(s);
    s.on('error', () => {});
  });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(http2Get(`${base}/big`, { maxBytes: 1024 }), /over 1024 bytes/);
    await assert.rejects(http2Get(`${base}/short`, { timeoutMs: 2000 }), /truncated|PROTOCOL_ERROR/);
    await assert.rejects(http2Get(`${base}/stall`, { timeoutMs: 200 }), /timeout/);
  } finally {
    for (const session of sessions) session.destroy();
    server.close();
  }
});

test('an HTTP/2 timeout preserves concurrent healthy streams on the same session', async () => {
  const server = require('node:http2').createServer();
  const sessions = new Set();
  server.on('session', session => sessions.add(session));
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    if (headers[':path'] === '/stalled') return;
    setTimeout(() => {
      if (!stream.destroyed) {
        stream.respond({ ':status': 200 });
        stream.end('valid media metadata');
      }
    }, 240);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  try {
    const requests = [
      MiruroApiClient.http2Get(root + '/stalled', { timeoutMs: 150 }),
      ...Array.from({ length: 3 }, (_, i) => MiruroApiClient.http2Get(root + '/healthy-' + i, { timeoutMs: 2000 }))
    ];
    const [stalled, ...healthy] = await Promise.allSettled(requests);
    assert.match(stalled.reason?.message || '', /HTTP\/2 timeout/);
    assert.strictEqual(sessions.size, 1);
    assert.deepStrictEqual(healthy.map(result => [result.status, result.value?.status]), [
      ['fulfilled', 200], ['fulfilled', 200], ['fulfilled', 200]
    ]);
  } finally {
    for (const session of sessions) session.destroy();
    server.close();
  }
});

test('a failed health-probe round does not lock out recovery', async () => {
  let up = false;
  const fetch = async (url) => {
    if (!up) throw new Error('ENETUNREACH');
    return url.endsWith('/health') ? { status: 200, headers: {}, body: Buffer.from('{}') } : response(200, { data: [] });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  await client.probeMirrors();
  assert.strictEqual(client.recoveryInFlight, false, 'probing must not claim the recovery lease');
  up = true;
  assert.deepStrictEqual(await client.request('v1/anime', { a: 9 }), { data: [] }, 'first real request recovers');
});

test('a failed /health does not cool down a mirror that is serving real traffic', async () => {
  const fetch = async (url) => (url.endsWith('/health') ? (() => { throw new Error('challenge'); })() : response(200, { data: [] }));
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: noCache, sleep: async () => {} });
  await client.request('v1/anime', { a: 1 });
  await client.probeMirrors();
  assert.ok(client._rankedHealthy().includes('https://www.miruro.tv'));
});

test('catalog pages are keyed by cursor so a refreshed page 0 starts a new chain', async () => {
  const keys = [];
  const store = new Map();
  const cache = async (key, ttl, fn) => { keys.push(key); if (!store.has(key)) store.set(key, await fn()); return store.get(key); };
  const fetch = async (url) => {
    const cursor = new URL(url).searchParams.get('cursor');
    return response(200, { data: [{ id: cursor || 'first' }], has_more: true, next_cursor: `${cursor || 'c'}x` });
  };
  const client = new MiruroApiClient(config, logger, { fetch, cacheWrap: cache, sleep: async () => {} });
  await client.listAnimePage({ sort: 's' }, 2);
  assert.deepStrictEqual(keys.filter(k => k.startsWith('list:')), ['list:sort=s:first', 'list:sort=s:cx', 'list:sort=s:cxx']);
});

test('PoliteQueue: a burst of two starts at once; the high lane jumps the low one', async () => {
  const queue = new PoliteQueue({ maxConcurrent: 1, minIntervalMs: 20, burst: 2 });
  const order = [];
  const job = name => () => new Promise(r => { order.push(name); setTimeout(r, 5); });
  const runs = [queue.run(job('low1')), queue.run(job('low2')), queue.run(job('low3')), queue.run(job('click'), { priority: 'high' })];
  await Promise.all(runs);
  assert.deepStrictEqual(order, ['low1', 'click', 'low2', 'low3']);
});

test('PoliteQueue: high lane has its own cap, so a full low lane cannot block clicks', async () => {
  const queue = new PoliteQueue({ maxConcurrent: 1, minIntervalMs: 0, maxWaiting: 1, maxWaitingHigh: 5 });
  const slow = () => new Promise(r => setTimeout(r, 10));
  const low = [queue.run(slow), queue.run(slow), queue.run(slow)];
  const click = queue.run(slow, { priority: 'high' });
  const lowResults = await Promise.allSettled(low);
  assert.ok(lowResults.some(r => r.status === 'rejected'));
  await click;
});

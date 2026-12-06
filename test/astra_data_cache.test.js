const test = require('node:test');
const assert = require('node:assert/strict');
process.env.LOG_LEVEL = 'silent';
const config = require('../lib/config');
const Api = require('../lib/clients/miruro_api_client');
const { MetaHandler, StreamHandler } = require('../lib/handlers');
const HlsProxy = require('../lib/services/hls_proxy');
const PlaybackService = require('../lib/services/playback_service');
const logger = { warn() {}, info() {}, debug() {}, error() {} };
const playable = () => ({ tracks: [{ track: 'ssub', providers: [{ provider: 'icarus',
  servers: [{ server: 'fixture', streams: [{ url: 'https://cdn.example/video.m3u8' }] }]
}] }] });

function fixture() {
  const entries = new Map();
  const pending = new Map();
  const api = new Api(config, logger, {
    cacheGet: async key => entries.get(key),
    cacheSet: async (key, ttl, value) => { entries.set(key, value); },
    cacheWrap: async (key, ttl, load) => {
      if (entries.has(key)) return entries.get(key);
      if (pending.has(key)) return pending.get(key);
      const work = load().then(value => { entries.set(key, value); return value; })
        .finally(() => pending.delete(key));
      pending.set(key, work);
      return work;
    }
  });
  return { api, entries };
}

function handler(api, episode = 1) {
  const proxy = new HlsProxy({ secret: 'fixture', baseUrl: () => 'https://addon.example', ttlSeconds: 60 });
  const playback = new PlaybackService({ api, proxy, logger });
  playback.prewarm = () => null;
  return new StreamHandler({ api, proxy, playback, logger, config,
    resolver: { resolve: async () => ({ id: 'show', episode }) } });
}

test('finding 4: a slow stream lookup returns last-good sources with their original age', async t => {
  const realTimeout = setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => realTimeout(fn, ms === 12000 ? 80 : ms === 6000 ? 20 : ms, ...args));
  const { api, entries } = fixture();
  const fetchedAt = Date.now() - 120000;
  entries.set('play:show:1', { ...playable(), __fetchedAt: fetchedAt });
  let release;
  let calls = 0;
  api.request = () => { calls++; return new Promise(resolve => { release = resolve; }); };
  api.getAnime = async () => ({ id: 'show', episode_counts: { sub: 1 } });
  let listed;
  const getPlayback = api.getPlayback.bind(api);
  api.getPlayback = async (...args) => { listed = await getPlayback(...args); return listed; };
  try {
    const response = await handler(api).handle({ id: 'miruro:show:1', type: 'anime' });
    assert.equal(response.streams.length, 1);
    assert.equal(listed.__fetchedAt, fetchedAt);
    assert.equal(listed.__stale, true);
    assert.equal(calls, 1);
  } finally {
    release(playable());
    await new Promise(setImmediate);
  }
  assert.ok(entries.get('playnow:show:1').__fetchedAt > fetchedAt, 'background refresh fills the short cache');
});

test('finding 5: malformed playback cannot replace any good cache and permits recovery', async () => {
  const { api, entries } = fixture();
  api.request = async () => playable();
  const first = await api.getPlayback('show', 1);
  api.request = async () => ({ detail: 'temporarily unavailable' });
  const stale = await api.getPlayback('show', 1, { fresh: true, staleOk: true });
  assert.deepEqual(stale.tracks, first.tracks);
  assert.equal(stale.__fetchedAt, first.__fetchedAt);
  assert.equal(stale.__stale, true);
  assert.equal(entries.has('playfresh:show:1'), false);
  for (const key of ['play:show:1', 'playnow:show:1']) assert.equal(entries.get(key), first);
  entries.delete('playnow:show:1');
  await assert.rejects(api.getPlayback('show', 1), /malformed playback/i);
  api.request = async () => playable();
  assert.equal((await api.getPlayback('show', 1)).tracks.length, 1);
});

test('finding 15: a lagging airing brief expires on its actual TTL and cannot hide episode ten', async () => {
  const { api } = fixture();
  const row = { id: 'show', status: 'RELEASING', episode_counts: { sub: 9 },
    next_airing: { episode_number: 11, air_at: new Date(Date.now() + 86400000).toISOString() } };
  api._rememberBriefs([row], Date.now() - 20 * 60000);
  assert.equal(api.briefFor('show'), null);
  let calls = 0;
  api.getAnime = async () => { calls++; return { ...row, episode_counts: { sub: 10 } }; };
  api.request = async () => playable();
  assert.equal((await handler(api, 10).handle({ id: 'miruro:show:10', type: 'anime' })).streams.length, 1);
  assert.equal(calls, 1);
});

test('finding 15: even a fresh but lagging count does not prove an earlier episode is unavailable', async () => {
  const { api } = fixture();
  api._rememberBriefs([{ id: 'show', status: 'RELEASING', episode_counts: { sub: 9 },
    next_airing: { episode_number: 11, air_at: new Date(Date.now() + 86400000).toISOString() } }]);
  api.request = async () => playable();
  assert.equal((await handler(api, 10).handle({ id: 'miruro:show:10', type: 'anime' })).streams.length, 1);
});

test('finding 16: stalled episodes leave ready title metadata and placeholders available', async t => {
  const realTimeout = setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => realTimeout(fn, ms === 15000 ? 80 : Math.min(ms, 20), ...args));
  let release;
  const api = { getAnime: async () => ({ id: 'show', title: { english: 'Known title' }, episode_counts: { sub: 2 } }),
    listEpisodes: () => new Promise(resolve => { release = resolve; }), listCharacters: async () => [] };
  try {
    const response = await new MetaHandler(api, logger, config).handle({ id: 'miruro:show' });
    assert.equal(response.meta?.name, 'Known title');
    assert.equal(response.meta.videos.length, 2);
    assert.equal(response.cacheMaxAge, 300);
  } finally { release([]); }
});

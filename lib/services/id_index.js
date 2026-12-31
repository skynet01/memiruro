/** External ID links. All writes/builds are background work; reads have one 5 ms budget. */
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { currentSeason } = require('../constants');
const { promisify } = require('node:util');
const gzip = promisify(require('node:zlib').gzip);
const gunzip = promisify(require('node:zlib').gunzip);
const TYPES = ['imdb', 'tvdb', 'tmdb_tv', 'tmdb_movie', 'anidb', 'kitsu', 'mal', 'anilist'];
const PREFIX = 'miruro:idx:';
const ANCHORS = { anilist: 'a', mal: 'm' };
const TTL = 3 * 86400;
const FRIBB_URL = 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const tick = () => new Promise(resolve => setImmediate(resolve));
const numberEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return process.env[name]?.trim() && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
};
function values(value, type) {
  return [...new Set((Array.isArray(value) ? value : [value]).filter(v => v != null).map(String)
    .filter(v => type === 'imdb' ? /^tt\d+$/.test(v) : /^[1-9]\d*$/.test(v)))];
}
function idsOf(ids = {}) {
  return Object.fromEntries(TYPES.map(type => [type, values(ids[type], type)]).filter(([, v]) => v.length));
}
function project(row) {
  return { ids: idsOf({ imdb: row.imdb_id, tvdb: row.tvdb_id, tmdb_tv: row.themoviedb_id?.tv,
    tmdb_movie: row.themoviedb_id?.movie, anidb: row.anidb_id, kitsu: row.kitsu_id,
    mal: row.mal_id, anilist: row.anilist_id }), season: row.season || {}, offset: row.episode_offset || {} };
}
function encodeFribb(rows) {
  if (typeof rows === 'string') return JSON.stringify(rows); // MAL alias
  return JSON.stringify(rows.map(f => [TYPES.map(t => f.ids[t] || 0), f.season.tvdb ?? null,
    f.season.tmdb ?? null, f.offset.tvdb || 0, f.offset.tmdb || 0]));
}
function decodeFribb(raw) {
  const rows = JSON.parse(raw || '[]');
  if (typeof rows === 'string') return rows;
  return rows.map(([ids, tvdb, tmdb, tvdbOffset, tmdbOffset]) => ({
    ids: Object.fromEntries(TYPES.flatMap((t, i) => ids[i] ? [[t, ids[i]]] : [])),
    season: { tvdb, tmdb }, offset: { tvdb: tvdbOffset, tmdb: tmdbOffset }
  }));
}
// Records use tuples and fixed namespace positions to stay inside the Redis budget.
// Authoritative links are reconstructed instead of stored twice.
function encodeRecord(row) {
  return JSON.stringify([row.format, row.seasonYear, row.status,
    TYPES.map(t => row.external_ids[t] || 0),
    TYPES.map(t => row.external_ids[t]?.length ? 0 : row.links[t] || 0),
    row.hints.map(h => [h.season.tvdb ?? null, h.season.tmdb ?? null,
      h.offset.tvdb || 0, h.offset.tmdb || 0, h.tmdb])]);
}
function decodeRecord(id, raw) {
  const [format, seasonYear, status, own, inferred, hints] = JSON.parse(raw);
  const external_ids = Object.fromEntries(TYPES.flatMap((t, i) => own[i] ? [[t, own[i]]] : []));
  const links = Object.fromEntries(TYPES.flatMap((t, i) => own[i] || inferred[i] ? [[t, own[i] || inferred[i]]] : []));
  return { id, format, seasonYear, status, external_ids, links,
    hints: hints.map(([tvdb, tmdb, tvdbOffset, tmdbOffset, ids]) => ({ season: { tvdb, tmdb },
      offset: { tvdb: tvdbOffset, tmdb: tmdbOffset }, tmdb: ids })) };
}
function sameOwnRecord(a, b) {
  const fields = r => [r.format, r.seasonYear, r.status, r.external_ids];
  return JSON.stringify(fields(a)) === JSON.stringify(fields(b));
}
// The large download, JSON.parse and projection never run on the server event loop.
if (!isMainThread && workerData?.idIndexDownload) {
  (async () => {
    const response = await fetch(FRIBB_URL, { headers: workerData.etag ? { 'If-None-Match': workerData.etag } : {},
      signal: AbortSignal.timeout(60000) });
    if (response.status === 304) return parentPort.postMessage({ unchanged: true });
    if (!response.ok) throw Error(`Fribb HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > 32 * 1024 * 1024) throw Error('Fribb file too large');
    const rows = JSON.parse(text);
    if (!Array.isArray(rows) || !rows.length || !rows.some(r => r.anilist_id)) throw Error('Invalid Fribb list');
    parentPort.postMessage({ rows: rows.map(project), version: response.headers.get('etag') || new Date().toISOString() });
  })().catch(error => parentPort.postMessage({ error: error.message }));
}
function download(etag) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { idIndexDownload: true, etag } });
    const timer = setTimeout(() => { worker.terminate(); reject(Error('Fribb worker timed out')); }, 70000);
    worker.once('message', result => { clearTimeout(timer); result.error ? reject(Error(result.error)) : resolve(result); });
    worker.once('error', error => { clearTimeout(timer); reject(error); });
    worker.once('exit', code => { clearTimeout(timer); if (code) reject(Error(`Fribb worker exit ${code}`)); });
  });
}
function bounded(work, ms) {
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('ID index timeout')), ms); })])
    .finally(() => clearTimeout(timer));
}

class IdIndex {
  constructor({ api, logger, getRedisClient = require('../cache').getRedisClient, download: downloader = download,
    readMs = 5, now = () => Date.now(), redisRetryMs = 30000, intervalMs = numberEnv('ID_INDEX_INTERVAL_MS', 86400000),
    firstDelayMs = numberEnv('ID_INDEX_DELAY_MS', 30000) } = {}) {
    Object.assign(this, { api, logger, getRedisClient, download: downloader, readMs, now, redisRetryMs, intervalMs, firstDelayMs });
    this.redis = null;
    this.memory = new Map();
    this.lru = new Map();
    this.pending = new Map();
    this.meta = { loadedAt: null, fribbVersion: null, counts: {}, miruroLinks: 0, lastError: null };
    this.openUntil = 0;
    this.outages = 0; // Lookups can come back empty after one of these.
    this.reads = 0;
    this.generation = 0;
    this.redisRetryAt = 0;
    this.stopped = false;
  }
  load() {
    if (!this.loading) this.loading = this._load().finally(() => { this.loading = null; });
    return this.loading;
  }
  async _load() {
    try {
      this.redis = await bounded(Promise.resolve().then(() => this.getRedisClient()), 2200);
      const meta = await this._get('meta', 'state');
      if (meta) this.meta = JSON.parse(meta);
      if (this.redis && !this.fribbBackup) {
        try {
          const fribb = await this._all('fribb');
          if (Object.keys(fribb).length) await this._backupFribb(Object.entries(fribb));
        } catch (error) { this._error(error); }
      }
      if (this.redis && this.memory.size) {
        for (const [id, raw] of this._hash('records')) {
          const row = decodeRecord(id, raw);
          if (!this.pending.has(id)) this.pending.set(id, row);
        }
        this.memory.clear();
      }
      this.redisRetryAt = this.now() + this.redisRetryMs;
    } catch (_) { this.redis = null; this.redisRetryAt = this.now() + this.redisRetryMs; }
    return this;
  }
  _hash(name) {
    if (!this.memory.has(name)) this.memory.set(name, new Map());
    return this.memory.get(name);
  }
  async _get(name, key) {
    return this.redis ? bounded(this.redis.hGet(PREFIX + name, key), 2000) : this._hash(name).get(key);
  }
  async _all(name) {
    return this.redis ? bounded(this.redis.hGetAll(PREFIX + name), 2000) : Object.fromEntries(this._hash(name));
  }
  async _put(name, key, value) {
    if (this.redis) {
      await bounded(this.redis.multi().hSet(PREFIX + name, key, value).expire(PREFIX + name, TTL).exec(), 2000);
    } else this._hash(name).set(key, value);
  }
  async _remove(name, key) {
    if (this.redis) await bounded(this.redis.hDel(PREFIX + name, key), 2000);
    else this._hash(name).delete(key);
  }
  _error(error) {
    this.meta.lastError = String(error.message).replace(/https?:\/\/\S+/g, '[remote]').slice(0, 200);
    this.logger?.warn('ID index background work failed', { error: this.meta.lastError });
  }
  /** Called synchronously by the API client. No Redis, network, or parsing here. */
  ingest(rows) {
    for (const row of rows || []) {
      if (typeof row?.id !== 'string' || !row.external_ids) continue;
      this.pending.set(row.id, { id: row.id, format: row.format, seasonYear: row.season_year || 0,
        status: row.status, external_ids: idsOf(row.external_ids) });
      if (this.pending.size > 5000) this.pending.delete(this.pending.keys().next().value);
    }
    if (!this.flushTimer && !this.stopped) {
      this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush().catch(error => this._error(error)); }, 25);
      this.flushTimer.unref?.();
    }
  }
  flush() {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      if (this.loading) await this.loading;
      if (!this.redis && this.now() >= this.redisRetryAt) await this.load();
      if (this.building) await this.building;
      let changed = false;
      while (this.pending.size && !this.stopped) {
        const [id, row] = this.pending.entries().next().value;
        try {
          const previous = await this._get('records', id);
          let old = null;
          try { if (previous) old = decodeRecord(id, previous); } catch (_) { /* replace malformed records */ }
          // Redis swaps records and Fribb together, so unchanged owned fields need no enrichment reads.
          if (this.redis && old && sameOwnRecord(row, old)) {
            if (this.pending.get(id) === row) this.pending.delete(id);
            continue;
          }
          const fribb = [];
          for (const type of ['anilist', 'mal']) for (const value of row.external_ids[type] || []) {
            const match = decodeFribb(await this._get('fribb', `${ANCHORS[type]}:${value}`));
            fribb.push(...(typeof match === 'string' ? decodeFribb(await this._get('fribb', match)) : match));
          }
          changed = await this._saveRecord(row, fribb, old) || changed;
          if (this.pending.get(id) === row) this.pending.delete(id);
        } catch (error) {
          if (!this.redis) throw error;
          await this._fallback(error);
        }
      }
      if (changed) this._invalidate();
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }
  async _fallback(error) {
    this.outages++;
    this._error(error);
    this.redis = null;
    this.redisRetryAt = this.now() + this.redisRetryMs;
    this.openUntil = 0;
    // Only a compressed Fribb projection and the small request LRU are retained with Redis.
    if (this.fribbBackup) this.memory.set('fribb', new Map(JSON.parse((await gunzip(this.fribbBackup)).toString())));
    for (const hit of this.lru.values()) for (const row of hit.rows) {
      this._hash('records').set(row.id, encodeRecord(row));
      for (const [type, values] of Object.entries(row.links)) for (const value of values) {
        const ids = new Set(JSON.parse(this._hash(type).get(value) || '[]')); ids.add(row.id);
        this._hash(type).set(value, JSON.stringify([...ids]));
      }
    }
    this._invalidate();
    this._scheduleRecovery();
  }
  _scheduleRecovery() {
    if (this.stopped || this.recoveryTimer) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.flush().catch(error => this._error(error)).finally(() => {
        if (!this.redis) this._scheduleRecovery();
      });
    }, this.redisRetryMs);
    this.recoveryTimer.unref?.();
  }
  _record(row, fribb) {
    const links = structuredClone(row.external_ids);
    const hints = [];
    for (const f of fribb) {
      // A contradictory authoritative field invalidates the whole Fribb relation.
      if (TYPES.some(t => row.external_ids[t]?.length && f.ids[t]?.length && !f.ids[t].some(v => row.external_ids[t].includes(v)))) continue;
      for (const [type, ids] of Object.entries(f.ids)) if (!row.external_ids[type]?.length) {
        links[type] = [...new Set([...(links[type] || []), ...ids])];
      }
      const hint = { season: f.season, offset: f.offset, tmdb: f.ids.tmdb_tv || [] };
      if (!hints.some(h => JSON.stringify(h) === JSON.stringify(hint))) hints.push(hint);
    }
    return { ...row, links, hints };
  }
  async _saveRecord(row, fribb, old) {
    const record = this._record(row, fribb);
    if (old && encodeRecord(old) === encodeRecord(record)) return false;
    for (const type of TYPES) {
      const before = old?.links?.[type] || [];
      const after = record.links[type] || [];
      for (const value of new Set([...before, ...after])) {
        const previous = await this._get(type, value);
        const ids = new Set(JSON.parse(previous || '[]'));
        if (after.includes(value)) ids.add(row.id); else ids.delete(row.id);
        if (ids.size) await this._put(type, value, JSON.stringify([...ids]));
        else await this._remove(type, value);
        this.meta.counts[type] = (this.meta.counts[type] || 0) + (ids.size ? 1 : 0) - (previous ? 1 : 0);
      }
    }
    await this._put('records', row.id, encodeRecord(record));
    this.meta.miruroLinks += Object.values(row.external_ids).reduce((n, ids) => n + ids.length, 0) -
      Object.values(old?.external_ids || {}).reduce((n, ids) => n + ids.length, 0);
    return true;
  }
  async _lookup(type, value, siblings) {
    const recordsFor = async (t, v) => {
      const ids = JSON.parse(await this._get(t, v) || '[]');
      return (await Promise.all(ids.map(async id => {
        const raw = await this._get('records', id);
        try { return raw ? decodeRecord(id, raw) : null; } catch (_) { return null; }
      }))).filter(Boolean);
    };
    const direct = await recordsFor(type, value);
    if (!direct.length || !siblings) return direct;
    const found = new Map(direct.map(r => [r.id, r]));
    const imdb = new Set(direct.flatMap(r => r.external_ids.imdb || []));
    const joins = new Set();
    for (const r of direct) for (const t of ['tvdb', 'tmdb_tv']) for (const v of r.external_ids[t] || []) joins.add(`${t}:${v}`);
    const joined = await Promise.all([...joins].filter(join => join !== `${type}:${value}`).map(join => {
      const [t, v] = join.split(':');
      return recordsFor(t, v);
    }));
    for (const r of joined.flat()) {
      const ownImdb = r.external_ids.imdb || [];
      if (ownImdb.length && (!imdb.size || !ownImdb.some(id => imdb.has(id)))) continue;
      found.set(r.id, r);
    }
    return [...found.values()];
  }
  /** A cold Redis read has one budget, including sibling expansion. Circuit-open reads are immediate. */
  async lookup(type, value, { siblings = true, budgetMs = this.readMs } = {}) {
    if (!TYPES.includes(type)) return [];
    value = String(value);
    const key = `${type}:${value}:${siblings ? 'siblings' : 'direct'}`;
    const hit = this.lru.get(key);
    if (hit && hit.expires > Date.now()) {
      this.lru.delete(key); this.lru.set(key, hit); return hit.rows;
    }
    if (this.redis && (Date.now() < this.openUntil || this.reads >= 8)) return [];
    this.reads++;
    const generation = this.generation;
    const work = this._lookup(type, value, siblings).then(rows => {
      // Late successes still help the next click, unless ingestion replaced their data.
      if (generation === this.generation) {
        this.lru.set(key, { rows, expires: Date.now() + 60000 });
        if (this.lru.size > 256) this.lru.delete(this.lru.keys().next().value);
      }
      return rows;
    }, error => {
      if (this.redis) { this.openUntil = Date.now() + 30000; this.outages++; }
      throw error;
    }).finally(() => { this.reads--; });
    try { return await bounded(work, budgetMs); } catch (_) { return []; }
  }
  _invalidate() { this.generation++; this.lru.clear(); }
  async refreshFribb(rows, version) {
    // Invalid downloads never replace the last good projection.
    if (!Array.isArray(rows) || !rows.length) throw Error('Invalid Fribb list');
    const projections = [];
    for (const row of rows) {
      projections.push(row.ids ? row : project(row));
      if (projections.length % 250 === 0) await tick();
    }
    const fribb = new Map();
    let processed = 0;
    for (const f of projections) {
      if (++processed % 250 === 0) await tick();
      const type = f.ids.anilist?.length ? 'anilist' : 'mal';
      for (const value of f.ids[type] || []) {
        const key = `${ANCHORS[type]}:${value}`;
        if (!fribb.has(key)) fribb.set(key, []);
        fribb.get(key).push(f);
      }
    }
    // MAL aliases point to the primary row rather than duplicating Fribb records.
    for (const f of projections) {
      if (++processed % 250 === 0) await tick();
      if (f.ids.anilist?.length) for (const mal of f.ids.mal || []) {
        const key = `m:${mal}`;
        if (!fribb.has(key)) fribb.set(key, `a:${f.ids.anilist[0]}`);
      }
    }
    const existing = await this._all('records');
    const hashes = new Map([['fribb', new Map()], ['records', new Map()]]);
    for (const [key, value] of fribb) {
      hashes.get('fribb').set(key, encodeFribb(value));
      if (++processed % 250 === 0) await tick();
    }
    for (const type of TYPES) hashes.set(type, new Map());
    let n = 0;
    let ownLinks = 0;
    let badRecords = 0;
    for (const [id, raw] of Object.entries(existing)) {
      let row;
      try { row = decodeRecord(id, raw); } catch (_) { badRecords++; continue; }
      const matches = ['anilist', 'mal'].flatMap(t => (row.external_ids[t] || []).flatMap(v => {
        const match = fribb.get(`${ANCHORS[t]}:${v}`);
        return (typeof match === 'string' ? fribb.get(match) : match) || [];
      }));
      const record = this._record(row, matches);
      hashes.get('records').set(row.id, encodeRecord(record));
      for (const type of TYPES) {
        ownLinks += row.external_ids[type]?.length || 0;
        for (const v of record.links[type] || []) {
          const hash = hashes.get(type);
          if (!hash.has(v)) hash.set(v, []);
          hash.get(v).push(row.id);
        }
      }
      if (++n % 100 === 0) await tick();
    }
    for (const type of TYPES) for (const [v, ids] of hashes.get(type)) {
      hashes.get(type).set(v, JSON.stringify(ids));
      if (++processed % 250 === 0) await tick();
    }
    const next = { ...this.meta, loadedAt: new Date().toISOString(), fribbVersion: version,
      counts: Object.fromEntries(TYPES.map(t => [t, hashes.get(t).size])), miruroLinks: ownLinks, badRecords, lastError: null };
    await this._backupFribb(hashes.get('fribb'));
    if (this.redis) {
      // Stage in fixed temporary hashes, then swap all of them in one transaction.
      for (const [name, hash] of hashes) {
        const key = PREFIX + 'build:' + name;
        await bounded(this.redis.del(key), 2000);
        const entries = [...hash];
        if (!entries.length) entries.push(['__empty', '[]']);
        for (let i = 0; i < entries.length; i += 200) {
          await bounded(this.redis.multi().hSet(key, Object.fromEntries(entries.slice(i, i + 200))).expire(key, TTL).exec(), 2000);
          await tick();
        }
      }
      const tx = this.redis.multi();
      for (const name of hashes.keys()) {
        tx.rename(PREFIX + 'build:' + name, PREFIX + name);
        tx.hDel(PREFIX + name, '__empty');
      }
      tx.hSet(PREFIX + 'meta', 'state', JSON.stringify(next)).expire(PREFIX + 'meta', TTL);
      await bounded(tx.exec(), 2000);
    } else {
      hashes.set('meta', this._hash('meta'));
      this.memory = hashes;
    }
    this.meta = next;
    this._invalidate();
  }
  async _backupFribb(entries) {
    const backupEntries = [];
    for (const entry of entries) {
      backupEntries.push(JSON.stringify(entry));
      if (backupEntries.length % 250 === 0) await tick();
    }
    this.fribbBackup = await gzip(Buffer.from('[' + backupEntries.join(',') + ']'));
  }
  runOnce() {
    if (this.running) return this.running;
    this.running = this._run().finally(() => { this.running = null; });
    return this.running;
  }
  async _run() {
    if (!this.redis) await this.load();
    await this.flush();
    try {
      const hasFribb = this.redis ? await bounded(this.redis.hLen(PREFIX + 'fribb'), 2000) > 0 : this._hash('fribb').size > 0;
      const result = await this.download(hasFribb ? this.meta.fribbVersion : null);
      if (result.unchanged && !this.fribbBackup) await this._backupFribb(Object.entries(await this._all('fribb')));
      if (!result.unchanged) {
        await this.flush();
        this.building = this.refreshFribb(result.rows, result.version);
        try { await this.building; } finally { this.building = null; }
      }
    } catch (error) { this._error(error); }
    if (!this.api || this.stopped) return this.snapshot();
    try {
      const fribb = await this._all('fribb');
      const checked = await this._all('meta');
      for (const kind of ['anilist', 'mal']) {
        const unlinked = [];
        const linked = await this._all(kind);
        for (const key of Object.keys(fribb)) {
          if (key.startsWith(ANCHORS[kind] + ':') && !fribb[key].startsWith('"') && (!Number(checked[key]) || this.now() - Number(checked[key]) >= 7 * 86400000) && !linked[key.split(':')[1]]) unlinked.push(Number(key.split(':')[1]));
        }
        for (let i = 0; i < unlinked.length && !this.stopped; i += 100) {
          const batch = unlinked.slice(i, i + 100);
          this.ingest(await this.api.lookupByExternalIds(kind, batch, { priority: 'low' }));
          await this.flush();
          // A successful absence is checked too; failures remain eligible for the next run.
          if (this.redis) await bounded(this.redis.multi().hSet(PREFIX + 'meta',
            Object.fromEntries(batch.map(id => [`${ANCHORS[kind]}:${id}`, String(this.now())]))).expire(PREFIX + 'meta', TTL).exec(), 2000);
          else for (const id of batch) this._hash('meta').set(`${ANCHORS[kind]}:${id}`, String(this.now()));
        }
      }
      const { season, year } = currentSeason();
      for (const filters of [{ status: 'RELEASING', sort: '-popularity' }, { tracks_in: 'sub', sort: '-started_on' }]) {
        this.ingest((await this.api.listAnimePage(filters, 0, { priority: 'low' })).data);
      }
      this.ingest(await this.api.trendingSeason(season, year));
      await this.flush();
      this.meta.loadedAt = new Date().toISOString();
      this.meta.counts = Object.fromEntries(await Promise.all(TYPES.map(async t => [t,
        this.redis ? await this.redis.hLen(PREFIX + t) : this._hash(t).size])));
      const records = await this._all('records');
      let ownLinks = 0;
      let checkedRecords = 0;
      for (const [id, raw] of Object.entries(records)) {
        try { ownLinks += Object.values(decodeRecord(id, raw).external_ids).reduce((s, ids) => s + ids.length, 0); }
        catch (_) { this.meta.badRecords = (this.meta.badRecords || 0) + 1; }
        if (++checkedRecords % 100 === 0) await tick();
      }
      this.meta.miruroLinks = ownLinks;
      await this._put('meta', 'state', JSON.stringify(this.meta));
      if (this.redis) for (const name of [...TYPES, 'records', 'fribb']) await this.redis.expire(PREFIX + name, TTL);
      this.logger?.info('ID index build finished', this.snapshot());
    } catch (error) { this._error(error); }
    return this.snapshot();
  }
  async recordAudit(summary) {
    this.meta.lastAudit = summary;
    await this._put('meta', 'state', JSON.stringify(this.meta));
  }
  snapshot() { return { ...this.meta, counts: { ...this.meta.counts } }; }
  start() {
    if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT || this.timer) return false;
    this.stopped = false;
    this.load().catch(error => this._error(error));
    if (!this.intervalMs) return false;
    const run = () => this.runOnce().catch(error => this._error(error));
    this.timer = setTimeout(() => { run(); this.timer = setInterval(run, this.intervalMs); this.timer.unref?.(); }, this.firstDelayMs);
    this.timer.unref?.();
    return true;
  }
  stop() { this.stopped = true; clearTimeout(this.timer); clearInterval(this.timer); clearTimeout(this.flushTimer); clearTimeout(this.recoveryTimer); this.timer = null; }
}
module.exports = IdIndex;
module.exports.TYPES = TYPES;
module.exports.TTL = TTL;

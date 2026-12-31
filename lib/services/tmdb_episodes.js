function titleKey(name) {
  if (typeof name !== 'string') return '';
  const key = name.normalize('NFKD').toLowerCase().replace(/×/g, 'x')
    .replace(/\bpart\s+(one|two|three|\d+)\b/g, (_, n) => ({ one: 1, two: 2, three: 3 })[n] || n)
    .replace(/[^\p{L}\p{N}]/gu, '');
  return key.length >= 6 && !/^(episode|part|chapter)\d+$/.test(key) ? key : '';
}

function near(date, other) {
  return Math.abs(Date.parse(date) - Date.parse(other)) <= 7 * 86400000;
}

// Dice similarity on character triples tolerates punctuation, word order and
// small translation changes. Never use it to choose between numbered parts.
function similarity(a, b) {
  if (!a || !b || a.match(/\d+$/)?.[0] !== b.match(/\d+$/)?.[0]) return 0;
  const triples = s => {
    const set = new Set();
    for (let i = 0; i + 2 < s.length; i++) set.add(s.slice(i, i + 3));
    return set;
  };
  const x = triples(a), y = triples(b);
  let common = 0;
  for (const t of x) if (y.has(t)) common++;
  return 2 * common / (x.size + y.size);
}

function unique(rows, field) {
  const map = new Map();
  for (const row of rows) {
    const key = row[field];
    if (key) map.set(key, map.has(key) ? null : row);
  }
  return map;
}

// Only interpolate short, contiguous runs within one season and one Miruro entry.
function orderedMatches(entries, episodes, targets = entries) {
  const local = episodes.filter(e => e.kind === 'regular' && e.episode_number > 0 && e.episode_number < 10000);
  const byNumber = unique(local, 'episode_number'), remote = unique(entries, 'episode');
  const dates = unique(local, 'aired_on'), airDates = unique(entries, 'date');
  const matches = new Map();
  for (const target of targets) {
    if (!target.title || remote.get(target.episode) !== target) continue;
    const anchor = step => {
      for (let i = 1; i <= 6; i++) {
        const e = remote.get(target.episode + step * i);
        if (!e) break;
        const ep = dates.get(e.date);
        if (ep && airDates.get(e.date) === e) return { ep, shift: ep.episode_number - e.episode };
      }
    };
    const left = anchor(-1), right = anchor(1);
    if (!left || !right || left.shift !== right.shift) continue;
    const ep = byNumber.get(target.episode + left.shift);
    if (!ep || !near(ep.aired_on, target.date)) continue;
    const name = titleKey(ep.title);
    if (airDates.get(ep.aired_on) && airDates.get(ep.aired_on) !== target && dates.get(ep.aired_on) === ep) continue;
    if (entries.some(e => e !== target && e.title === name && near(e.date, ep.aired_on))) continue;
    const score = similarity(name, target.title);
    if (score < 0.4) continue;
    let ambiguous = false;
    for (let n = left.ep.episode_number; n <= right.ep.episode_number; n++) {
      const other = byNumber.get(n), otherTarget = remote.get(n - left.shift);
      if (!other || !otherTarget || (other !== ep &&
          (similarity(titleKey(other.title), target.title) >= score - 0.1 ||
           similarity(name, otherTarget.title) >= score - 0.1))) {
        ambiguous = true;
        break;
      }
    }
    if (!ambiguous) matches.set(target, ep);
  }
  return matches;
}

/** Keep the API key out of logs and cache keys. */
class TmdbEpisodes {
  constructor({ key, cacheWrap, request = fetch, aniZip }) {
    this.aniZip = aniZip;
    this.key = key;
    this.cache = cacheWrap;
    this.request = request;
    this.cooldown = 0;
    this.active = 0;
  }

  async _load(path, project) {
    try {
      return await this.cache('tmdb-dates:v3:' + path, data => data.rows.length ? 21600 : 300, async () => {
        if (Date.now() < this.cooldown || this.active >= 4) throw Error('Unavailable');
        this.active++;
        try {
          const url = new URL('https://api.themoviedb.org/3/tv/' + path);
          url.searchParams.set('api_key', this.key);
          const res = await this.request(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
          if (res.status === 404) return { rows: [] };
          if (!res.ok) throw Error('Metadata unavailable');
          return { rows: project(await res.json()) };
        } catch {
          this.cooldown = Date.now() + 30000;
          throw Error('TMDB unavailable');
        } finally {
          this.active--;
        }
      });
    } catch {
      return null;
    }
  }

  async season(id, number) {
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(number) || number < 1) return null;
    const data = await this._load(id + '/season/' + number, json => {
      if (json.season_number !== number) return [];
      return json.episodes.filter(e => e.season_number === number && Number.isSafeInteger(e.episode_number) &&
        e.episode_number > 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.air_date) && e.air_date <= new Date().toISOString().slice(0, 10))
        .map(e => ({ date: e.air_date, episode: e.episode_number, season: number, title: titleKey(e.name) }));
    });
    return data?.rows;
  }

  // The weekly check starts with Miruro episodes. Never assume their season numbers match TMDB.
  async coordinates(id, stopped, local = []) {
    if (!/^[1-9]\d*$/.test(id)) return null;
    const show = await this._load(String(id), json => json.seasons.map(s => s.season_number).filter(n => n > 0));
    if (!show || show.rows.length > 100) return null;
    const byDate = new Map();
    const ordered = new Map(), byNumber = new Map();
    for (const number of show.rows) {
      if (stopped()) return null;
      const episodes = await this.season(id, number);
      if (!episodes) return null;
      // Matching a long show takes hundreds of milliseconds. Pause between batches and seasons.
      for (let i = 0; i < episodes.length; i += 200) {
        for (const [target, ep] of orderedMatches(episodes, local, episodes.slice(i, i + 200))) {
          ordered.set(ep.episode_number, ordered.has(ep.episode_number) ? null : target);
        }
        await new Promise(resolve => setImmediate(resolve));
        if (stopped()) return null;
      }
      for (const e of episodes) {
        if (!byNumber.has(e.episode)) byNumber.set(e.episode, []);
        byNumber.get(e.episode).push(e);
        byDate.set(e.date, byDate.has(e.date) ? null : e);
        if (e.title) byDate.set(e.title, byDate.has(e.title) ? null : e);
      }
    }
    return { byDate, ordered, byNumber };
  }

  coordinate({ byDate, ordered, byNumber }, ep) {
    const named = byDate.get(titleKey(ep.title));
    if (named && near(named.date, ep.aired_on)) return named;
    const mapped = byDate.get(ep.aired_on) || ordered.get(ep.episode_number);
    if (mapped || !this.aniZip) return mapped;
    // This proposes an audit request only. Playback must verify the episode ID.
    const possible = byNumber.get(ep.absolute_number)?.filter(e =>
      Math.abs(Date.parse(e.date) - Date.parse(ep.aired_on)) <= 14 * 86400000);
    return possible?.length === 1 ? possible[0] : null;
  }

  async linkedEpisode(id, target, lists) {
    if (!this.aniZip) return null;
    const tv = lists.filter(({ c }) => c.format === 'TV' && c.external_ids.tvdb?.length === 1);
    if (tv.length !== 1) return null;
    const [{ c, episodes }] = tv;
    const nearby = episodes.filter(ep => ep.kind === 'regular' && ep.absolute_number > 0 &&
      ep.episode_number > 0 && ep.episode_number < 10000 &&
      Math.abs(Date.parse(ep.aired_on) - Date.parse(target.date)) <= 14 * 86400000);
    if (!nearby.length) return null;
    const data = await this._load(id + '/season/' + target.season + '/episode/' + target.episode + '/external_ids',
      json => Number.isSafeInteger(json.tvdb_id) && json.tvdb_id > 0 ? [json.tvdb_id] : []);
    const episodeId = data?.rows[0];
    if (!episodeId) return null;
    const records = await this.aniZip.list(c, 'tvdb', c.external_ids.tvdb[0]);
    const linked = records.filter(e => e.tvdbEpisode === episodeId);
    if (linked.length !== 1) return null;
    const [record] = linked;
    const hits = nearby.filter(ep => ep.absolute_number === record.absolute && ep.aired_on === record.date &&
      (!ep.aired_season_number || ep.aired_season_number === record.season));
    if (hits.length !== 1) return null;
    const name = titleKey(hits[0].title);
    if (!name || !target.title || name.match(/\d+$/)?.[0] !== target.title.match(/\d+$/)?.[0]) return null;
    const linkedName = titleKey(record.title);
    if (similarity(linkedName, target.title) < 0.6 &&
        (linkedName !== name || similarity(name, target.title) < 0.25)) return null;
    return { id: c.id, episode: hits[0].episode_number };
  }

  async match(id, season, episode, candidates, api, priority) {
    const direct = candidates.filter(c => c.format !== 'MOVIE' && c.external_ids?.tmdb_tv?.includes(id));
    if (!direct.length) return null;
    const entries = await this.season(id, season);
    const target = entries?.find(e => e.episode === episode);
    if (!target || entries.filter(e => e.episode === episode).length !== 1) return null;
    const dated = [], named = [];
    const lists = [];
    const uniqueName = target.title && entries.filter(e => e.title === target.title).length === 1;
    for (const c of direct) {
      const episodes = await api.listEpisodes(c.id, { priority, status: c.status });
      lists.push({ c, episodes });
      for (const ep of episodes) {
        if (ep.kind !== 'regular' || !Number.isSafeInteger(ep.episode_number) ||
            ep.episode_number < 1 || ep.episode_number >= 10000) continue;
        const hit = { id: c.id, episode: ep.episode_number };
        if (!near(ep.aired_on, target.date)) continue;
        const name = titleKey(ep.title);
        if (ep.aired_on === target.date) {
          if (!name || !entries.some(e => e !== target && e.title === name && near(e.date, ep.aired_on))) dated.push(hit);
        }
        if (uniqueName && name === target.title) named.push(hit);
      }
    }
    if (named.length > 1) return null;
    const uniqueDate = dated.length === 1 && entries.filter(e => e.date === target.date).length === 1;
    if (uniqueDate && named.length && dated[0] !== named[0]) return null;
    if (uniqueDate || named.length) return uniqueDate ? dated[0] : named[0];
    const hits = [];
    for (const { c, episodes } of lists) {
      if (c.format !== 'TV') continue;
      const ep = orderedMatches(entries, episodes, [target]).get(target);
      if (ep) hits.push({ id: c.id, episode: ep.episode_number });
    }
    return hits.length === 1 ? hits[0] : hits.length ? null : this.linkedEpisode(id, target, lists);
  }
}
module.exports = TmdbEpisodes;

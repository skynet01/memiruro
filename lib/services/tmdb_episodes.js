/** Fetch only dates and coordinates. Keep the API key out of logs and cache keys. */
class TmdbEpisodes {
  constructor({ key, cacheWrap, request = fetch }) {
    this.key = key;
    this.cache = cacheWrap;
    this.request = request;
    this.cooldown = 0;
    this.active = 0;
  }

  async _load(path, project) {
    try {
      return await this.cache('tmdb-dates:v1:' + path, data => data.rows.length ? 21600 : 300, async () => {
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
        .map(e => ({ date: e.air_date, episode: e.episode_number, season: number }));
    });
    return data?.rows;
  }

  // The weekly check starts with Miruro episodes. Never assume their season numbers match TMDB.
  async coordinates(id, stopped) {
    if (!/^[1-9]\d*$/.test(id)) return null;
    const show = await this._load(String(id), json => json.seasons.map(s => s.season_number).filter(n => n > 0));
    if (!show || show.rows.length > 100) return null;
    const byDate = new Map();
    for (const number of show.rows) {
      if (stopped()) return null;
      const episodes = await this.season(id, number);
      if (!episodes) return null;
      for (const e of episodes) byDate.set(e.date, byDate.has(e.date) ? null : e);
    }
    return byDate;
  }

  async match(id, season, episode, candidates, api, priority) {
    const direct = candidates.filter(c => c.format !== 'MOVIE' && c.external_ids?.tmdb_tv?.includes(id));
    if (!direct.length) return null;
    const entries = await this.season(id, season);
    const target = entries?.find(e => e.episode === episode);
    if (!target || entries.filter(e => e.date === target.date || e.episode === episode).length !== 1) return null;
    let hit = null;
    for (const c of direct) {
      const episodes = await api.listEpisodes(c.id, { priority, status: c.status });
      for (const ep of episodes) {
        if (ep.kind !== 'regular' || ep.aired_on !== target.date || !Number.isSafeInteger(ep.episode_number) ||
            ep.episode_number < 1 || ep.episode_number >= 10000) continue;
        if (hit) return null;
        hit = { id: c.id, episode: ep.episode_number };
      }
    }
    return hit;
  }
}
module.exports = TmdbEpisodes;

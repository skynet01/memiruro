// Ani.zip identifies the TVDB season and absolute number separately, including
// specials that consume an absolute number without advancing the regular season.
class AniZipEpisodes {
  constructor({ cacheWrap, request = fetch }) {
    this.cache = cacheWrap;
    this.request = request;
    this.active = 0;
    this.retryAt = 0;
  }

  async list(candidate, kind, value) {
    const ids = candidate.external_ids;
    const key = ids?.anilist?.[0];
    if (candidate.format !== 'TV' || !/^[1-9]\d*$/.test(key) || !ids[kind]?.includes(value)) return [];
    try {
      const data = await this.cache('anizip:v3:' + key, d => d.rows.length ? 86400 : 600, async () => {
        if (Date.now() < this.retryAt || this.active >= 3) throw Error('Unavailable');
        this.active++;
        try {
          const res = await this.request('https://api.ani.zip/mappings?anilist_id=' + key,
            { signal: AbortSignal.timeout(5000), redirect: 'error' });
          if (res.status === 404) return { rows: [] };
          if (!res.ok) throw Error('Unavailable');
          const { mappings, episodes } = await res.json();
          if (String(mappings?.anilist_id) !== key) return { rows: [] };
          const tvdb = String(mappings.thetvdb_id);
          const rows = Object.values(episodes).filter(e => String(e.tvdbShowId) === tvdb &&
            Number.isSafeInteger(e.seasonNumber) && e.seasonNumber > 0 &&
            Number.isSafeInteger(e.episodeNumber) && e.episodeNumber > 0 &&
            /^\d{4}-\d{2}-\d{2}$/.test(e.airDate))
            .map(e => ({ season: e.seasonNumber, episode: e.episodeNumber, date: e.airDate,
              absolute: e.absoluteEpisodeNumber, title: e.title?.en, tvdbEpisode: e.tvdbId }));
          return { tvdb, imdb: mappings.imdb_id, rows };
        } catch {
          this.retryAt = Date.now() + 30000;
          throw Error('Ani.zip unavailable');
        } finally { this.active--; }
      });
      if (!ids.tvdb?.includes(data.tvdb) || data[kind] !== value) return [];
      return data.rows;
    } catch { return []; }
  }

  async match(candidates, rows, kind, value, season, episode, prior = null) {
    const direct = candidates.filter(c => c.format === 'TV' && c.external_ids?.[kind]?.includes(value));
    if (!direct.length || direct.length > 3) return prior;
    const lists = await Promise.all(direct.map(c => this.list(c, kind, value)));
    const matches = direct.map((c, i) => {
      const entries = lists[i];
      const targets = entries.filter(e => e.season === season && e.episode === episode);
      const old = prior?.id === c.id && rows.find(r => r.id === c.id && r.ep.episode_number === prior.episode)?.ep;
      if (old?.absolute_number && entries.some(e => e.absolute === old.absolute_number &&
          e.date === old.aired_on && (e.season !== season || e.episode !== episode))) prior = null;
      if (targets.length !== 1) return null;
      const target = targets[0];
      if (target.date > new Date().toISOString().slice(0, 10)) return null;
      const eligible = rows.filter(r => r.id === c.id && r.ep.kind === 'regular' &&
        (!r.ep.aired_season_number || r.ep.aired_season_number === season));
      const numbered = eligible.filter(r => r.ep.absolute_number > 0 && r.ep.absolute_number === target.absolute);
      // An unnumbered duplicate cannot displace an explicit absolute number.
      const hits = numbered.length ? numbered.filter(r => r.ep.aired_on === target.date ||
        (target.title && r.ep.title === target.title && Math.abs(Date.parse(r.ep.aired_on) - Date.parse(target.date)) === 86400000))
        : eligible.filter(r => !r.ep.absolute_number && r.ep.aired_on === target.date);
      if (hits.length !== 1 || (!hits[0].ep.absolute_number && entries.filter(e => e.date === target.date).length !== 1)) return null;
      return { id: c.id, episode: hits[0].ep.episode_number };
    });
    const hits = matches.filter(Boolean);
    return hits.length === 1 ? hits[0] : hits.length ? null : prior;
  }
}
module.exports = AniZipEpisodes;

#!/usr/bin/env node
/**
 * End-to-end release gate against a running addon (local or deployed).
 *   node scripts/smoke.js [baseUrl]
 * Checks: every catalog (plus a genre filter and search) returns items, a
 * poster loads, meta has videos, streams resolve, the first stream's playlist
 * is #EXTM3U, and one media segment returns 206 with bytes.
 */
const base = (process.argv[2] || process.env.ADDON_URL || 'http://127.0.0.1:61328').replace(/\/+$/, '');
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; return cond; };
const get = async (path) => { const r = await fetch(path.startsWith('http') ? path : base + path); return r; };
const json = async (path) => (await get(path)).json();

(async () => {
  const manifest = await json('/manifest.json');
  ok(manifest.id && manifest.catalogs.length > 0, `manifest ${manifest.id} v${manifest.version}, ${manifest.catalogs.length} catalogs`);
  ok(JSON.stringify(manifest).length < 8192, `manifest size ${JSON.stringify(manifest).length} bytes (< 8 KB)`);
  ok(!manifest.catalogs.some(c => /dubbed|upcoming|updated/.test(c.id)), `default shelves: ${manifest.catalogs.map(c => c.name.replace('Miruro ', '')).join(', ')}`);

  let first;
  for (const c of manifest.catalogs) {
    const { metas = [] } = await json(`/catalog/${c.type}/${c.id}.json`);
    ok(metas.length > 0, `catalog ${c.id}: ${metas.length} items`);
    first = first || metas.find(m => m.poster);
    if (c.extra.some(e => e.name === 'genre')) {
      const g = await json(`/catalog/${c.type}/${c.id}/genre=Action.json`);
      ok((g.metas || []).length > 0, `catalog ${c.id} genre=Action: ${(g.metas || []).length} items`);
    }
    if (c.extra.some(e => e.name === 'skip') && c.id === 'miruro_popular') {
      const p2 = await json(`/catalog/${c.type}/${c.id}/skip=${metas.length}.json`);
      const overlap = (p2.metas || []).filter(m => metas.some(x => x.id === m.id)).length;
      ok((p2.metas || []).length > 0 && overlap === 0, `catalog ${c.id} page 2: ${(p2.metas || []).length} items, ${overlap} repeated`);
    }
    if (c.extra.some(e => e.name === 'search')) {
      const s = await json(`/catalog/${c.type}/${c.id}/search=frieren.json`);
      ok((s.metas || []).some(m => /frieren/i.test(m.name)), `search "frieren" on ${c.id}: ${(s.metas || []).length} items`);
    }
  }

  const meta0 = (await json(`/meta/anime/${process.env.SMOKE_ID || 'miruro:wHWR9m4VQ8GLW4GP9_ZTblQXn9f0phB8'}.json`)).meta;
  const linkNames = (meta0?.links || []).map(l => l.name);
  ok(['AniList', 'MyAnimeList'].every(n => linkNames.includes(n)), `meta links: ${linkNames.filter(n => !/^[A-Z][a-z]+$/.test(n) || ['AniList'].includes(n)).join(', ')}`);

  const poster = await get(first.poster);
  const posterBytes = (await poster.arrayBuffer()).byteLength;
  ok(poster.ok && posterBytes > 0, `poster ${poster.status}, ${posterBytes} bytes`);

  const target = process.env.SMOKE_ID || 'miruro:wHWR9m4VQ8GLW4GP9_ZTblQXn9f0phB8';
  const { meta } = await json(`/meta/anime/${target}.json`);
  ok(meta && meta.name && meta.description && meta.poster, `meta "${meta?.name}"`);
  ok(meta && meta.videos && meta.videos.length > 0, `meta videos: ${meta?.videos?.length}`);

  const video = meta.videos[0];
  const { streams = [] } = await json(`/stream/anime/${video.id}.json`);
  ok(streams.length > 0, `streams for ${video.id}: ${streams.length}`);
  ok(streams.every(s => /⌚ \d+ min/.test(s.title)), 'every stream title has a duration label');
  const options = streams.map(s => `${s.name.split('\n')[1]}${/^Backup/.test(s.title) ? ' (backup)' : ''}`);
  console.log(`      options: ${options.join(', ')}`);
  ok(options.some(o => /^Original/.test(o)), 'an Original option is offered');
  ok(options.some(o => /^Dub/.test(o)), 'a Dub option is offered (Frieren has a dub)');
  ok(streams.every(s => s.subtitles?.length), 'every entry carries subtitles');
  ok(streams.some(s => /\b(4K|1440p|1080p|720p|480p)\b/.test(s.name)), 'at least one entry shows a quality tag');

  let played = 0;
  for (const s of streams) {
    const started = Date.now();
    const pl = await get(s.url);
    const text = await pl.text();
    const subTracks = (text.match(/TYPE=SUBTITLES/g) || []).length;
    const audioLangs = [...text.matchAll(/TYPE=AUDIO[^\n]*LANGUAGE="([^"]+)"/g)].map(m => m[1]);
    console.log(`      playlist: ${subTracks} subtitle tracks inside, audio languages: ${audioLangs.join(',') || 'single track'}`);
    if (!ok(pl.ok && text.startsWith('#EXTM3U'), `${s.name.split('\n')[1]}: source picked in ${Date.now() - started}ms (${pl.status})`)) continue;
    let mediaPlaylist = text;
    let mediaUrl = text.split('\n').find(l => l && !l.startsWith('#'));
    if (/#EXT-X-STREAM-INF/.test(text)) {
      const child = await get(mediaUrl);
      mediaPlaylist = await child.text();
      ok(child.ok && mediaPlaylist.startsWith('#EXTM3U'), `  variant playlist ${child.status}`);
      mediaUrl = mediaPlaylist.split('\n').find(l => l && !l.startsWith('#'));
    }
    const seg = await fetch(mediaUrl, { headers: { Range: 'bytes=0-2047' } });
    const bytes = (await seg.arrayBuffer()).byteLength;
    if (ok(seg.status === 206 || (seg.status === 200 && bytes > 0), `  segment ${seg.status}, ${bytes} bytes`)) played++;
    if (s.subtitles?.length) {
      const sub = await get(s.subtitles[0].url);
      const subText = await sub.text();
      ok(sub.ok && /^(\uFEFF)?(WEBVTT|\[Script Info\])/.test(subText), `  subtitle ${s.subtitles[0].lang} (${s.subtitles.length} tracks): ${sub.status} ${sub.headers.get('content-type')}`);
    }
    const again = Date.now();
    const repeat = await get(s.url);
    await repeat.text();
    ok(repeat.ok, `  second click ${Date.now() - again}ms (remembered source)`);
  }
  ok(played > 0, `${played} stream(s) played end to end`);

  // Playback routes chosen on the configure page.
  const cfgPath = cfg => `/${encodeURIComponent(JSON.stringify(cfg))}`;
  const routeHosts = new Set(streams.map(s => new URL(s.url).host));
  console.log(`      default route serves /play from: ${[...routeHosts].join(', ')}`);
  const cf = await json(`${cfgPath({ route: 'cloudflare' })}/stream/anime/${video.id}.json`);
  ok((cf.streams || []).length > 0 && cf.streams.every(s => s.url.startsWith(base)), `cloudflare route: ${(cf.streams || []).length} streams on the public URL`);
  const cfPlay = await get(cf.streams[0].url);
  ok(cfPlay.ok && (await cfPlay.text()).startsWith('#EXTM3U'), `  cloudflare route playlist ${cfPlay.status}`);

  const started = Date.now();
  const direct = await json(`${cfgPath({ route: 'direct' })}/stream/anime/${video.id}.json`);
  const ds = direct.streams || [];
  ok(ds.length > 0 && ds.every(s => s.behaviorHints?.proxyHeaders && s.behaviorHints.notWebReady && /\/play\//.test(s.url)),
    `direct route: ${ds.length} entries with proxyHeaders (${Date.now() - started}ms): ${ds.map(s => s.name.split('\n')[1]).join(', ')}`);
  // Simulate Stremio's streaming-server proxy: the entry's headers go on every request,
  // /play answers with absolute source URLs, and the video comes from the source.
  for (const s of ds.filter(x => !/^Backup/.test(x.title))) {
    const headers = s.behaviorHints.proxyHeaders.request;
    const t0 = Date.now();
    const master = await (await fetch(s.url, { headers })).text();
    const first = master.split('\n').find(l => l && !l.startsWith('#')) || '';
    const absolute = /^https?:\/\//.test(first) && !first.includes('/hls/');
    let mediaUrl = first;
    if (/#EXT-X-STREAM-INF/.test(master)) {
      const media = await (await fetch(mediaUrl, { headers })).text();
      mediaUrl = new URL(media.split('\n').find(l => l && !l.startsWith('#')), mediaUrl).toString();
    }
    const seg = await fetch(mediaUrl, { headers: { ...headers, Range: 'bytes=0-1023' } });
    ok(absolute && (seg.status === 206 || seg.status === 200),
      `  direct ${s.name.split('\n')[1]}: picked in ${Date.now() - t0}ms, source URLs ${absolute ? 'absolute' : 'PROXIED'}, segment ${seg.status} from ${new URL(mediaUrl).host}`);
    const fallback = await (await fetch(s.url)).text();
    ok(/\/hls\//.test(fallback), '  without Stremio proxy headers the same entry falls back to proxying');
  }

  const shelves = await json(`${cfgPath({ shelves: 'popular,updated' })}/manifest.json`);
  ok(shelves.catalogs.map(c => c.id).join() === 'miruro_popular,miruro_updated', `configured manifest shelves: ${shelves.catalogs.map(c => c.id).join(', ')}`);

  // Titles opened from Cinemeta / anime metadata addons must resolve too.
  const external = [
    ['series', 'tt22248376:2:3', 'Cinemeta (IMDb) season 2 ep 3'],
    ['movie', 'tt5311514', 'Cinemeta (IMDb) movie'],
    ['anime', 'kitsu:46474:1', 'Kitsu'],
    ['series', 'mal:52991:1', 'MyAnimeList'],
    ['series', 'anilist:154587:1', 'AniList']
  ];
  for (const [type, id, label] of external) {
    const res = await json(`/stream/${type}/${id}.json`);
    ok((res.streams || []).length > 0, `${label} ${id}: ${(res.streams || []).length} streams`);
  }
  const simpsons = await json('/stream/series/tt0096697:1:1.json');
  ok((simpsons.streams || []).length === 0, 'non-anime IMDb title returns no streams');

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });

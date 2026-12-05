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
  const options = streams.map(s => s.name.split('\n')[1]);
  console.log(`      options: ${options.join(', ')}`);
  ok(options.includes('Original') || options.includes('Original + Subs'), 'an Original option is offered');
  ok(options.includes('Dub'), 'a Dub option is offered (Frieren has a dub)');

  let played = 0;
  for (const s of streams) {
    const started = Date.now();
    const pl = await get(s.url);
    const text = await pl.text();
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

const test = require('node:test');
const assert = require('node:assert/strict');
const IdIndex = require('../lib/services/id_index');
const IdResolver = require('../lib/services/id_resolver');
const IdAudit = require('../lib/services/id_audit');
test('weekly audit round trips every carried external id and logs summary, with one failure notice', async () => {
  const logs = [];
  const logger = { info: (...args) => logs.push(args), warn() {} };
  const row = { id: 'a', format: 'TV', external_ids: { imdb: ['tt1'], anidb: ['2'], tvdb: ['3'], anilist: ['4'], tmdb_tv: ['5'] } };
  const api = { listAnimePage: async (f, p, opts) => { assert.equal(opts.priority, 'low'); return { data: [row] }; },
    listEpisodes: async (id, opts) => { assert.equal(opts.priority, 'low'); return [{ episode_number: 1, absolute_number: 1, aired_season_number: 1 }]; } };
  const index = new IdIndex({ api, logger, getRedisClient: async () => null });
  await index.load(); await index.refreshFribb([{ anilist_id: 4, themoviedb_id: { tv: 5 }, season: { tvdb: 1, tmdb: 1 } }], 'fixture');
  index.ingest([row]); await index.flush();
  const resolver = new IdResolver({ api, index });
  const audit = new IdAudit({ api, index, resolver, logger });
  const good = await audit.runOnce();
  assert.equal(good.failed, 0); assert.equal(good.checks, 5);
  assert.ok(logs.some(([line]) => line === 'ID audit finished'));
  const resolve = resolver.resolve.bind(resolver);
  resolver.resolve = (type, id, opts) => id.startsWith('anidb:') ? null : resolve(type, id, opts);
  const bad = await audit.runOnce();
  assert.equal(bad.failed, 1);
  assert.equal(logs.filter(([line]) => line.startsWith('NOTICE id-audit:')).length, 1);
  assert.match(logs.at(-2)[0], /1 of 1 titles.*E1 \(AniDB\).*no match.*select episode 1/);
  assert.deepEqual(bad.examples, ['anidb:2:1']);
});

test('notice groups checks by title and gives a safe, actionable example within the watcher limit', async () => {
  const rows = ['a', 'b'].map(id => ({ id, title: { english: id === 'a' ? 'Other' : 'One Piece\nhttps://example.com/private' },
    external_ids: { imdb: [id === 'a' ? 'tt1' : 'tt2'] } }));
  const api = { listAnimePage: async () => ({ data: rows }), listEpisodes: async id =>
    (id === 'a' ? [1] : [579, 580]).map(episode_number => ({ episode_number, aired_season_number: 16 })) };
  const index = { snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {},
    lookup: async (_, value) => [{ id: value === 'tt1' ? 'a' : 'b' }] };
  const logs = [];
  const resolver = { resolve: async () => ({ id: 'other', episode: 1 }) };
  const audit = new IdAudit({ api, index, resolver, logger: { info: line => logs.push(line) } });
  assert.equal((await audit.runOnce()).failed, 3);
  assert.match(logs[0], /2 of 2 titles.*One Piece S16E1 \(IMDb\).*wrong video.*select episode 579/);
  assert.doesNotMatch(logs[0], /\n|private|tt2/);
  assert.ok(logs[0].length <= 300);
  resolver.resolve = async () => { throw Error('private'); };
  await audit.runOnce();
  assert.match(logs[2], /Retry later.*addon logs/);
  assert.doesNotMatch(logs[2], /private|wrong video/);
});

test('incomplete season explains the lookup failure without claiming a playback outage', async () => {
  const row = { id: 'a', title: 'One Piece', format: 'TV', external_ids: { tvdb: ['1'] } };
  const api = { listAnimePage: async () => ({ data: [row] }), listEpisodes: async () => [
    { episode_number: 578, absolute_number: 578, aired_season_number: 15, kind: 'special' },
    { episode_number: 579, absolute_number: 579, aired_season_number: 16 },
    { episode_number: 628, absolute_number: null, aired_season_number: 16 }
  ] };
  const index = { snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {}, lookup: async () => [row] };
  const logs = [];
  const audit = new IdAudit({ api, index, resolver: new IdResolver({ api, index }), logger: { info: line => logs.push(line) } });
  await audit.runOnce();
  assert.match(logs[0], /2 of 2 ID checks failed. Playback wasn't tested.*S16E1.*verify the season numbering.*check the episode title/);
  row.external_ids = { tmdb_tv: ['1'] };
  assert.equal((await audit.runOnce()).missingTmdb, 2);
  assert.match(logs[2], /2 had no verified TMDB match/);
});

test('aligned TMDB multi-entry audit uses season order and survives restarts without repeating weekly work', async () => {
  const rows = ['a','b'].map((id,n)=>({id,format:'TV',external_ids:{anilist:[String(n+1)],tmdb_tv:['55']}}));
  let pages=0;
  const api={listAnimePage:async()=>{pages++;return {data:rows}},listEpisodes:async id=>[{episode_number:1,aired_season_number:1,absolute_number:id==='a'?1:2}]};
  const index=new IdIndex({api,getRedisClient:async()=>null});
  await index.load();await index.refreshFribb([1,2].map(anilist_id=>({anilist_id,themoviedb_id:{tv:55},season:{tvdb:1,tmdb:1}})),'v1');
  index.ingest(rows);await index.flush();
  const resolver=new IdResolver({api,index});const logger={info(){},warn(){}};
  const first=new IdAudit({api,index,resolver,logger});
  assert.equal((await first.runOnce()).failed,0);
  const restarted=new IdAudit({api,index,resolver,logger});
  await restarted.runOnce({scheduled:true});
  assert.equal(pages,2);
});

test('movies and season-zero entries cannot shift a regular episode in the audit', async () => {
  const row = { id: 'show', format: 'TV', external_ids: { tvdb: ['42'] } };
  const candidates = [{ id: 'film', format: 'MOVIE' },
    { id: 'ova', format: 'OVA', hints: [{ season: { tvdb: 0 }, tmdb: [] }] }, row];
  const index = { snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {}, lookup: async () => candidates };
  const api = { listAnimePage: async () => ({ data: [row] }), listEpisodes: async id => {
    assert.equal(id, 'show');
    return [{ episode_number: 1, aired_season_number: 1, absolute_number: 1 }];
  } };
  const resolver = new IdResolver({ api, index });
  const audit = new IdAudit({ api, index, resolver, logger: { info() {} } });
  assert.equal((await audit.runOnce()).failed, 0);
});

test('scheduled episodes and unreleased titles cannot trigger a catalog notice', async () => {
  const row = { id: 'a', external_ids: { anilist: ['1'] }, next_airing: { episode_number: 2, air_at: '2099-01-01' } };
  const api = { listAnimePage: async () => ({ data: [row, { ...row, id: 'b', status: 'NOT_YET_RELEASED' }] }),
    listEpisodes: async () => [{ episode_number: 1, aired_on: '2099-01-01' }, { episode_number: 2 }] };
  const index = { snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {}, lookup: async () => [] };
  const logs = [];
  const audit = new IdAudit({ api, index, resolver: { resolve: async () => null }, logger: { info: line => logs.push(line) } });
  const result = await audit.runOnce();
  assert.equal(result.checks, 0);
  assert.equal(result.titles, 0);
  assert.deepEqual(logs, ['ID audit finished']);
});

function longShow(episodes, extra = []) {
  const row = { id: 'show', title: 'Long Show', format: 'TV', external_ids: { imdb: ['tt1'] } };
  const asked = [];
  const logs = [];
  const audit = new IdAudit({
    api: { listAnimePage: async () => ({ data: [row] }), listEpisodes: async () => episodes },
    index: { snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {}, lookup: async () => [row] },
    resolver: { aniZip: { list: async () => extra }, resolve: async (type, id) => { if (asked.at(-1) !== id) asked.push(id); return null; } },
    logger: { info: line => logs.push(line) }
  });
  return { audit, asked, logs };
}
const ep = (episode_number, aired_season_number, aired_on) =>
  ({ episode_number, absolute_number: episode_number, aired_season_number, aired_on, kind: 'regular' });

test('the audit lets other work run between checks of a long show', async () => {
  const { audit, asked } = longShow(Array.from({ length: 60 }, (_, i) => ep(i + 1, 1)));
  const seen = [];
  let done = false;
  const watch = () => { seen.push(asked.length); if (!done) setImmediate(watch); };
  setImmediate(watch);
  await audit.runOnce();
  done = true;
  assert.equal(asked.length, 60);
  assert.ok(seen.length >= 30, `other work ran ${seen.length} times`);
  assert.ok(seen.every((n, i) => !i || n - seen[i - 1] <= 2), `checks per turn: ${seen}`);
});

test('episodes without a known season position are counted apart and never raise a notice', async () => {
  // Episode 3 has no season, so nothing places it or the later rows of season 2.
  const { audit, asked, logs } = longShow([ep(1, 1), ep(2, 2), ep(3, null), ep(4, 2), ep(5, 3)]);
  const result = await audit.runOnce();
  assert.deepEqual(asked, ['tt1:1:1', 'tt1:2:1', 'tt1:3:1']);
  assert.equal(result.checks, 3);
  assert.equal(result.unplaced, 2);
  assert.match(logs[0], /3 of 3 ID checks failed/);

  const gapsOnly = longShow([ep(1, null), ep(2, 1), ep(3, null), ep(4, 2)]);
  const quiet = await gapsOnly.audit.runOnce();
  assert.equal(quiet.failed, 0);
  assert.equal(quiet.unplaced, 4);
  assert.deepEqual(gapsOnly.logs, ['ID audit finished']);
});

test('a unique Ani.zip date places episodes around a missing season tag', async () => {
  const days = ['2020-01-01', '2020-01-08', '2020-01-15', '2020-01-22'];
  const { audit, asked } = longShow([ep(1, 1, days[0]), ep(2, 2, days[1]), ep(3, null, days[2]), ep(4, 2, days[3])],
    [[1, 1], [2, 1], [2, 2], [2, 3]].map(([season, episode], i) => ({ season, episode, date: days[i] })));
  assert.equal((await audit.runOnce()).unplaced, 0);
  assert.deepEqual(asked, ['tt1:1:1', 'tt1:2:1', 'tt1:2:2', 'tt1:2:3']);
});

test('skipped episodes also let other work run', async () => {
  // Season 1 starts after an untagged row and season 2 follows another, so every row is skipped.
  const rows = Array.from({ length: 1000 }, (_, i) => ep(i + 1, i === 0 || i === 500 ? null : i < 500 ? 1 : 2));
  const { audit } = longShow(rows);
  let turns = 0, done = false;
  const watch = () => { turns++; if (!done) setImmediate(watch); };
  setImmediate(watch);
  const result = await audit.runOnce();
  done = true;
  assert.equal(result.unplaced, 1000);
  assert.ok(turns >= 10, `other work ran ${turns} times`);
});

test('Ani.zip never replaces a known position unless the absolute number proves it', async () => {
  const days = ['2020-01-01', '2020-01-08', '2020-01-15'];
  const rows = [ep(1, 1, days[0]), ep(2, 1, days[1]), ep(3, null, days[2])];
  const record = { season: 2, episode: 1, date: days[0], absolute: 14 };
  const conflict = longShow(rows, [record]);
  await conflict.audit.runOnce();
  assert.equal(conflict.asked[0], 'tt1:1:1');
  const proven = longShow(rows, [{ season: 1, episode: 2, date: days[0], absolute: 1 }]);
  await proven.audit.runOnce();
  assert.equal(proven.asked[0], 'tt1:1:2');
});

test('an uncertain row needs an Ani.zip record that does not contradict it', async () => {
  const rows = [ep(1, 1, '2020-01-01'), ep(2, 2, '2020-01-08'), ep(3, null, '2020-01-15'), ep(4, 2, '2020-01-22')];
  const { audit, asked } = longShow(rows, [
    { season: 2, episode: 2, date: '2020-01-15', absolute: 9 }, { season: 3, episode: 1, date: '2020-01-22', absolute: 4 }]);
  assert.equal((await audit.runOnce()).unplaced, 2);
  assert.deepEqual(asked, ['tt1:1:1', 'tt1:2:1']);
});

test('a missing tag inside season 1 is skipped, but a new untagged episode is still checked', async () => {
  const { audit, asked } = longShow([ep(1, 1), ep(2, null), ep(3, 1), ep(4, null)]);
  assert.equal((await audit.runOnce()).unplaced, 2);
  assert.deepEqual(asked, ['tt1:1:1', 'tt1:1:4']);
});

test('audit lookups wait for a slow index instead of reporting a miss', async () => {
  const row = { id: 'show', format: 'TV', external_ids: { anidb: ['7'] }, links: { anidb: ['7'] } };
  const budgets = [];
  const index = { snapshot: () => ({}), ingest() {}, flush() {}, recordAudit() {},
    lookup: async (kind, value, { budgetMs } = {}) => { budgets.push(budgetMs); return [row]; } };
  const api = { listAnimePage: async () => ({ data: [row] }), listEpisodes: async () => [ep(1, 1)] };
  const audit = new IdAudit({ api, index, resolver: new IdResolver({ api, index }), logger: { info() {} } });
  assert.equal((await audit.runOnce()).failed, 0);
  assert.deepEqual(budgets, [250, 250]);
});

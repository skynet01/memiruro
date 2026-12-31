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
  assert.match(logs.at(-2)[0], /Scan finished, no bugs found\. 1 of 5.*Not found: 1 lookup on 1 title, e\.g\. Untitled E1 \(AniDB\)/);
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
  assert.match(logs[0], /Possible bug: 3 lookups on 2 titles opened the wrong episode, e\.g\. One Piece S16E1 \(IMDb\) opened another title instead of episode 579/);
  assert.doesNotMatch(logs[0], /\n|private|tt2/);
  assert.ok(logs[0].length <= 300);
  resolver.resolve = async () => { throw Error('private'); };
  await audit.runOnce();
  assert.match(logs[2], /Scan incomplete\..*Scan problem: 3 lookups on 2 titles didn't finish.*addon logs/);
  assert.doesNotMatch(logs[2], /private|Possible bug|Not found|no bugs/);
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
  assert.match(logs[0], /no bugs found\. 2 of 2.*Not found: 2 lookups on 1 title.*S16E1/);
  assert.doesNotMatch(logs[0], /Possible bug|Scan problem/);
  row.external_ids = { tmdb_tv: ['1'] };
  assert.equal((await audit.runOnce()).missingTmdb, 2);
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
  assert.match(logs[0], /3 of 3 lookups/);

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

test('the notice separates bugs, missing matches and unfinished lookups, and stays within the watcher limit', async () => {
  const { audit, logs } = longShow([ep(1, 1), ep(2, 1), ep(3, 1), ep(4, 1)]);
  audit.api.listAnimePage = async () => ({ data: [{ id: 'show', title: 'A very long show title that keeps on going', format: 'TV', external_ids: { imdb: ['tt1'] } }] });
  audit.resolver.resolve = async (type, id) => {
    const n = Number(id.split(':')[2]);
    if (n === 4) throw Error('private');
    return n === 3 ? null : { id: 'show', episode: n === 2 ? 9 : n };
  };
  const result = await audit.runOnce();
  assert.deepEqual([result.wrong, result.notFound, result.unfinished, result.failed], [1, 1, 1, 3]);
  const parts = logs[0].replace('NOTICE id-audit: ', '').split(' | ');
  assert.equal(parts.length, 4);
  assert.match(parts[0], /^Scan incomplete\. 3 of 4 lookups/);
  assert.match(parts[1], /^Possible bug: 1 lookup on 1 title opened the wrong episode, .* S1E2 \(IMDb\) opened episode 9 instead of 2/);
  assert.match(parts[2], /^Scan problem: 1 lookup on 1 title didn't finish/);
  assert.match(parts[3], /^Not found: 1 lookup on 1 title, .* S1E3 \(IMDb\)/);
  assert.ok(parts.join(' | ').length <= 650, `${parts.join(' | ').length} characters`);
});

test('a scan that lost the ID index reports itself as failed instead of listing missing titles', async () => {
  const { audit, logs } = longShow([ep(1, 1), ep(2, 1)]);
  audit.index.outages = 0;
  audit.resolver.resolve = async () => { audit.index.outages++; return null; };
  const result = await audit.runOnce();
  assert.equal(result.indexLost, true);
  assert.match(logs[0], /^NOTICE id-audit: Scan failed\. .*ID index.*Ignore/);
  assert.doesNotMatch(logs[0], /Not found|Possible bug/);
});

test('a title the index cannot return right after saving it is a scan problem, not a missing match', async () => {
  const { audit } = longShow([ep(1, 1)]);
  audit.index.lookup = async () => [];
  const result = await audit.runOnce();
  assert.deepEqual([result.unfinished, result.notFound], [1, 0]);
});

test('a scan that crashes sends one notice until a scan works again', async () => {
  const { audit, logs } = longShow([ep(1, 1)]);
  audit.logger.warn = () => {};
  const page = audit.api.listAnimePage;
  audit.api.listAnimePage = async () => { throw Error('private'); };
  assert.equal(await audit._scheduledRun(), false);
  assert.equal(await audit._scheduledRun(), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^NOTICE id-audit: Scan failed\. It stopped before finishing/);
  assert.doesNotMatch(logs[0], /private/);
  audit.api.listAnimePage = page;
  assert.equal(await audit._scheduledRun(), true);
});

test('a wrong guess by the scan is not reported as a bug', async () => {
  const days = ['2020-01-01', '2020-01-08', '2020-01-15'];
  // Episode 2 is really S1E2, but Miruro tags it season 2 and a placeholder shares its date.
  // The scan then counts episode 3 as S1E2.
  const rows = [ep(1, 1, days[0]), ep(2, 2, days[1]), ep(3, 1, days[2]), { ...ep(4, null, days[1]), absolute_number: null }];
  const records = [{ season: 1, episode: 2, date: days[1], absolute: 2 }];
  const run = async opened => {
    const { audit } = longShow(rows, records);
    audit.resolver.resolve = async (type, id) => ({ id: 'show', episode: { 'tt1:1:1': 1, 'tt1:1:2': opened, 'tt1:2:1': 2 }[id] });
    return audit.runOnce();
  };
  const right = await run(2);
  assert.deepEqual([right.wrong, right.failed, right.checks], [0, 0, 2]);
  assert.equal((await run(1)).wrong, 1);
  // The right answer still counts when the scan skipped that episode as not yet aired.
  rows[1].episode_number = 50;
  const page = { data: [{ id: 'show', format: 'TV', external_ids: { imdb: ['tt1'] }, next_airing: { episode_number: 9, air_at: '2099-01-01' } }] };
  const { audit } = longShow(rows, records);
  audit.api.listAnimePage = async () => page;
  audit.resolver.resolve = async (type, id) => ({ id: 'show', episode: id === 'tt1:1:1' ? 1 : 50 });
  assert.equal((await audit.runOnce()).wrong, 0);
  // No catalog record for the number at all: the scan can't call that a bug.
  records[0].episode = 7;
  assert.equal((await run(1)).wrong, 0);
});

test('two episodes claiming one catalog number are not checked unless one is proven', async () => {
  const days = ['2020-01-01', '2020-01-08', '2020-01-15'];
  const { audit, asked } = longShow([ep(1, 1, days[0]), ep(3, 1, days[1]), ep(4, null, days[2])],
    [{ season: 1, episode: 1, date: days[1], absolute: 3 }]);
  const result = await audit.runOnce();
  assert.deepEqual(asked, ['tt1:1:1', 'tt1:1:4']);
  assert.equal(result.checks, 2);
});

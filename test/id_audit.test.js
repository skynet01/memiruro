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

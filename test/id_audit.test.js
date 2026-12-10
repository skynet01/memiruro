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
  assert.match(logs.at(-2)[0], /^NOTICE id-audit: 1 of 5 checks failed \(anidb:2:1\)$/);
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

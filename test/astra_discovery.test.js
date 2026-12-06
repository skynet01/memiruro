const test = require('node:test');
const assert = require('node:assert/strict');
const Discovery = require('../lib/services/source_discovery');
const Playback = require('../lib/services/playback_service');
const {logger,prefix,src,data,world} = require('./helpers/astra_playback');

test('audit 11: discovery defers hosts until Retry-After expires', async () => {
  const answer=data(src('limited'));
  const { health, service, calls } = world(answer, () => new Response(null,{status:429,headers:{'Retry-After':'600'}}));
  const api = { listAnimePage: async () => ({data:['a','b','c','d'].map(id=>({id}))}), request:async()=>answer };
  const d = new Discovery({ api, health, playback:service, logger });
  const result = await d.runOnce();
  assert.equal(calls.length,1);
  assert.equal(result.probes,1);
  assert(!health.isBenched('provider','limited'));
  assert.equal(health.discovery.streaks.limited,-1);
});

test('audit 12: discovery probes distinct dub URLs sharing a server label',async()=>{
  const answer=data(src('broken','restricted'));
  answer.tracks.push({track:'dub',providers:[src('working','restricted')]});
  const {health,service,calls}=world(answer,url=>url.startsWith(prefix('broken'))?new Response(null,{status:403}):null,['restricted']);
  health.discovery.promoted=['restricted'];
  const api={listAnimePage:async()=>({data:[{id:'a'},{id:'b'}]}),request:async()=>answer};
  const result=await new Discovery({api,playback:service,health,logger,envExcluded:['restricted']}).runOnce();
  assert.deepEqual(result.demoted,[]);
  assert(calls.some(u=>u.startsWith(prefix('working'))));
  const testSource=Playback.flattenSources(answer).find(s=>s.track==='dub');
  assert(await service._race([testSource],undefined,{audio:'dub'}));
});


test('health recovery preserves observations from an already running discovery', async () => {
  const Health = require('../lib/services/source_health');
  const durable = new Health().toJSON();
  durable.discovery.promoted = ['recovered'];
  durable.discovery.streaks.recovered = 6;
  let available = false;
  const {health,service} = world(data(src('primary')));
  health.store = {load:async()=>{if(!available) throw new Error('offline');return durable;},save:async()=>{}};
  health.storeReady = false;
  await health.load();
  let release;
  const gate = new Promise(resolve=>{release=resolve;});
  let sampling;
  const started = new Promise(resolve=>{sampling=resolve;});
  const api = {listAnimePage:async()=>{sampling();await gate;return {data:[{id:'a'}]};},request:async()=>data(src('primary'))};
  const run = new Discovery({api,playback:service,health,logger}).runOnce();
  await started;
  available = true;
  await health.save();
  release();
  await run;
  assert.equal(health.discovery.streaks.primary,1);
  assert.equal(health.discovery.streaks.recovered,6);
  assert.deepEqual(health.discovery.promoted,['recovered']);
});

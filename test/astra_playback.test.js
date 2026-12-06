const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const Playback = require('../lib/services/playback_service');
const Health = require('../lib/services/source_health');
const {logger,play,prefix,media,src,data,world,child} = require('./helpers/astra_playback');

test('audit 1: reopening after a later segment failure selects the backup', async () => {
  const { service, calls, proxy } = world(data(src('primary'),src('backup')), url =>
    url === prefix('primary') + '/second.ts' ? new Response(null, { status: 403 }) : null);
  const payload = { ...play, p: 'primary' };
  const m3u8 = await service.resolve(payload);
  const segments = m3u8.split('\n').filter(s => s.startsWith('https:'));
  assert.equal(await child(proxy, segments[1]), 502);
  assert.equal(service._isFresh(service.peek(payload)), false);
  await service.resolve(payload);
  assert.equal(service.peek(payload).source.provider, 'backup');
  assert(calls.some(url => url.startsWith(prefix('backup'))));
});

test('audit 7: cached playlists preserve CDN back-off', async () => {
  const { proxy, calls, health } = world(data());
  const url = prefix('primary') + '/video.m3u8';
  health.noteHost(url, 'primary');
  proxy.rememberPlaylist(url, media, url, {});
  health.recordFailure({ url, error: 'rate', retryAfterMs: 120000 });
  assert(health.isBenched('host', 'primary.example'));
  assert.equal(await child(proxy, proxy.proxyUrl(url, {}, undefined, 'playlist')), 200);
  assert.equal(calls.length, 0);
  assert.equal(health.isBenched('host', 'primary.example'), true);
});

test('audit 2: Direct group timeout uses a warm proxied winner', async t => {
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => original(ms === 40000 ? 160 : ms === 30000 ? 80 : ms));
  const { service } = world(data(src('slow'),src('backup')), async (url, {signal}) => {
    if (url.startsWith(prefix('slow'))) await wait(1000, null, {signal});
  });
  assert.match(await service.resolve(play), /EXTM3U/);
  assert.equal(service.peek(play).source.provider, 'backup');
  assert.match(await service.resolve({ ...play, d:1, r:prefix('slow') }, { absolute:true }), /EXTM3U/);
  assert.match(await service.resolve(play), /EXTM3U/);
});

test('audit 6: final fallback includes recovered exact URLs', async () => {
  const { service, calls } = world(data(src('first'),src('second')), url => {
    return new Response(null, { status:404 });
  });
  await assert.rejects(service.resolve(play), { status:404 });
  // The other source receives a new CDN URL, as on a refreshed Miruro answer.
  const newer = data(src('new-first'), src('second'));
  service.api.getPlayback = async () => newer;
  service.proxy.fetchImpl = async url => {
    calls.push(url);
    if (url.startsWith(prefix('new-first'))) return new Response(null, {status:404});
    return url.endsWith('.m3u8') ? new Response(media) : new Response(Buffer.alloc(188,0x47));
  };
  calls.length = 0;
  assert.match(await service.resolve(play), /EXTM3U/);
  assert.equal(service.peek(play).source.provider, 'second');
});

test('audit 10: demotion retires fast, late and grouped prewarm winners', async () => {
  const { service, health, calls } = world(data(src('excluded'),src('backup')), undefined, ['excluded']);
  health.discovery.promoted = ['excluded'];
  const payload = { ...play, p:'excluded' };
  await service.resolve(payload);
  const late = {...payload,e:2};
  await service.resolve(late);
  service.peek(late).at -= 65000;
  health.discovery.promoted = [];
  await service.resolve(payload);
  assert.equal(service.peek(payload).source.provider, 'backup');
  await service.resolve(late);
  assert.equal(service.peek(late).source.provider, 'backup');
  assert.deepEqual(health.excludedFor(['excluded']), ['excluded']);
  assert(calls.some(u => u.startsWith(prefix('backup'))));
});

test('audit 8: separate audio failures invalidate the remembered winner', async () => {
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",LANGUAGE="ja",NAME="Japanese",DEFAULT=YES,URI="https://audio.example/r.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100,AUDIO="g"\nv.m3u8';
  const { service, health, calls, proxy } = world(data(src('primary'),src('backup')), url => {
    if (url === prefix('primary')+'/master.m3u8') return new Response(master);
    if (url === prefix('audio') + '/second.ts') return new Response(null, {status:403});
  });
  const payload = {...play,p:'primary'};
  const m3u8 = await service.resolve(payload);
  const audioUrl = m3u8.match(/TYPE=AUDIO[^\n]*URI="([^"]+)"/)[1];
  assert.equal(await child(proxy,audioUrl), 200);
  const target = proxy.verify(new URL(audioUrl).pathname.split('/')[2]);
  assert.equal(target.provider, 'primary');
  assert.equal(typeof target.rendition, 'string');
  assert.equal(health.providerForHost('audio.example'),'primary');
  const signedSegment = proxy.rewritePlaylist(media, target.url, target.headers, proxy.freshExpiry(), undefined, target)
    .split('\n').filter(line => line.startsWith('https:'))[1];
  assert.equal(await child(proxy, signedSegment), 502);
  assert(health.isBenched('host','audio.example'));
  const before = calls.length;
  await service.resolve(payload);
  assert(calls.length > before);
  assert.equal(service.peek(payload).source.provider,'backup');
});

test('audit 8: signed identity owns health on shared hosts; legacy stays host-only', async () => {
  const health=new Health();
  const {proxy}=world(data());
  proxy.health=health;
  const url=prefix('shared')+'/first.ts';
  health.noteHost(url,'one');
  const targetFromOne=proxy.verify(proxy.sign(url,{Referer:prefix('one')},undefined,'media', { provider:'one', rendition:'one-stream' }));
  health.noteHost(url,'two');
  for(let i=0;i<3;i++)proxy._reportHealth(targetFromOne,{upstreamStatus:403});
  assert(!health.isBenched('provider','two'));
  assert(health.isBenched('provider','one'));
  const legacy=proxy.verify(proxy.sign(url,{},undefined,'media'));
  for(let i=0;i<3;i++)proxy._reportHealth(legacy,{upstreamStatus:403});
  assert(!health.isBenched('provider','two'));
});

test('audit 18: Multi-audio rejects a cap whose retained group lacks English', async () => {
  const master=['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="A",NAME="Japanese",LANGUAGE="ja",URI="ja.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="B",NAME="Japanese",LANGUAGE="ja",URI="ja-high.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="B",NAME="English",LANGUAGE="en",URI="en-high.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1280x720,AUDIO="A"','720.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=200,RESOLUTION=1920x1080,AUDIO="B"','1080.m3u8'].join('\n');
  const answer=data(src('primary'));
  answer.tracks.push({track:'dub',providers:[src('primary')]});
  assert(Playback.availableOptions(answer).some(o=>o.option==='multi'));
  const {service}=world(answer,url=>url.endsWith('master.m3u8')?new Response(master):null);
  await assert.rejects(service.resolve({...play,t:'multi',q:'720'}), {status:404});
});

test('audit 9: later HTML segments fail before committing video bytes',async()=>{
  const {PassThrough}=require('node:stream');
  const {proxy,health}=world(data(),()=>new Response('<html>Service temporarily unavailable.</html>',{status:200,headers:{'Content-Type':'text/html'}}));
  const res=new PassThrough();
  const headers={};
  Object.assign(res,{status(code){this.code=code;return this;},setHeader(k,v){headers[k.toLowerCase()]=v;},removeHeader(k){delete headers[k.toLowerCase()];},json(body){this.end(JSON.stringify(body));}});
  const output=[];
  res.on('data',chunk=>output.push(chunk));
  const token=proxy.sign(prefix('cdn')+'/second.ts',{},undefined,'media');
  await proxy.middleware()({headers:{},method:'GET',params:{token}},res);
  assert.equal(res.code,502);
  assert.doesNotMatch(Buffer.concat(output).toString(),/<html>/);
  assert.equal(health.hosts.get('cdn.example').lastFailure,'denied');
});

test('audit 3: ordinary clicks do not renew a Direct failure cooldown',async t=>{
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  let down=true;
  const {service}=world(data(src('preferred'),src('backup')),url=>down && url.startsWith(prefix('preferred'))?new Response(null,{status:404}):null);
  const token={...play,d:1,r:prefix('preferred')};
  assert.equal((await service._pick(token,true)).direct,false);
  down=false;
  for(let i=0;i<4;i++){
    clock+=50000;
    assert.equal((await service._pick(token,true)).direct,i>0);
  }
  clock+=61000;
  assert.equal((await service._pick(token,true)).direct,true);
});

test('audit 17: Direct proxies an HTTP child required by the selected source', async()=>{
  const answer=data(src('primary'),src('backup'));
  const {service}=world(answer,url=>url===prefix('primary')+'/master.m3u8'?new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nhttp://rendition.example/video.m3u8'):null);
  const result=await service.resolve({...play,d:1,r:prefix('primary')},{absolute:true});
  assert.doesNotMatch(result,/\nhttp:/);
  assert.match(result,/https:\/\/addon.example\/hls\//);
});

test('audit 22: late verification is shared and immediate clicks stay warm',async()=>{
  const answer=data(src('primary'));
  const {service,calls}=world(answer);
  await service.resolve(play);
  service.peek(play).sourcesAt-=100000;
  const before=calls.length;
  let reads=0;
  service.api.getPlayback=async()=>{reads++; return {...answer,__fetchedAt:Date.now()};};
  for(let i=0;i<3;i++)await service.resolve(play);
  assert.equal(calls.length-before,2);
  assert.equal(reads,1);
});

test('audit 13: recovery merges durable promotion before the first replacement save', async () => {
  let saved = new Health().toJSON();
  saved.discovery.promoted = ['recovered'];
  saved.discovery.streaks.recovered = 6;
  let available = false;
  let writes = 0;
  const health = new Health({ logger, store: {
    load: async () => { if (!available) throw new Error('Redis read timed out'); return saved; },
    save: async state => { saved = state; writes++; }
  } });
  assert.equal(await health.load(), false);
  health.recordSuccess({ provider:'other',url:prefix('other')+'/episode' });
  await health.save();
  assert.equal(writes,0);
  available = true;
  await health.save();
  assert.equal(writes,1);
  const next = new Health();
  next.restore(saved);
  assert.deepEqual(next.excludedFor(['recovered']),[]);
  assert.equal(saved.discovery.streaks.recovered,6);
  assert.equal(saved.providers.other.n,1);
});

test('demoted promoted winners cannot use a grouped prewarm shortcut', async () => {
  const {service,health} = world(data(src('excluded'),src('backup')),undefined,['excluded']);
  health.discovery.promoted = ['excluded'];
  const payload = {...play,p:'excluded'};
  await service.resolve(payload);
  const grouped = {...payload,d:1,r:prefix('excluded')};
  service.choices.set(service._keyFor(grouped),service.peek(payload));
  health.discovery.promoted = [];
  assert.equal((await service._pick(grouped,false)).winner.source.provider,'backup');
});

test('explicit Retry-After prevents the last-resort probe of a throttled source', async () => {
  const {service,calls} = world(data(src('limited')),() => new Response(null,{status:429,headers:{'Retry-After':'600'}}));
  await assert.rejects(service.resolve(play),{status:404});
  const before = calls.length;
  await assert.rejects(service.resolve(play),{status:404});
  assert.equal(calls.length,before);
});

for (const hop of ['variant redirect','segment redirect','audio key']) {
  test(`Direct proxies a required HTTP ${hop}`, async () => {
    const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",LANGUAGE="ja",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100,AUDIO="g"\nvideo.m3u8';
    const {service} = world(data(src('primary')),url => {
      if (url.endsWith('/master.m3u8')) return new Response(master);
      if (hop === 'variant redirect' && url === prefix('primary')+'/video.m3u8') return new Response(null,{status:302,headers:{Location:'http://plain.example/video.m3u8'}});
      if (hop === 'segment redirect' && url === prefix('primary')+'/first.ts') return new Response(null,{status:302,headers:{Location:'http://plain.example/first.ts'}});
      if (hop === 'audio key' && url.endsWith('/audio.m3u8')) return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://plain.example/key"\n#EXTINF:6,\nfirst.ts');
    });
    const result = await service.resolve({...play,d:1,r:prefix('primary')},{absolute:true});
    assert.match(result,/https:\/\/addon.example\/hls\//);
    assert.doesNotMatch(result,/\nhttp:/);
  });
}

test('late verification shares concurrent clicks and preserves the original issue time', async () => {
  const {service,calls} = world(data(src('primary')));
  await service.resolve(play);
  service.peek(play).sourcesAt -= 100000;
  const issuedAt = service.peek(play).sourcesAt;
  const before = calls.length;
  await Promise.all(Array.from({length:8},()=>service.resolve(play)));
  assert.equal(service.peek(play).sourcesAt,issuedAt);
  assert.equal(calls.length-before,2);
  await service.resolve(play);
  assert.equal(calls.length-before,2);
});

test('ambiguous legacy host ownership remains ambiguous after a health restore', () => {
  const h = new Health();
  h.noteHost(prefix('shared'),'one');
  h.noteHost(prefix('shared'),'two');
  const restored = new Health();
  restored.restore(h.toJSON());
  restored.noteHost(prefix('shared'),'two');
  for (let i=0;i<3;i++) restored.recordFailure({url:prefix('shared')+'/seg.ts',error:'denied'});
  assert.equal(restored.isBenched('provider','two'),false);
  assert.equal(restored.isBenched('host','shared.example'),true);
});

test('Direct proxies a working source when an alternate rendition cannot be verified', async () => {
  const {service} = world(data(src('primary')),url => {
    if (url.endsWith('/master.m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nvideo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=200\nalternate.m3u8');
    if (url.endsWith('/alternate.m3u8')) return new Response(null,{status:404});
  });
  const result = await service.resolve({...play,d:1,r:prefix('primary')},{absolute:true});
  assert.match(result,/https:\/\/addon.example\/hls\//);
});

test('Retry-After on a separate segment host also defers its parent source', async () => {
  const {service,calls} = world(data(src('primary')),url => {
    if (url.endsWith('/master.m3u8')) return new Response('#EXTM3U\n#EXTINF:6,\nhttps://limited.example/first.ts');
    return new Response(null,{status:429,headers:{'Retry-After':'600'}});
  });
  await assert.rejects(service.resolve(play),{status:404});
  const before = calls.length;
  await assert.rejects(service.resolve(play),{status:404});
  assert.equal(calls.length,before);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const HlsProxy = require('../lib/services/hls_proxy');

const makeProxy = () => new HlsProxy({ secret: 'test', baseUrl: () => 'https://addon.example',
  ttlSeconds: 600, logger: { warn() {}, debug() {} } });

const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nDialogue\n';
const target = id => ({ url: `https://cdn.example/${id}.vtt`, headers: {} });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('cold subtitle bursts wait FIFO, share queued downloads and keep six active', async () => {
  const proxy = makeProxy();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let active = 0;
  let peak = 0;
  const started = [];
  proxy.fetchUpstream = async url => {
    started.push(url);
    peak = Math.max(peak, ++active);
    await gate;
    active--;
    return { res: new Response(vtt) };
  };
  const reads = Array.from({ length: 12 }, (_, id) => proxy._subtitleText(target(id)));
  reads.push(proxy._subtitleText(target(6)));
  const results = Promise.allSettled(reads);
  try {
    await nextTurn();
    assert.equal(started.length, 6);
  } finally { release(); }
  const settled = await results;
  assert.ok(settled.every(result => result.status === 'fulfilled'));
  assert.equal(peak, 6);
  assert.deepEqual(started, Array.from({ length: 12 }, (_, id) => target(id).url));
  assert.equal(proxy.subtitleDownloads.size, 0);
});

test('subtitle wait queue rejects excess entries without growing beyond 36 files', async () => {
  const proxy = makeProxy();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  proxy.fetchUpstream = async () => { await gate; return { res: new Response(vtt) }; };
  const reads = Array.from({ length: 36 }, (_, id) => proxy._subtitleText(target(id)));
  const results = Promise.allSettled(reads);
  try {
    assert.equal(proxy.subtitleDownloads.size, 36);
    await assert.rejects(proxy._subtitleText(target('overflow')), error => error.status === 503 && error.retryAfter === '1');
    assert.equal(proxy.subtitleDownloads.size, 36);
  } finally { release(); }
  assert.ok((await results).every(result => result.status === 'fulfilled'));
});

test('subtitle queue waits three seconds then removes timed-out work and recovers', async () => {
  const proxy = makeProxy();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  proxy.fetchUpstream = async () => { await gate; return { res: new Response(vtt) }; };
  const busy = Promise.all(Array.from({ length: 6 }, (_, id) => proxy._subtitleText(target(id))));
  const started = Date.now();
  try {
    await assert.rejects(proxy._subtitleText(target('waiting')), error => error.status === 503 && error.retryAfter === '1');
    assert.ok(Date.now() - started >= 2900);
    assert.equal(proxy.subtitleDownloads.size, 6);
  } finally { release(); await busy; }
  assert.match((await proxy._subtitleText(target('waiting'))).vtt, /Dialogue/);
});

test('subtitle memo slides on hits, expires after inactivity and remains byte bounded', async t => {
  const proxy = makeProxy();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let downloads = 0;
  proxy.fetchUpstream = async () => { downloads++; return { res: new Response(vtt) }; };
  await proxy._subtitleText(target('active'));
  for (let i = 0; i < 3; i++) {
    now += 14 * 60 * 1000;
    await proxy._subtitleText(target('active'));
    assert.equal(downloads, 1);
    assert.ok(proxy.subtitleMemo.bytes <= 16 * 1024 * 1024);
  }
  now += 16 * 60 * 1000;
  await proxy._subtitleText(target('active'));
  assert.equal(downloads, 2);
});

test('a failed download releases its slot for queued files and can be retried', async () => {
  const proxy = makeProxy();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let fail = true;
  proxy.fetchUpstream = async url => {
    await gate;
    return { res: new Response(vtt, { status: fail && url === target(0).url ? 403 : 200 }) };
  };
  const results = Promise.allSettled(Array.from({ length: 7 }, (_, id) => proxy._subtitleText(target(id))));
  release();
  const settled = await results;
  assert.equal(settled[0].status, 'rejected');
  assert.ok(settled.slice(1).every(result => result.status === 'fulfilled'));
  assert.equal(proxy.subtitleActiveDownloads, 0);
  fail = false;
  assert.match((await proxy._subtitleText(target(0))).vtt, /Dialogue/);
});

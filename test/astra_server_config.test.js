const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
process.env.LOG_LEVEL = 'silent';
process.env.HLS_PROXY_SECRET = 'fixture';
const { createApp, redactPath } = require('../server');
const logger = require('../lib/logger');
const root = path.resolve(__dirname, '..');

test('finding 20: standalone Compose explicitly forwards the supported password', () => {
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- ADDON_PASSWORD=\$\{ADDON_PASSWORD(?::-)?\}/);
});

test('finding 20: rendered Compose contains the configured password', t => {
  const local = path.join(root, '.scratch', 'docker-compose');
  const binary = process.env.COMPOSE_BIN || (fs.existsSync(local) ? local : 'docker');
  const args = binary === 'docker' ? ['compose'] : [];
  const password = 'dummy-configured:<>&';
  const result = spawnSync(binary, [...args, '--env-file', '/dev/null', 'config', '--format', 'json'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ADDON_PASSWORD: password, HLS_PROXY_SECRET: 'dummy-compose-secret' }
  });
  if (result.error?.code === 'ENOENT') return t.skip('Docker Compose is unavailable; run with COMPOSE_BIN');
  assert.equal(result.status, 0, result.stderr);
  const rendered = JSON.parse(result.stdout);
  assert.equal(rendered.services['miruro-addon'].environment.ADDON_PASSWORD, password);
});

test('finding 26: route redaction covers all case-insensitive playback spellings', () => {
  for (const route of ['play', 'PLAY', 'Play', 'pLaY', 'hls', 'HLS', 'Hls', 'hLs']) {
    assert.equal(redactPath(`/${route}/secret-signed-token/index.m3u8`), `/${route}/<token>/index.m3u8`);
  }
});

test('finding 26: actual request logs cannot leak mixed-case playback tokens', async t => {
  const lines = [];
  for (const level of ['info', 'debug', 'warn', 'error']) t.mock.method(logger, level, line => lines.push(line));
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    for (const route of ['PLAY', 'pLaY', 'HLS', 'hLs']) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/${route}/secret-signed-token/index.m3u8`);
      assert.equal(response.status, 403);
      await response.text();
    }
    const requests = lines.filter(line => line.startsWith('GET '));
    assert.equal(requests.length, 4);
    assert.ok(requests.every(line => line.includes('/<token>/') && !line.includes('secret-signed-token')));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

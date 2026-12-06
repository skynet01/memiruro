const test = require('node:test');
const assert = require('node:assert');
const BoundedMemo = require('../lib/services/bounded_memo');

test('prune drops only expired entries and frees their bytes', () => {
  const memo = new BoundedMemo({ ttlMs: 1000, maxEntries: 10, sizeOf: v => v.length });
  memo.set('old', 'aaaa', 10);
  memo.set('new', 'bb');
  assert.strictEqual(memo.prune(Date.now() + 100), 1);
  assert.strictEqual(memo.entries.has('old'), false);
  assert.strictEqual(memo.get('new'), 'bb');
  assert.strictEqual(memo.bytes, 2);
  assert.strictEqual(memo.prune(), 0);
});

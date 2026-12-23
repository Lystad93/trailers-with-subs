import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import './tmp-cache.js';
import { DiskMemo } from '../src/memo.js';

test('a disk memo outlives a restart, without what has expired', async () => {
  const before = new DiskMemo('test');
  before.load(); // no file yet
  before.set('kept', { a: [1] }, 60000);
  before.set('expired', 1, 1);
  await new Promise((r) => setTimeout(r, 5));
  before.save();
  const after = new DiskMemo('test');
  after.load();
  assert.deepEqual(after.get('kept'), { a: [1] });
  assert.equal(after.store.size, 1);
});

test('a damaged file is ignored', () => {
  fs.writeFileSync(path.join(process.env.CACHE_DIR, 'broken.json'), '{"half');
  const memo = new DiskMemo('broken');
  memo.load();
  assert.equal(memo.store.size, 0);
});

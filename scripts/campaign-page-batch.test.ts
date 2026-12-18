import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignPageBatch } from './campaign-page-batch.js';

test('bulk previews stay read-only and unbounded writes are rejected', () => {
  assert.deepEqual(campaignPageBatch(new Set(), true), { predicate: '', parameters: [], lock: '' });
  assert.throws(() => campaignPageBatch(new Set(), false));
  assert.throws(() => campaignPageBatch(new Set('abcdef'), false));
});

test('limits scope in SQL before locking and binds slugs as data', () => {
  const slugs = new Set(['arsenal', 'porto']);
  const batch = campaignPageBatch(slugs, false);
  assert.equal(batch.predicate, 'AND slug = ANY($1::text[])');
  assert.deepEqual(batch.parameters, [['arsenal', 'porto']]);
  assert.equal(batch.lock, 'FOR UPDATE');
  assert.equal(campaignPageBatch(slugs, true).lock, '');
});

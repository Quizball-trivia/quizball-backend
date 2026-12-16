import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROD_REF, STAGING_REF } from './staging-target.js';
import { italianProductionUrl } from './italian-release-target.js';

test('restricts Italian production jobs to the expected project and rejects conflicting write flags', () => {
  const url = `postgres://postgres.${PROD_REF}@aws-0-example.pooler.supabase.com:5432/postgres`;
  const flags = { write: true, dryRun: false, readOnly: false, overwrite: false };
  assert.equal(italianProductionUrl(url, flags).port, '6543');
  for (const key of ['dryRun', 'readOnly', 'overwrite']) assert.throws(() => italianProductionUrl(url, { ...flags, [key]: true }));
  for (const bad of [url.replace(PROD_REF, STAGING_REF), url.replace('supabase.com', 'example.org'), url + '?host=localhost', url + '2']) {
    assert.throws(() => italianProductionUrl(bad, flags));
  }
});

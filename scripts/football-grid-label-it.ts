#!/usr/bin/env npx tsx
/** Build the Italian Football Grid labels from the English criteria across all releases.
 * Run build or check before applying the migration, then apply --dry-run and apply --write on staging.
 * Unknown templates fail the whole build. Never edit a label or overwrite a changed English source.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { POOLER_SAFE, requireStagingTarget } from './staging-target.js';

import { criterionLabelIt } from './italian-criterion-labels.js';

const [mode] = process.argv.slice(2);
const write = process.argv.includes('--write');
if (!['build', 'check', 'apply'].includes(mode) || (write && mode !== 'apply')) throw new Error('Expected build, check or apply [--write]');
const env = process.argv.find((arg) => arg.startsWith('--env-file='))?.slice(11) ?? '.env';
const dbUrl = readFileSync(env, 'utf8').match(/^DATABASE_URL\s*=\s*"?([^"\n]+)"?/m)?.[1] ?? '';
requireStagingTarget(dbUrl);
const sql = postgres(dbUrl, { ...POOLER_SAFE, ssl: 'require', max: 1, connect_timeout: 20 });
try {
  const rows = await sql.begin('read only', (tx) => (tx as unknown as postgres.Sql)<{ id: string; family: string; en: string; current: string | null }[]>`
    SELECT id, family, label_en AS en, to_jsonb(c)->>'label_it' AS current FROM football_grid_criteria c ORDER BY id`);
  if (!rows.length) throw new Error('No criteria found');
  const fixture = rows.map(({ id, family, en, current }) => {
    const it = criterionLabelIt(family, en);
    if (!it.trim() || it.trim() !== it || it.length > 160) throw new Error(`Invalid label for ${id}`);
    return { id, family, en, current, it };
  });
  const pending = fixture.filter((r) => r.current === null);
  const differs = fixture.filter((r) => r.current !== null && r.current !== r.it);
  console.log({ criteria: rows.length, distinct: new Set(fixture.map((r) => r.en)).size, missing: pending.length, changed: differs.length });
  mkdirSync('scripts/.snapshots', { recursive: true });
  if (mode === 'build') writeFileSync('scripts/.snapshots/football-grid-label-it.json', JSON.stringify(fixture, null, 2));
  if (write && pending.length) {
    const snapshot = `scripts/.snapshots/grid-label-it-${Date.now()}.json`;
    writeFileSync(snapshot, JSON.stringify(pending), { flag: 'wx' });
    await sql.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`SET LOCAL lock_timeout = '2s'`;
      await tx`SET LOCAL statement_timeout = '30s'`;
      const result = await tx`UPDATE football_grid_criteria AS c SET label_it = u.it
        FROM jsonb_to_recordset(${tx.json(pending)}::jsonb) AS u(id uuid, family text, en text, it text)
        WHERE c.id = u.id AND c.family::text = u.family AND c.label_en = u.en AND c.label_it IS NULL`;
      if (result.count !== pending.length) throw new Error('Concurrent change, rolling back');
    });
    console.log(`Filled ${pending.length} labels, preimage in ${snapshot}`);
  }
} finally { await sql.end(); }

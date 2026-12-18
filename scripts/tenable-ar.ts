#!/usr/bin/env npx tsx
/** Offline check. On staging only, load and verify before activating the immutable release pins. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import postgres from 'postgres';
import { z } from 'zod';
import { arabicWriteBudget } from './arabic-write-budget.js';
import { requireStagingTarget } from './staging-target.js';

const [action, path, confirm, ...extra] = process.argv.slice(2).filter(a => !a.startsWith('--max-transactions='));
const mayWrite = arabicWriteBudget();
assert(['check', 'verify', 'load', 'activate'].includes(action) && path && !extra.length);
const name = z.string().trim().min(1).max(80).regex(/[ء-غف-ي]/).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const versionId = z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/);
const id = z.string().min(1).max(64);
const row = z.object({
  kind: z.enum(['club', 'manager', 'nation']), eid: id, name_ar: name, known_ar: name,
  qualifier_ar: name.max(60).nullable(), aliases_ar: z.array(name).max(24),
});
const { version, players_version, names, releases } = z.object({
  version: versionId, players_version: versionId, names: z.array(row).min(1),
  releases: z.array(z.object({kind: z.enum(['club', 'manager', 'nation', 'player']), release_id: id})).min(1),
}).parse(JSON.parse(readFileSync(path, 'utf8')));
const key = (r: typeof names[number]) => r.kind + ':' + r.eid;
const digest = (items: typeof names) => createHash('sha256').update(JSON.stringify({
  version, players_version, releases, names: items.sort((a,b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0),
})).digest('hex');
assert.equal(new Set(names.map(key)).size, names.length, 'Duplicate entity');
assert.equal(new Set(releases.map(r => r.kind + ':' + r.release_id)).size, releases.length, 'Duplicate pin');
const fingerprint = digest(names);
console.log({ version, count: names.length, releases: releases.length, fingerprint });
if (action === 'check') process.exit(0);
if (action !== 'verify') assert.equal(confirm, '--confirm=' + fingerprint);
const url = process.env.DATABASE_URL ?? '';
requireStagingTarget(url);
const sql = postgres(url, { prepare: false, ssl: 'require', max: 1 });
async function run() {
  if (action === 'load' && !(await sql`SELECT 1 FROM tenable_ar_name_sets WHERE version = ${version}`).length) {
    if (!mayWrite()) return;
    await sql`INSERT INTO tenable_ar_name_sets (version, fingerprint, entities) VALUES (${version}, ${fingerprint}, ${names.length}) ON CONFLICT DO NOTHING`;
  }
  const [meta] = await sql`SELECT * FROM tenable_ar_name_sets WHERE version = ${version}`;
  assert(meta && meta.fingerprint === fingerprint && meta.entities === names.length, 'Wrong version or package');
  async function read() {
    const rows: typeof names = [];
    let kind = '', eid = '';
    for (;;) {
      const batch = await sql`SELECT kind, eid, name_ar, known_ar, qualifier_ar, aliases_ar FROM tenable_ar_names
        WHERE version = ${version} AND (kind,eid) > (${kind},${eid}) ORDER BY kind,eid LIMIT 1000`;
      rows.push(...row.array().parse(batch));
      if (batch.length < 1000) return rows;
      ({kind,eid} = rows[rows.length-1]);
    }
  }
  if (action === 'load' && !meta.sealed) {
    const existing = new Map((await read()).map(r => [key(r), r]));
    for (const p of names) if (existing.has(key(p))) assert.deepEqual(existing.get(key(p)), p);
    const pending = names.filter(p => !existing.has(key(p)));
    for (let i = 0; i < pending.length; i += 100) {
      if (!mayWrite()) return;
      const chunk = pending.slice(i, i + 100);
      await sql.begin(async tx => {
        await tx`SET LOCAL lock_timeout='2s'`;
        await tx`SET LOCAL statement_timeout='10s'`;
        await tx`INSERT INTO tenable_ar_names (version, kind, eid, name_ar, known_ar, qualifier_ar, aliases_ar)
          SELECT ${version}, kind, eid, name_ar, known_ar, qualifier_ar, aliases_ar FROM jsonb_to_recordset(${tx.json(chunk)}::jsonb)
          AS x(kind text,eid text,name_ar text,known_ar text,qualifier_ar text,aliases_ar text[])`;
      });
      console.log('Staged', i + chunk.length, 'of', pending.length);
      await pause(400);
    }
  }
  assert.equal(digest(await read()), fingerprint, 'Readback mismatch');
  for (const {kind,release_id} of releases) {
    const [coverage] = kind === 'player'
      ? await sql`SELECT count(*)::int AS total, count(n.pid)::int AS matched FROM wordgame_players p
          LEFT JOIN wordgame_ar_names n ON p.pid=n.pid AND n.version=${players_version} WHERE p.release_id=${release_id}`
      : await sql`SELECT count(*)::int AS total, count(n.eid)::int AS matched FROM tenable_entities e
          LEFT JOIN tenable_ar_names n ON n.kind=e.kind AND n.eid=e.eid AND n.version=${version}
          WHERE e.release_id=${release_id} AND e.kind=${kind}`;
    assert(coverage.total > 0 && coverage.total === coverage.matched, 'Incomplete ' + kind + ' ' + release_id);
    const [old] = await sql`SELECT * FROM tenable_ar_releases WHERE release_id=${release_id} AND kind=${kind}`;
    if (old) assert(kind === 'player' ? old.players_version === players_version : old.names_version === version, 'Conflicting release pin');
  }
  if (action === 'activate') {
    if (!mayWrite()) return;
    const [people] = await sql`SELECT sealed FROM wordgame_ar_versions WHERE version=${players_version}`;
    if (releases.some(p => p.kind === 'player')) assert(people?.sealed);
    await sql.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`;
      await tx`SET LOCAL statement_timeout='10s'`;
      await tx`SELECT version FROM tenable_ar_name_sets WHERE version = ${version} FOR UPDATE`;
      const [n] = await tx`SELECT count(*)::int AS n FROM tenable_ar_names WHERE version = ${version}`;
      assert.equal(n.n, names.length);
      await tx`UPDATE tenable_ar_name_sets SET sealed = true WHERE version = ${version} AND NOT sealed`;
      await tx`INSERT INTO tenable_ar_releases (kind, release_id, players_version, names_version)
        SELECT kind, release_id, CASE WHEN kind='player' THEN ${players_version}::text END, CASE WHEN kind<>'player' THEN ${version}::text END
        FROM jsonb_to_recordset(${tx.json(releases)}::jsonb) AS x(kind text, release_id text)
        ON CONFLICT DO NOTHING`;
      const [pins] = await tx`SELECT count(*)::int AS n FROM tenable_ar_releases p
        JOIN jsonb_to_recordset(${tx.json(releases)}::jsonb) AS x(kind text, release_id text) USING(kind, release_id)
        WHERE p.players_version=${players_version} OR p.names_version=${version}`;
      assert.equal(pins.n, releases.length);
    });
  }
  console.log('Verified', version, 'sealed', action === 'activate' || meta.sealed);
}
try { await run(); } finally { await sql.end(); }

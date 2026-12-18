#!/usr/bin/env npx tsx
/** Offline: check <file>. Staging only: verify, load or activate <file> --confirm=<SHA256>. */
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
const name = z.string().trim().min(1).max(80).regex(/[ء-غف-ي]/).regex(/^[ء-غف-يً-ٰٟٱ0-9 '.-]+$/u);
const row = z.object({
  pid: z.string().min(1).max(64), name_ar: name, game_name_ar: name,
  aliases_ar: z.array(name).max(4), fame: z.number().int().min(0).max(100),
});
const { version, players } = z.object({
  version: z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/),
  players: z.array(row).min(1),
}).parse(JSON.parse(readFileSync(path, 'utf8')));
const sorted = (items: typeof players) => items.sort((a, b) => a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0);
const digest = (items: typeof players) => createHash('sha256').update(JSON.stringify(sorted(items))).digest('hex');
assert.equal(new Set(players.map(p => p.pid)).size, players.length, 'Duplicate player');
const fingerprint = digest(players);
console.log({ version, count: players.length, fingerprint });
if (action === 'check') process.exit(0);
if (action !== 'verify') assert.equal(confirm, '--confirm=' + fingerprint);
const url = process.env.DATABASE_URL ?? '';
requireStagingTarget(url);
const sql = postgres(url, { prepare: false, ssl: 'require', max: 1 });
async function run() {
  if (action === 'load' && !(await sql`SELECT 1 FROM wordgame_ar_versions WHERE version = ${version}`).length) {
    if (!mayWrite()) return;
    await sql`INSERT INTO wordgame_ar_versions (version, fingerprint, players) VALUES (${version}, ${fingerprint}, ${players.length}) ON CONFLICT DO NOTHING`;
  }
  const [meta] = await sql`SELECT * FROM wordgame_ar_versions WHERE version = ${version}`;
  assert(meta && meta.fingerprint === fingerprint && meta.players === players.length, 'Wrong version or package');
  async function read() {
    const rows: typeof players = [];
    let after = '';
    for (;;) {
      const batch = await sql`SELECT pid, name_ar, game_name_ar, aliases_ar, fame FROM wordgame_ar_names
        WHERE version = ${version} AND pid > ${after} ORDER BY pid LIMIT 1000`;
      rows.push(...row.array().parse(batch));
      if (batch.length < 1000) return rows;
      after = rows[rows.length - 1].pid;
    }
  }
  if (action === 'load' && !meta.sealed) {
    const existing = new Map((await read()).map(r => [r.pid, r]));
    for (const p of players) if (existing.has(p.pid)) assert.deepEqual(existing.get(p.pid), p);
    const pending = players.filter(p => !existing.has(p.pid));
    for (let i = 0; i < pending.length; i += 100) {
      if (!mayWrite()) return;
      const chunk = pending.slice(i, i + 100);
      await sql.begin(async tx => {
        await tx`SET LOCAL lock_timeout='2s'`;
        await tx`SET LOCAL statement_timeout='10s'`;
        await tx`INSERT INTO wordgame_ar_names (version, pid, name_ar, game_name_ar, aliases_ar, fame)
          SELECT ${version}, pid, name_ar, game_name_ar, aliases_ar, fame FROM jsonb_to_recordset(${tx.json(chunk)}::jsonb)
          AS x(pid text,name_ar text,game_name_ar text,aliases_ar text[],fame integer)`;
      });
      console.log('Staged', i + chunk.length, 'of', pending.length);
      await pause(400);
    }
  }
  assert.equal(digest(await read()), fingerprint, 'Readback mismatch');
  if (action === 'activate') {
    if (!mayWrite()) return;
    await sql.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`;
      await tx`SET LOCAL statement_timeout='10s'`;
      await tx`SELECT version FROM wordgame_ar_versions WHERE version = ${version} FOR UPDATE`;
      const [n] = await tx`SELECT count(*)::int AS n FROM wordgame_ar_names WHERE version = ${version}`;
      assert.equal(n.n, players.length);
      await tx`UPDATE wordgame_ar_versions SET active = false WHERE active AND version <> ${version}`;
      const activated = await tx`UPDATE wordgame_ar_versions SET sealed = true, active = true WHERE version = ${version} AND fingerprint = ${fingerprint} RETURNING version`;
      assert.equal(activated.length, 1);
    });
  }
  console.log('Verified', version, 'active', action === 'activate' || meta.active);
}
try { await run(); } finally { await sql.end(); }

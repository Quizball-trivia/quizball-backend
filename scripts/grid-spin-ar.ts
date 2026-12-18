#!/usr/bin/env npx tsx
/** Offline check. Staging-only, guarded and restartable Grid/Spin name import. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import postgres from 'postgres';
import { z } from 'zod';
import { arabicWriteBudget } from './arabic-write-budget.js';
import { requireStagingTarget } from './staging-target.js';
import { normalizeFootballGridAnswer } from '../src/modules/football-grid/football-grid.answer-resolver.js';

const [action,path,confirm,...extra] = process.argv.slice(2).filter(a => !a.startsWith('--max-transactions='));
const mayWrite = arabicWriteBudget();
assert(['check','verify','load'].includes(action) && path && !extra.length);
const player = z.object({
  id:z.string().uuid(), name_en:z.string().min(1),
  name_ar:z.string().trim().min(1).max(160).regex(/[ء-غف-ي]/).regex(/^[^\p{Cc}\p{Cf}]+$/u),
});
const {grid, spin} = z.object({
  grid:z.array(player.extend({release_id:z.string().uuid()})).min(1),
  spin:z.array(player).min(1),
}).parse(JSON.parse(readFileSync(path,'utf8')));
const names = new Map<string,string>();
assert.equal(new Set(grid.map(p => p.release_id + p.id)).size,grid.length);
assert.equal(new Set(spin.map(p => p.id)).size,spin.length);
for (const p of grid) {
  if (names.has(p.id)) assert.equal(names.get(p.id),p.name_ar,'Inconsistent name across releases');
  names.set(p.id,p.name_ar);
}
const fingerprint = createHash('sha256').update(JSON.stringify({grid,spin})).digest('hex');
console.log({grid:grid.length, spin:spin.length, fingerprint});
if (action === 'check') process.exit(0);
if (action === 'load') assert.equal(confirm,'--confirm='+fingerprint);
const url = process.env.DATABASE_URL ?? '';
requireStagingTarget(url);
const sql = postgres(url,{prepare:false, ssl:'require', max:1});
async function run() {
  for (const group of ['grid','spin']) {
    const entries = group === 'grid' ? grid : spin;
    for (let i = 0; i < entries.length; i += 50) {
      const batch = entries.slice(i,i+50).map(p=>({...p, normalized:normalizeFootballGridAnswer(p.name_ar)}));
      await sql.begin(async tx=>{
        await tx`SET LOCAL lock_timeout='2s'`;
        await tx`SET LOCAL statement_timeout='10s'`;
        const data = tx`jsonb_to_recordset(${tx.json(batch)}::jsonb) AS x(id uuid, release_id uuid, name_en text, name_ar text, normalized text)`;
        const already = async () => {
          const [n] = group === 'grid'
            ? await tx`SELECT count(*)::int AS n FROM ${data}
                JOIN football_grid_ar_names d ON d.football_player_id=x.id AND d.name_ar=x.name_ar
                JOIN football_grid_player_aliases a ON a.release_id=x.release_id AND a.football_player_id=x.id
                AND a.locale='ar' AND a.alias_type='transliteration' AND a.acceptance_policy='exact'
                AND a.alias=x.name_ar AND a.normalized_alias=x.normalized`
            : await tx`SELECT count(*)::int AS n FROM ${data}
                JOIN squad_spin_players p ON p.id=x.id AND p.name_ar=x.name_ar`;
          return n.n === batch.length;
        };
        const write = action === 'load' && !(await already());
        if (write && !mayWrite()) return;
        if (group === 'grid') {
          if (write) {
            await tx`INSERT INTO football_grid_ar_names(football_player_id,name_ar)
              SELECT DISTINCT x.id,x.name_ar FROM ${data} ON CONFLICT DO NOTHING`;
            await tx`INSERT INTO football_grid_player_aliases
              (release_id,football_player_id,alias,normalized_alias,locale,alias_type,acceptance_policy,reviewed_by,reviewed_at)
              SELECT x.release_id,x.id,x.name_ar,x.normalized,'ar','transliteration','exact','arabic-locale',now()
              FROM ${data} WHERE EXISTS (SELECT 1 FROM football_grid_player_aliases a
                WHERE a.release_id=x.release_id AND a.football_player_id=x.id AND a.acceptance_policy='exact' AND a.locale<>'ar')
              ON CONFLICT DO NOTHING`;
          }
          const [n] = await tx`SELECT count(*)::int AS n FROM ${data}
            JOIN football_players p ON p.id=x.id AND p.name=x.name_en
            JOIN football_grid_content_releases r ON r.id=x.release_id AND r.status='published'
            JOIN football_grid_ar_names d ON d.football_player_id=x.id AND d.name_ar=x.name_ar
            JOIN football_grid_player_aliases a ON a.release_id=x.release_id AND a.football_player_id=x.id
            AND a.locale='ar' AND a.alias_type='transliteration' AND a.acceptance_policy='exact'
            AND a.alias=x.name_ar AND a.normalized_alias=x.normalized`;
          assert.equal(n.n,batch.length,'Grid content drift');
        } else {
          if (write) await tx`UPDATE squad_spin_players p SET name_ar=x.name_ar FROM ${data}
            WHERE p.id=x.id AND p.name_en=x.name_en AND p.name_ar IS NULL`;
          const [n] = await tx`SELECT count(*)::int AS n FROM ${data}
            JOIN squad_spin_players p ON p.id=x.id AND p.name_en=x.name_en AND p.name_ar=x.name_ar`;
          assert.equal(n.n,batch.length,'Spin content drift');
        }
      });
      if (process.exitCode === 2) return;
      if (action === 'load') await pause(400);
    }
    console.log('Verified',group,entries.length);
  }
}
try { await run(); } finally { await sql.end(); }

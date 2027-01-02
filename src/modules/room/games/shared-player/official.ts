import type { Sql } from 'postgres';
import { z } from 'zod';
import type { SharedPlayerItem } from './shared-player.engine.js';

// A missing league appearance cannot disprove a cup appearance. Use only the independently
// checked exclusions from the career audit. Women's sides are reported separately, never excluded by sex.
const evidence = z.object({
  out: z.array(z.object({ club: z.string(), ids: z.array(z.string()).min(1), reason: z.enum(['youth-or-reserve', 'friendly', 'zero-official']) })).min(1),
  women: z.array(z.string()),
});
type Pair = Pick<SharedPlayerItem, 'a' | 'b' | 'accepted'>;
export function officialRule(input: z.infer<typeof evidence>) {
  const women = new Set(input.women);
  const excluded = new Set(input.out.flatMap(x => x.ids.map(id => x.club + '|' + id)));
  const refuses = (club: string, id: string) => excluded.has(club + '|' + id);
  const wrong = (p: Pair) => p.accepted.some(id => refuses(p.a.key, id) || refuses(p.b.key, id));
  return { refuses, wrong, women };
}

export async function officialPairs(tx: Sql) {
  // Standalone word-game installations can predate HQ.
  const [hq] = await tx`SELECT to_regclass('harness.policies') IS NOT NULL AS present`;
  if (!hq?.present) return null;
  const [on] = await tx`SELECT FROM harness.policies WHERE key='days.shared-player.official' AND value='true'::jsonb`;
  if (!on) return null;
  const [row] = await tx`SELECT value FROM harness.policies WHERE key='shared-player.appearances'`;
  return officialRule(evidence.parse(row?.value));
}

export async function checkPairs(tx: Sql, pairs: readonly Pair[]) {
  const rule = await officialPairs(tx);
  if (!rule) return;
  const women = pairs.flatMap(p => p.accepted.filter(id => rule.women.has(id)));
  if (women.length) {
    const names = await tx`SELECT DISTINCT ON (pid) name FROM wordgame_players WHERE pid=ANY(${tx.array(women)}::text[]) ORDER BY pid,release_id DESC`;
    console.info('Played for Both, women’s sides (report only)', women.length, names.map(n => n.name));
  }
  if (pairs.some(rule.wrong)) throw new Error('Played for Both needs an official first-team appearance at each club');
}

/**
 * Where real players are when they queue for ranked: RP before each human ranked match over the last N days (prod,
 * bots and seed accounts excluded, placement matches counted separately). A batch burn-in steers its bots toward this
 * ladder so every rank band a human queues in has local opponents. Read-only.
 *
 *   ROSTER_MEASURE_DATABASE_URL=<prod> npx tsx scripts/bot-burnin/measure-ladder.ts --days 14 --out scripts/bot-burnin/ladder.json
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openReadOnlyDb } from '../persistent-bot-roster/readonly-db.js';

export interface HumanLadder {
  measuredAt: string;
  windowDays: number;
  seats: number;
  placementShare: number;
  /** quantiles[q] = RP at the q-th percentile of placed human seats, q = 0..100. */
  quantiles: number[];
}

function argVal(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

async function main() {
  const days = Number(argVal('--days', '14'));
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days must be 1..90');
  const out = path.resolve(argVal('--out', path.join(path.dirname(fileURLToPath(import.meta.url)), 'ladder.json')));
  const db = openReadOnlyDb({ statementTimeoutMs: 30_000 });
  const [row] = await db.query<{ seats: number; placement: number; q: number[] }[]>(`
    WITH c AS (
      SELECT c.old_rp, c.is_placement
      -- Early-forfeit penalties are ledger rows on abandoned (no-contest) matches, often for unplaced players: not a
      -- placed seat. Completed forfeits stay in.
      FROM ranked_rp_changes c JOIN users u ON u.id = c.user_id JOIN matches m ON m.id = c.match_id AND m.status = 'completed'
      WHERE c.created_at > now() - interval '${days} days' AND NOT u.is_ai AND NOT coalesce(u.is_seed, false)
    )
    SELECT count(*)::int AS seats,
           count(*) FILTER (WHERE is_placement)::int AS placement,
           (SELECT array_agg(round(v)::int ORDER BY ord) FROM unnest(
              (SELECT percentile_cont((SELECT array_agg(g / 100.0) FROM generate_series(0, 100) g))
                      WITHIN GROUP (ORDER BY old_rp) FROM c WHERE NOT is_placement)
            ) WITH ORDINALITY AS t(v, ord)) AS q
    FROM c`);
  if (!row || row.seats < 500 || row.q?.length !== 101) throw new Error(`Too little ranked data to measure (${row?.seats ?? 0} seats)`);
  const ladder: HumanLadder = {
    measuredAt: new Date().toISOString(),
    windowDays: days,
    seats: row.seats,
    placementShare: +(row.placement / row.seats).toFixed(4),
    quantiles: row.q,
  };
  writeFileSync(out, `${JSON.stringify(ladder, null, 2)}\n`);
  process.stdout.write(`${row.seats} human ranked seats over ${days} days → ${out}\n`);
}

main().catch((error) => {
  process.stderr.write(`measure-ladder failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

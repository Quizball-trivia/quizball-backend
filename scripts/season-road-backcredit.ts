/**
 * Season Road back-credit (docs/season3/BACKEND-COMPLETION-PLAN.md W1), run once when the Road goes live:
 * 1. every paid Season Pass (whether or not its buyer ever played) gets the Road items added after it was paid, under
 *    its original purchase (needs the Road live: Road, Rewards and Items on);
 * 2. Season XP for reward finishes recorded before the Road was on (each Matchday day's missing finishes after the
 *    ones already credited, in recorded order, as the live finish path credits them), then streak milestones without
 *    XP (members with only those are picked too), level-ups and their rewards.
 * Idempotent: run it again and it writes nothing new. Each purchase and each member in their own transactions.
 *
 * Usage (dry run by default: the writes are made and rolled back, and the totals printed):
 *   npx tsx scripts/season-road-backcredit.ts
 *   npx tsx scripts/season-road-backcredit.ts --execute [--after <userId>] [--limit 5000]
 */
import { rewardsReady } from '../src/modules/rewards/rewards.service.js';
import { sql, type TransactionSql } from '../src/db/index.js';
import { realMoneyService } from '../src/modules/store/real-money.service.js';
import { backcreditCandidates, backcreditUserInTx } from '../src/modules/season-road/season-road.backcredit.js';
import { roadItemsLive } from '../src/modules/season-road/season-road.flags.js';
import { isRoadEnabled, roadReady } from '../src/modules/season-road/season-road.service.js';

const EXECUTE = process.argv.includes('--execute');
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const BATCH = 200;
const LIMIT = Number(arg('--limit') ?? Infinity);
const START = arg('--after') ?? '00000000-0000-0000-0000-000000000000';

class DryRun extends Error {}

async function inTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  let out: T | undefined;
  try {
    await sql.begin(async (tx) => {
      out = await fn(tx);
      if (!EXECUTE) throw new DryRun();
    });
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return out as T;
}

/** Every completed Season Pass purchase, by id: independent of whether its buyer has any finish to credit. */
async function passes(): Promise<{ purchases: number; items: number }> {
  const totals = { purchases: 0, items: 0 };
  if (!roadItemsLive()) {
    console.log('Season Pass catch-up skipped: the Road is not live (SEASON3_ROAD_ENABLED, SEASON3_REWARDS_ENABLED, SEASON3_ITEMS_ENABLED).');
    return totals;
  }
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows = await sql<Array<{ id: string }>>`
      SELECT p.id FROM store_purchases p JOIN store_products sp ON sp.id = p.product_id
      WHERE p.id > ${after} AND p.status = 'completed' AND p.grant_result IS NOT NULL AND sp.type = 'chest' AND sp.metadata @> '{"pass":true}'
      ORDER BY p.id LIMIT ${BATCH}`;
    if (rows.length === 0) break;
    for (const { id } of rows) {
      totals.items += await inTx((tx) => realMoneyService.catchUpSeasonPassInTx(tx, id));
      totals.purchases += 1;
      after = id;
    }
  }
  return totals;
}

async function main(): Promise<void> {
  if (!(await roadReady())) throw new Error('Season Road tables are missing on this database');
  await rewardsReady(); // isRoadEnabled() also needs the rewards tables checked in this process
  if (!isRoadEnabled()) {
    const waiting = await backcreditCandidates(START, Number.isFinite(LIMIT) ? LIMIT : 1_000_000);
    console.log(`The Season Road is off (SEASON3_ROAD_ENABLED and SEASON3_REWARDS_ENABLED must both be on): nothing credited. Members waiting: ${waiting.length}`);
    if (EXECUTE) {
      console.error('Refusing --execute while the Road is off.');
      process.exitCode = 2;
    }
    return;
  }
  const pass = await passes();
  console.log(`Season Pass catch-up: ${JSON.stringify(pass)}`);

  let after = START;
  const totals = { members: 0, finishes: 0, xp: 0, skipped: 0 };
  while (totals.members < LIMIT) {
    const users = await backcreditCandidates(after, Math.min(BATCH, LIMIT - totals.members));
    if (users.length === 0) break;
    for (const id of users) {
      const r = await inTx((tx) => backcreditUserInTx(tx, id));
      totals.members += 1;
      totals.finishes += r.finishes;
      totals.xp += r.xp;
      totals.skipped += r.skipped;
      after = id;
    }
    console.log(`… through ${after}: ${JSON.stringify(totals)}`);
  }
  console.log(`${EXECUTE ? 'Written' : 'Dry run (nothing written)'}: ${JSON.stringify({ pass, xp: totals })}. Resume XP with --after ${after}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => sql.end());

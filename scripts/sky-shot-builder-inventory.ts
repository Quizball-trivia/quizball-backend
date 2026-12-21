/**
 * How many days of Sky Shot the library holds, counted the way HQ counts them; read by the builder on the HQ server.
 * Prints one JSON line: { daysStored, unused, daysAhead }. Read-only.
 *   npx tsx scripts/sky-shot-builder-inventory.ts   (DATABASE_URL from the environment)
 */
import 'dotenv/config';
import postgres from 'postgres';
import { releaseDay } from '../src/modules/daily/daily.calendar.js';
import { builderView } from '../src/modules/sky-shot/sky-shot.builder.js';
import { RANKED_START } from '../src/modules/sky-shot/sky-shot.days.js';

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const local = /@(127\.0\.0\.1|localhost)[:/]/.test(url);
  const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: local ? false : 'require' });
  try {
    const today = releaseDay(new Date());
    const from = today < RANKED_START ? RANKED_START : today;
    // Days in a row from the first one players get, as HQ counts them: a missing day ends the run.
    const days = await sql<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE day >= ${from} ORDER BY day`;
    const have = new Set(days.map((d) => d.day));
    let stored = 0;
    while (have.has(new Date(Date.parse(`${from}T00:00:00Z`) + stored * 86_400_000).toISOString().slice(0, 10))) stored += 1;
    const view = await builderView(sql as never);
    console.log(JSON.stringify({ daysStored: stored, unused: view.unused, daysAhead: stored + view.daysInLibrary }));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

/**
 * The daily cap through the real driver: listEligibleBots must hand selection today's count, and 0 for a counter left
 * from an earlier roster day (07:00 in the bot's own zone). postgres.js parses `date` as a Date, so a JS string
 * comparison read every counter as 0 and no bot ever hit its cap.
 */
import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let sql: postgres.Sql;
let repo: typeof import('../../src/modules/synthetic-bots/synthetic-bots.repo.js').syntheticBotsRepo;
let ready = false;
const ids: string[] = [];

beforeAll(async () => {
  try {
    sql = (await import('../../src/db/index.js')).sql as unknown as postgres.Sql;
    repo = (await import('../../src/modules/synthetic-bots/synthetic-bots.repo.js')).syntheticBotsRepo;
    const [f] = await sql<{ ok: boolean }[]>`SELECT to_regproc('public.synthetic_bot_zone') IS NOT NULL AS ok`;
    ready = Boolean(f?.ok);
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (ready && ids.length > 0) await sql`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
});

async function bot(tz: string, matchesToday: number, dayOffset: number): Promise<string> {
  const id = randomUUID();
  ids.push(id);
  await sql`INSERT INTO users (id, nickname, is_ai, ai_kind, onboarding_complete)
            VALUES (${id}, ${`capday_${id.slice(0, 8)}`}, true, 'persistent', true)`;
  await sql`INSERT INTO ranked_profiles (user_id, rp, tier, placement_status, placement_required, placement_played)
            VALUES (${id}, 900, 'Bench', 'placed', 3, 3)`;
  await sql`
    INSERT INTO synthetic_player_profiles (user_id, base_skill, personality_seed, status, daily_cap, matches_today, matches_day, schedule)
    VALUES (${id}, 0.5, 1, 'active', 6, ${matchesToday},
            (now() AT TIME ZONE ${tz} - interval '7 hours')::date + ${dayOffset}::int,
            ${sql.json({ tz, startHour: 0, endHour: 24 })})`;
  return id;
}

describe('daily cap roster day', () => {
  it('reads today\'s count in the bot zone and an earlier day as 0', async (ctx) => {
    if (!ready) ctx.skip();
    const today = await bot('America/Sao_Paulo', 5, 0);
    const yesterday = await bot('America/Sao_Paulo', 5, -1);
    const kolkata = await bot('Asia/Kolkata', 6, 0);
    const rows = new Map((await repo.listEligibleBots()).map((b) => [b.user_id, b]));
    expect(rows.get(today)?.matches_today).toBe(5);
    expect(rows.get(yesterday)?.matches_today).toBe(0);
    expect(rows.get(kolkata)?.matches_today).toBe(6);
    expect(typeof rows.get(today)?.matches_day).toBe('string');
  });
});

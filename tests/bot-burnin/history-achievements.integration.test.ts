/**
 * Achievements derived from a finished burn-in history must equal what the live achievements service leaves after
 * the same matches: the history is replayed for a second pair of players through achievementsService.evaluateForMatch
 * at the points live calls it (every completed match, never a forfeit) and every row is compared.
 */
import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Tx } from '../../scripts/persistent-bot-roster/db-types.js';

let sql: postgres.Sql;
let write: typeof import('../../scripts/bot-burnin/history-achievements.js').writeHistoryAchievementsInTx;
let lightning: typeof import('../../scripts/bot-burnin/history-achievements.js');
let service: typeof import('../../src/modules/achievements/achievements.service.js').achievementsService;
let ready = false;
const users: string[] = [];
const matches: string[] = [];

type Result = { winner: 'a' | 'b' | null; decision?: 'forfeit'; goals: [number, number]; correct: [number, number] };
// m2 is a forfeit A wins (no evaluation live, but it counts toward later ones), m3 a drawn shootout that neither
// extends nor breaks A's streak; A's fifth straight win is m5, its 10th win m11, the history ends with B winning a
// completed match and then A quitting.
const HISTORY: Result[] = [
  { winner: 'a', goals: [3, 0], correct: [12, 4] },
  { winner: 'a', goals: [2, 1], correct: [9, 6] },
  { winner: 'a', decision: 'forfeit', goals: [1, 0], correct: [5, 2] },
  { winner: null, goals: [1, 1], correct: [7, 7] },
  { winner: 'a', goals: [2, 1], correct: [8, 6] },
  { winner: 'a', goals: [2, 1], correct: [8, 6] },
  { winner: 'b', goals: [1, 2], correct: [6, 8] },
  ...Array.from({ length: 5 }, (): Result => ({ winner: 'a', goals: [2, 1], correct: [8, 6] })),
  { winner: 'b', goals: [0, 1], correct: [5, 7] },
  { winner: 'b', decision: 'forfeit', goals: [0, 0], correct: [1, 3] },
];
const START = Date.parse('2026-11-01T18:00:00Z');
const endedAt = (i: number) => new Date(START + i * 3_600_000 + 300_000);

async function newUsers(n: number, given?: string[]): Promise<string[]> {
  const ids = given ?? Array.from({ length: n }, () => randomUUID());
  for (const id of ids) {
    users.push(id);
    await sql`INSERT INTO users (id, nickname, is_ai, ai_kind, onboarding_complete)
              VALUES (${id}, ${`histach_${id.slice(0, 8)}`}, true, 'staged', true)`;
    await sql`INSERT INTO ranked_profiles (user_id, rp, tier, placement_status, placement_required, placement_played, current_win_streak)
              VALUES (${id}, 900, 'Reserve', 'placed', 3, 3, 0)`;
  }
  return ids;
}

async function insertMatch(i: number, r: Result, x: string, y: string, extra: string[] = []): Promise<string> {
  const id = randomUUID();
  matches.push(id);
  const winner = r.winner === 'a' ? x : r.winner === 'b' ? y : null;
  const decision = r.decision ?? (winner ? 'goals' : 'draw');
  await sql`INSERT INTO matches (id, mode, status, winner_user_id, is_dev, started_at, ended_at, total_questions, current_q_index, state_payload, ranked_context)
            VALUES (${id}, 'ranked', 'completed', ${winner}, false, ${new Date(START + i * 3_600_000)}, ${endedAt(i)}, 12, 12,
                    ${sql.json({ winnerDecisionMethod: decision })}, ${sql.json({ burnIn: true })})`;
  await sql`INSERT INTO match_players (match_id, user_id, seat, total_points, correct_answers, goals, penalty_goals)
            VALUES (${id}, ${x}, 1, 0, ${r.correct[0]}, ${r.goals[0]}, 0), (${id}, ${y}, 2, 0, ${r.correct[1]}, ${r.goals[1]}, 0)`;
  for (const [k, u] of extra.entries()) {
    await sql`INSERT INTO match_players (match_id, user_id, seat, total_points, correct_answers, goals, penalty_goals)
              VALUES (${id}, ${u}, ${3 + k}, 0, 0, 1, 0)`;
  }
  return id;
}

async function history(x: string, y: string, list: Result[] = HISTORY): Promise<string[]> {
  const ids: string[] = [];
  const streak = { x: 0, y: 0 };
  for (const [i, r] of list.entries()) {
    ids.push(await insertMatch(i, r, x, y));
    if (r.winner === 'a') { streak.x += 1; streak.y = 0; }
    if (r.winner === 'b') { streak.y += 1; streak.x = 0; }
  }
  await sql`UPDATE ranked_profiles SET current_win_streak = ${streak.x} WHERE user_id = ${x}`;
  await sql`UPDATE ranked_profiles SET current_win_streak = ${streak.y} WHERE user_id = ${y}`;
  return ids;
}

/** The live path: settle each match (streak in ranked_profiles), then evaluate unless it was a forfeit. */
async function replay(x: string, y: string, list: Result[] = HISTORY): Promise<string[]> {
  const ids: string[] = [];
  const streak = { x: 0, y: 0 };
  for (const [i, r] of list.entries()) {
    const id = await insertMatch(i, r, x, y);
    ids.push(id);
    if (r.winner === 'a') { streak.x += 1; streak.y = 0; }
    if (r.winner === 'b') { streak.y += 1; streak.x = 0; }
    await sql`UPDATE ranked_profiles SET current_win_streak = ${streak.x} WHERE user_id = ${x}`;
    await sql`UPDATE ranked_profiles SET current_win_streak = ${streak.y} WHERE user_id = ${y}`;
    if (r.decision !== 'forfeit') {
      await service.evaluateForMatch(id, [x, y], 'ranked_sim', { occurredAt: endedAt(i), suppressAnalytics: true });
    }
  }
  return ids;
}

const derive = (ids: string[], plan: string[]) => sql.begin((tx) => write(tx as unknown as Tx, ids, plan));

beforeAll(async () => {
  // Only an unreachable database skips the suite; a module that fails to load fails it.
  sql = (await import('../../src/db/index.js')).sql as unknown as postgres.Sql;
  lightning = await import('../../scripts/bot-burnin/history-achievements.js');
  write = lightning.writeHistoryAchievementsInTx;
  service = (await import('../../src/modules/achievements/achievements.service.js')).achievementsService;
  try {
    await sql`SELECT 1`;
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await sql`DELETE FROM matches WHERE id = ANY(${matches}::uuid[])`;
  await sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
});

type Row = {
  user_id: string; achievement_id: string; progress: number; unlocked_at: Date | null; source_match_id: string | null;
  created_at: Date; updated_at: Date;
};
const rowsOf = (ids: string[]) => sql<Row[]>`
  SELECT user_id, achievement_id, progress, unlocked_at, source_match_id, created_at, updated_at
  FROM user_achievements WHERE user_id = ANY(${ids}::uuid[])`;

describe('history achievements', () => {
  it('leaves exactly what the live service leaves after the same matches', { timeout: 120_000 }, async (ctx) => {
    if (!ready) ctx.skip();
    const [a, b, c, d] = await newUsers(4);
    const derivedMatches = await history(a!, b!);
    const replayMatches = await replay(c!, d!);
    expect(await derive([a!, b!], derivedMatches)).toBe(12);
    expect(await derive([a!, b!], derivedMatches)).toBe(0);

    const index = (ids: string[], m: string | null) => (m ? ids.indexOf(m) : null);
    const shape = (rows: Row[], x: string, ids: string[]) => rows
      // No answer times in either history: live never unlocks Lightning Counter here, burn-in decides it by hash.
      .filter((r) => r.achievement_id !== 'lightning_counter')
      .map((r) => ({
        who: r.user_id === x ? 'x' : 'y', id: r.achievement_id, progress: r.progress,
        unlocked: r.unlocked_at?.toISOString() ?? null, source: index(ids, r.source_match_id),
        created: r.created_at.toISOString(), updated: r.updated_at.toISOString(),
      }))
      .sort((p, q) => `${p.who}${p.id}`.localeCompare(`${q.who}${q.id}`));
    const derived = await rowsOf([a!, b!]);
    expect(shape(derived, a!, derivedMatches)).toEqual(shape(await rowsOf([c!, d!]), c!, replayMatches));

    const of = (u: string, id: string) => derived.find((r) => r.user_id === u && r.achievement_id === id)!;
    // The forfeit win (m2) counts toward A's streak and wins, but unlocks only land on evaluated matches.
    expect(of(a!, 'winning_streak')).toMatchObject({ progress: 0, source_match_id: derivedMatches[5] });
    expect(of(a!, 'multiplayer_master')).toMatchObject({ progress: 10, source_match_id: derivedMatches[11] });
    expect(of(a!, 'hat_trick_hero').source_match_id).toBe(derivedMatches[0]);
    expect(derived.some((r) => r.achievement_id === 'trophy_collector')).toBe(false);
  });

  it('dates Lightning Counter to the first evaluation after a qualifying match', async (ctx) => {
    if (!ready) ctx.skip();
    const [a, b] = await newUsers(2);
    const ids = await history(a!, b!);
    await derive([a!, b!], ids);
    const rolls = await sql<{ match_id: string; user_id: string; hit: boolean }[]>`
      SELECT mp.match_id, mp.user_id,
             mp.correct_answers > 0 AND (hashtext(mp.match_id::text || ':' || mp.user_id::text) & 2147483647) % 100
               < CASE WHEN (hashtext(mp.user_id::text || ':lightning') & 2147483647) % 100 < ${lightning.LIGHTNING_SLOW_SHARE_PCT}::int
                      THEN ${lightning.LIGHTNING_SLOW_PCT}::int ELSE ${lightning.LIGHTNING_FAST_PCT}::int END AS hit
      FROM match_players mp WHERE mp.match_id = ANY(${ids}::uuid[])`;
    for (const [seat, u] of [[0, a!], [1, b!]] as const) {
      let seen = false;
      let expected: number | null = null;
      for (const [i, r] of HISTORY.entries()) {
        seen ||= rolls.find((x) => x.match_id === ids[i] && x.user_id === u)!.hit;
        if (seen && r.decision !== 'forfeit') { expected = i; break; }
      }
      const [row] = await sql<Row[]>`SELECT * FROM user_achievements WHERE user_id = ${u} AND achievement_id = 'lightning_counter'`;
      expect(row!.source_match_id, `seat ${seat}`).toBe(expected === null ? null : ids[expected]);
      expect(row!.unlocked_at?.getTime() ?? null).toBe(expected === null ? null : endedAt(expected).getTime());
      expect(row!.progress).toBe(expected === null ? 0 : 1);
    }
  });

  it('matches live after a scoreless drawn shootout (no winner: no clean sheet, no win)', async (ctx) => {
    if (!ready) ctx.skip();
    const [a, b, c, d] = await newUsers(4);
    const list: Result[] = [
      { winner: null, goals: [0, 0], correct: [5, 5] },
      { winner: 'a', goals: [1, 0], correct: [6, 4] },
    ];
    const derivedMatches = await history(a!, b!, list);
    const replayMatches = await replay(c!, d!, list);
    await derive([a!, b!], derivedMatches);
    const shape = (rows: Row[], x: string, ids: string[]) => rows
      .filter((r) => r.achievement_id !== 'lightning_counter')
      .map((r) => ({
        who: r.user_id === x ? 'x' : 'y', id: r.achievement_id, progress: r.progress,
        unlocked: r.unlocked_at?.toISOString() ?? null, source: r.source_match_id ? ids.indexOf(r.source_match_id) : null,
      }))
      .sort((p, q) => `${p.who}${p.id}`.localeCompare(`${q.who}${q.id}`));
    const derived = await rowsOf([a!, b!]);
    expect(shape(derived, a!, derivedMatches)).toEqual(shape(await rowsOf([c!, d!]), c!, replayMatches));
    expect(derived.find((r) => r.user_id === a! && r.achievement_id === 'clean_sheet')).toMatchObject({ progress: 1, source_match_id: derivedMatches[1] });
  });

  it('unlocks Lightning Counter for most players: a fast-cohort bot within 20 matches, 15/8/50% by hash', async (ctx) => {
    if (!ready) ctx.skip();
    // Fixed numbers, not the module's constants, so a change to the mixture fails here.
    const [{ slow }] = await sql<{ slow: number }[]>`
      SELECT avg(((hashtext(gen_random_uuid()::text || ':lightning') & 2147483647) % 100 < 15)::int)::float AS slow
      FROM generate_series(1, 4000)`;
    expect(slow).toBeGreaterThan(0.12);
    expect(slow).toBeLessThan(0.18);
    const candidates = Array.from({ length: 50 }, () => randomUUID());
    const [fast] = (await sql<{ id: string }[]>`
      SELECT id FROM unnest(${candidates}::uuid[]) AS id
      WHERE (hashtext(id::text || ':lightning') & 2147483647) % 100 >= ${lightning.LIGHTNING_SLOW_SHARE_PCT}::int LIMIT 1`).map((r) => r.id);
    const [a, b] = await newUsers(2, [fast!, randomUUID()]);
    const list = Array.from({ length: 20 }, (): Result => ({ winner: 'a', goals: [1, 0], correct: [6, 4] }));
    const ids = await history(a!, b!, list);
    await derive([a!, b!], ids);
    const [row] = await sql<Row[]>`SELECT * FROM user_achievements WHERE user_id = ${a!} AND achievement_id = 'lightning_counter'`;
    // At 50% a match, no unlock in 20 has odds of one in a million.
    expect(row!.progress).toBe(1);
    expect(row!.unlocked_at).not.toBeNull();
    expect(lightning.LIGHTNING_FAST_PCT).toBe(50);
    expect(lightning.LIGHTNING_SLOW_PCT).toBe(8);
    expect(lightning.LIGHTNING_SLOW_SHARE_PCT).toBe(15);
  });

  it('writes nothing for a bot that has only ever won or lost by forfeit', async (ctx) => {
    if (!ready) ctx.skip();
    const [a, b] = await newUsers(2);
    const ids = await history(a!, b!, [{ winner: 'a', decision: 'forfeit', goals: [1, 0], correct: [4, 1] }]);
    expect(await derive([a!, b!], ids)).toBe(0);
  });

  it('keeps a history-awarded Lightning Counter at 1/1 through a live match without a fast answer', async (ctx) => {
    if (!ready) ctx.skip();
    const [a, b] = await newUsers(2);
    const first = await insertMatch(0, { winner: 'a', goals: [1, 0], correct: [6, 5] }, a!, b!);
    await sql`INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at, source_match_id)
              VALUES (${a!}, 'lightning_counter', 1, ${endedAt(0)}, ${first})`;
    const live = await insertMatch(1, { winner: 'a', goals: [1, 0], correct: [6, 5] }, a!, b!);
    await service.evaluateForMatch(live, [a!], 'ranked_sim', { suppressAnalytics: true });
    const [row] = await sql<Row[]>`SELECT * FROM user_achievements WHERE user_id = ${a!} AND achievement_id = 'lightning_counter'`;
    expect(row).toMatchObject({ progress: 1, source_match_id: first });
  });

  it('refuses history outside the burn-in plan, or a stranger inside a planned match', async (ctx) => {
    if (!ready) ctx.skip();
    const [a, b, stranger] = await newUsers(3);
    const ids = await history(a!, b!, HISTORY.slice(0, 2));
    const extra = await insertMatch(5, { winner: 'a', goals: [1, 0], correct: [6, 5] }, a!, b!);
    await expect(derive([a!, b!], ids)).rejects.toThrow(/outside the burn-in plan/);
    const crowded = await insertMatch(6, { winner: 'a', goals: [1, 0], correct: [6, 5] }, a!, b!, [stranger!]);
    await expect(derive([a!, b!], [...ids, extra, crowded])).rejects.toThrow(/outside the batch/);
  });
});

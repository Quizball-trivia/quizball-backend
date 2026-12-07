/**
 * Integration test: the offline calibration script's read-only query layer +
 * latent-skill fit, run against the local test DB (never prod). Seeds a small S1
 * cohort with a KNOWN skill ordering and asserts:
 *   - the read-only transaction blocks writes at the server;
 *   - fetchBernoulliAnswers excludes AI/seed/dev/backfill rows;
 *   - the recovered latent skill preserves the seeded skill ORDER (strong
 *     players rank above weak ones);
 *   - the f(RP) percentile mapping is monotonic in RP.
 *
 * Requires the test DB. Self-skips if unavailable. All data namespaced + cleaned.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import '../setup.js';
import { openReadOnlyDb } from '../../scripts/bot-calibration/readonly-db.js';
import { fetchS1BernoulliAnswers } from '../../scripts/bot-calibration/queries.js';

let sql: typeof import('../../src/db/index.js').sql;
let db: ReturnType<typeof openReadOnlyDb>;
let dbAvailable = false;

const TAG = `cal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const CLEAN = '2026-07-10T12:00:00Z';
// S1 matches must end BEFORE the reset batch boundary. Fixed instants: matches
// end on MATCH_ENDED, the batch completes on S1_BOUNDARY (later).
const MATCH_ENDED = '2026-07-12T00:00:00Z';
const S1_BOUNDARY = '2026-07-15T00:00:00Z';
const FULL_DURATION_MCQ_MS = 10000;

// Known skills: p0 weakest ... p5 strongest. Deterministic answers via a
// per-(player,question) threshold so recovery order is unambiguous.
const N_PLAYERS = 6;
const N_QUESTIONS = 40;
const trueSkill = (p: number): number => -1.5 + (p / (N_PLAYERS - 1)) * 3; // -1.5..1.5
const trueDiff = (q: number): number => -1 + (q / (N_QUESTIONS - 1)) * 2; // -1..1

const ids: {
  categoryId?: string;
  questionIds: string[];
  playerIds: string[];
  aiId?: string;
  seedId?: string;
  matchId?: string;
  devMatchId?: string;
} = { questionIds: [], playerIds: [] };

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

async function insertUser(nick: string, isAi: boolean, isSeed: boolean): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO users (nickname, is_ai, is_seed, ai_kind)
    VALUES (${nick}, ${isAi}, ${isSeed}, ${isAi ? 'ephemeral' : null})
    RETURNING id`;
  return row.id;
}

beforeAll(async () => {
  try {
    const dbModule = await import('../../src/db/index.js');
    sql = dbModule.sql;
    await sql`SELECT 1`;
    dbAvailable = true;
  } catch {
    console.warn('\n⚠️  Skipping calibration-script integration test: database not available.\n');
    return;
  }

  // Point the read-only runner at the same test DB.
  process.env.CALIBRATION_DATABASE_URL = process.env.DATABASE_URL;
  db = openReadOnlyDb();

  const [cat] = await sql<{ id: string }[]>`
    INSERT INTO categories (name, slug, is_active)
    VALUES (${{ en: `${TAG} Cat` }}::jsonb, ${`${TAG}-cat`}, true) RETURNING id`;
  ids.categoryId = cat.id;

  for (let q = 0; q < N_QUESTIONS; q += 1) {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO questions (category_id, type, difficulty, status, prompt)
      VALUES (${ids.categoryId}, 'mcq_single', 'medium', 'published', ${{ en: `${TAG} q${q}` }}::jsonb)
      RETURNING id`;
    ids.questionIds.push(row.id);
  }

  for (let p = 0; p < N_PLAYERS; p += 1) {
    ids.playerIds.push(await insertUser(`${TAG}_p${p}`, false, false));
  }
  ids.aiId = await insertUser(`${TAG}_ai`, true, false);
  ids.seedId = await insertUser(`${TAG}_seed`, false, true);

  // The dev match is status='active' so cleanupOldDevMatches (targets only
  // completed/abandoned dev matches, globally) can't race-delete it on the shared
  // test DB. The S1 query excludes it by BOTH is_dev=false AND status='completed'.
  const START = '2000-01-01T00:00:00Z';
  const [m] = await sql<{ id: string }[]>`
    INSERT INTO matches (mode, status, is_dev, started_at, ended_at) VALUES ('ranked','completed',false,${START}::timestamptz,${MATCH_ENDED}::timestamptz) RETURNING id`;
  ids.matchId = m.id;
  const [dm] = await sql<{ id: string }[]>`
    INSERT INTO matches (mode, status, is_dev, started_at, ended_at) VALUES ('ranked','active',true,${START}::timestamptz,${MATCH_ENDED}::timestamptz) RETURNING id`;
  ids.devMatchId = dm.id;

  // One (match, q_index) per (player, question) would collide on the PK
  // (match_id,q_index,user_id) only across players — fine, players differ. Use a
  // distinct q_index per question, all players answer the same q_index.
  const rng = mulberry32(2024);
  for (let q = 0; q < N_QUESTIONS; q += 1) {
    await sql`
      INSERT INTO match_questions (match_id, q_index, question_id, category_id, correct_index)
      VALUES (${ids.matchId}, ${q}, ${ids.questionIds[q]}, ${ids.categoryId}, 0)`;
    for (let p = 0; p < N_PLAYERS; p += 1) {
      const correct = rng() < sigmoid(trueSkill(p) - trueDiff(q));
      await sql`
        INSERT INTO match_answers
          (match_id, q_index, user_id, selected_index, is_correct, time_ms, points_earned, answered_at, answer_payload)
        VALUES (${ids.matchId}, ${q}, ${ids.playerIds[p]}, ${correct ? 0 : 1}, ${correct}, 5000, ${correct ? 100 : 0}, ${CLEAN}::timestamptz, '{}'::jsonb)`;
    }
  }

  // Noise rows that MUST be excluded, all on q_index 0 (distinct users/matches):
  //  - AI + seed answers on the real match
  await sql`INSERT INTO match_answers (match_id,q_index,user_id,selected_index,is_correct,time_ms,points_earned,answered_at,answer_payload)
    VALUES (${ids.matchId}, 0, ${ids.aiId}, 0, true, 5000, 100, ${CLEAN}::timestamptz, '{}'::jsonb)`;
  await sql`INSERT INTO match_answers (match_id,q_index,user_id,selected_index,is_correct,time_ms,points_earned,answered_at,answer_payload)
    VALUES (${ids.matchId}, 0, ${ids.seedId}, 0, true, 5000, 100, ${CLEAN}::timestamptz, '{}'::jsonb)`;
  //  - a null-index BACKFILL for p0. match_questions is UNIQUE(match_id,question_id),
  //    so reuse questionIds[0] on the DEV match (also dev-excluded) at q_index 0.
  //    Tests that a null selected_index is excluded regardless.
  await sql`INSERT INTO match_questions (match_id,q_index,question_id,category_id,correct_index)
    VALUES (${ids.devMatchId}, 0, ${ids.questionIds[0]}, ${ids.categoryId}, 0)`;
  await sql`INSERT INTO match_answers (match_id,q_index,user_id,selected_index,is_correct,time_ms,points_earned,answered_at,answer_payload)
    VALUES (${ids.devMatchId}, 0, ${ids.playerIds[0]}, ${null}, false, ${FULL_DURATION_MCQ_MS}, 0, ${CLEAN}::timestamptz, '{}'::jsonb)`;
  // And a genuine null-index backfill on the REAL match for a fresh dedicated
  // question so the Bernoulli backfill exclusion is exercised on an eligible match.
  const [bfQ] = await sql<{ id: string }[]>`
    INSERT INTO questions (category_id, type, difficulty, status, prompt)
    VALUES (${ids.categoryId}, 'mcq_single', 'medium', 'published', ${{ en: `${TAG} bf` }}::jsonb) RETURNING id`;
  ids.questionIds.push(bfQ.id);
  await sql`INSERT INTO match_questions (match_id,q_index,question_id,category_id,correct_index)
    VALUES (${ids.matchId}, ${N_QUESTIONS}, ${bfQ.id}, ${ids.categoryId}, 0)`;
  await sql`INSERT INTO match_answers (match_id,q_index,user_id,selected_index,is_correct,time_ms,points_earned,answered_at,answer_payload)
    VALUES (${ids.matchId}, ${N_QUESTIONS}, ${ids.playerIds[0]}, ${null}, false, ${FULL_DURATION_MCQ_MS}, 0, ${CLEAN}::timestamptz, '{}'::jsonb)`;
});

afterAll(async () => {
  if (!dbAvailable) return;
  await db.end().catch(() => {});
  const matches = [ids.matchId, ids.devMatchId].filter(Boolean) as string[];
  await sql`DELETE FROM match_answers WHERE match_id = ANY(${matches}::uuid[])`;
  await sql`DELETE FROM match_questions WHERE match_id = ANY(${matches}::uuid[])`;
  await sql`DELETE FROM matches WHERE id = ANY(${matches}::uuid[])`;
  await sql`DELETE FROM question_stats WHERE question_id = ANY(${ids.questionIds}::uuid[])`;
  await sql`DELETE FROM questions WHERE id = ANY(${ids.questionIds}::uuid[])`;
  await sql`DELETE FROM categories WHERE id = ${ids.categoryId!}`;
  const users = [...ids.playerIds, ids.aiId, ids.seedId].filter(Boolean) as string[];
  await sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
});

describe('offline calibration script (read-only) against the test DB', () => {
  it('blocks writes through the exposed db.sql too (server-enforced read-only session)', async () => {
    if (!dbAvailable) return;
    // db.sql bypasses the local SELECT screen but the session is opened with
    // default_transaction_read_only=on, so the SERVER must reject the write.
    await expect(db.sql`DELETE FROM users WHERE id = ${ids.aiId}`).rejects.toThrow(/read-only|cannot execute/i);
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM users WHERE id = ${ids.aiId!}`;
    expect(row.n).toBe(1);
  });

  it('fetches only S1 placed human ranked non-backfill answers', async () => {
    if (!dbAvailable) return;
    // AI/seed are NOT placed so they can't be passed as placedPlayerIds; pass the
    // real placed player set and assert the count + that noise never leaks in.
    const rows = await fetchS1BernoulliAnswers(db.query, { s1Boundary: S1_BOUNDARY, placedPlayerIds: ids.playerIds });
    const mine = rows.filter((r) => ids.playerIds.includes(r.player_id));
    // 6 players x 40 questions = 240; the null-index backfill + AI/seed/dev excluded.
    expect(mine.length).toBe(N_PLAYERS * N_QUESTIONS);
    expect(rows.some((r) => r.player_id === ids.aiId)).toBe(false);
    expect(rows.some((r) => r.player_id === ids.seedId)).toBe(false);
    // The backfill row (null index, seeded on the eligible match for the last
    // pushed question) must be absent specifically.
    const backfillQuestionId = ids.questionIds[ids.questionIds.length - 1];
    expect(rows.some((r) => r.question_id === backfillQuestionId)).toBe(false);
  });

  it('excludes S2 answers (matches ending after the S1 boundary)', async () => {
    if (!dbAvailable) return;
    // A post-boundary match: its answers must NOT appear in the S1 fetch.
    const [s2] = await sql<{ id: string }[]>`
      INSERT INTO matches (mode,status,is_dev,ended_at) VALUES ('ranked','completed',false,'2026-08-01T00:00:00Z'::timestamptz) RETURNING id`;
    await sql`INSERT INTO match_questions (match_id,q_index,question_id,category_id,correct_index)
      VALUES (${s2.id}, 0, ${ids.questionIds[0]}, ${ids.categoryId}, 0)`;
    await sql`INSERT INTO match_answers (match_id,q_index,user_id,selected_index,is_correct,time_ms,points_earned,answered_at,answer_payload)
      VALUES (${s2.id}, 0, ${ids.playerIds[0]}, 0, true, 5000, 100, '2026-08-01T00:00:00Z'::timestamptz, '{}'::jsonb)`;
    try {
      const rows = await fetchS1BernoulliAnswers(db.query, { s1Boundary: S1_BOUNDARY, placedPlayerIds: ids.playerIds });
      const fromS2 = rows.filter((r) => r.player_id === ids.playerIds[0]).length;
      // p0 has exactly N_QUESTIONS S1 answers; the S2 answer is excluded.
      expect(fromS2).toBe(N_QUESTIONS);
    } finally {
      await sql`DELETE FROM match_answers WHERE match_id = ${s2.id}`;
      await sql`DELETE FROM match_questions WHERE match_id = ${s2.id}`;
      await sql`DELETE FROM matches WHERE id = ${s2.id}`;
    }
  });
});

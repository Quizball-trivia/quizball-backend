import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import '../setup.js';

/**
 * What the question agents are told is missing (20261224210000), on real Postgres. Invented questions only.
 *   CONTENT_CARE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_care
 */
const url = process.env.CONTENT_CARE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
const sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 2, onnotice: () => undefined });

const CATS = ['a', 'b', 'c', 'd'].map((x) => `77777777-7777-4777-8777-77777777${x.repeat(4)}`);
const [FULL, THIN, EMPTY, LATER] = CATS as [string, string, string, string];
const poolId = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;

describe.skipIf(!url)('what the question agents are told is missing', () => {
  beforeAll(async () => {
    // The old rule reads two tables this small database does not have.
    await sql`CREATE TABLE IF NOT EXISTS matches (id uuid PRIMARY KEY, mode text, is_dev boolean)`;
    await sql`CREATE TABLE IF NOT EXISTS match_questions (match_id uuid, question_id uuid, category_id uuid, shown_at timestamptz)`;
    await sql.begin((tx) => tx.unsafe(readFileSync(new URL('../../supabase/migrations/20261224210000_health_follows_kick_off.sql', import.meta.url), 'utf8')));
  });
  afterAll(async () => { await sql.end(); });
  beforeEach(async () => {
    await sql`DELETE FROM harness.items`; await sql`DELETE FROM harness.briefs`; await sql`DELETE FROM content_checks`; await sql`DELETE FROM content_quality`;
    await sql`DELETE FROM room_pool WHERE game = 'zone_match'`; await sql`DELETE FROM questions WHERE category_id = ANY(${CATS}::uuid[])`;
    await sql`INSERT INTO categories (id, slug, name, is_active) SELECT id::uuid, 'health-' || right(id, 4), '{"en": "Moon"}', true FROM unnest(${CATS}::text[]) id ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO harness.contracts (mode, version, active, body) VALUES ('classic', 901, false, '{"bar": 1}'), ('classic', 900, false, '{}') ON CONFLICT DO NOTHING`;
    await pool(FULL, 6); await pool(THIN, 4); await pool(EMPTY, 1);
    await follow({});
  });
  const follow = (v: Record<string, unknown>) => sql`INSERT INTO harness.policies (key, value)
    SELECT 'classic.kick_off.' || key, value FROM jsonb_each(${sql.json({ on: true, target: 5, per_day: 60, next: [], ...v } as never)}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const pool = (cat: string, n: number) => sql`
    INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags)
    SELECT 'zone_match', 'h-' || ${cat}::text || g, 'easy', 'h-' || ${cat}::text || g, jsonb_build_object('category', jsonb_build_object('id', ${cat}::text), 'prompt', jsonb_build_object('en', 'Moon ' || g || ${cat}::text)), ARRAY['mcq'] FROM generate_series(1, ${n}::int) g`;
  async function bank(cat: string, difficulty = 'hard'): Promise<string> {
    const id = randomUUID();
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${cat}::uuid, 'mcq_single', ${difficulty}, 'published', '{"en": "Which moon?"}')`;
    return id;
  }
  const item = (cat: string, o: { version?: number; stage?: string; question?: string | null; ago?: string }) => sql`
    INSERT INTO harness.items (mode, contract_version, category_id, difficulty, stage, payload, question_id, created_at)
    VALUES ('classic', ${o.version ?? 901}, ${cat}::uuid, 'medium', ${o.stage ?? 'draft'}, '{}', ${o.question ?? null}, now() - ${o.ago ?? '3 days'}::interval)`;
  const health = async () => new Map((await sql<Array<{ category_id: string; pool: string; in_pipeline: string; needed: string; shortage: string; pool_hard: string }>>`SELECT * FROM harness.classic_health(100)`)
    .map((r) => [r.category_id, { pool: Number(r.pool), pipe: Number(r.in_pipeline), needed: Number(r.needed), short: Number(r.shortage), hard: Number(r.pool_hard) }]));

  it('off, or never set, answers by the old game as before', async () => {
    await follow({ on: false });
    expect((await health()).size).toBe(0);
    await sql`DELETE FROM harness.policies WHERE key LIKE 'classic.kick%'`;
    expect((await health()).size).toBe(0);
  });

  it('counts what Kick Off has, what is good and waits, and what is being made', async () => {
    const [judged, made, refused, old] = [await bank(THIN), await bank(EMPTY), await bank(EMPTY), await bank(EMPTY)];
    await sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${poolId(judged!)}, repeat('a', 32), 'good', ARRAY['m'])`;
    await item(EMPTY, { stage: 'live', question: made! });
    // Made well, then turned down by a checker; and one made before the editors' rules.
    await item(EMPTY, { stage: 'live', question: refused! });
    await sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${poolId(refused!)}, 'neon', 'm', repeat('a', 32), 'ambiguous', 'known')`;
    await item(EMPTY, { version: 900, stage: 'live', question: old! });
    await item(EMPTY, {});
    const h = await health();
    expect(h.get(FULL)).toMatchObject({ pool: 6, needed: 5, short: 0 });
    expect(h.get(THIN)).toMatchObject({ pool: 5, short: 0, hard: 1 });
    expect(h.get(EMPTY)).toMatchObject({ pool: 2, pipe: 1, short: 2 });
    expect(h.has(LATER)).toBe(false);
  });

  it('fills a category that should get into Kick Off, up to what it needs to open', async () => {
    await follow({ target: 120, per_day: 200, next: ['health-dddd', 'no-such'] });
    const h = await health();
    expect(h.get(LATER)).toMatchObject({ pool: 0, needed: 60, short: 60 });
    expect(h.get(FULL)).toMatchObject({ needed: 120 });
  });

  it('a policy of the wrong kind counts as not set', async () => {
    await follow({ target: 'many', per_day: null, next: 'health-dddd' });
    const h = await health();
    expect(h.get(FULL)).toMatchObject({ needed: 120 });
    expect(h.has(LATER)).toBe(false);
  });

  it('stops at the number of the day, and orders only what the rest of the day can fill', async () => {
    await follow({ target: 50, per_day: 40 });
    // 40 left: two categories with two orders of ten each, the emptiest first.
    expect([...(await health())].filter(([, r]) => r.short > 0).map(([id]) => id)).toEqual([EMPTY, THIN]);
    // Ordered already: the turn goes to the next one, and less is left of the day.
    await sql`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason) VALUES ('classic', 901, ${EMPTY}::uuid, 'easy', 20, 'short')`;
    expect([...(await health())].filter(([, r]) => r.short > 0).map(([id]) => id)).toEqual([THIN]);
    for (let i = 0; i < 20; i += 1) await item(THIN, { stage: 'rejected', ago: '0 seconds' });
    expect([...(await health()).values()].every((r) => r.short === 0)).toBe(true);
  });
});

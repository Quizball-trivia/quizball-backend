import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   ROOM_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 * What Football Treble's friend rooms may be dealt from the question bank. Invented content only.
 */
const url = process.env.ROOM_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.ROOM_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const { roomRepo } = await import('../../src/modules/room/room.repo.js');

const SLUG = 'it-bank-pick-invented';
const idWhere = (practice: boolean): string => {
  for (;;) {
    const id = randomUUID();
    if ('0123'.includes(createHash('md5').update(id).digest('hex')[0]) === practice) return id;
  }
};
const ids: Record<string, string> = {};
const paused: string[] = [];

describe.skipIf(!url)('questions of the bank for a friend room', { timeout: 60_000 }, () => {
  const all = async () => (await roomRepo.pickPool('football_treble', [], { easy: 500 }, null, null, null, 'questions')).map((r) => r.item_id);

  beforeAll(async () => {
    // Only this file's questions are dealt: the clone's own categories are paused meanwhile.
    paused.push(...(await db.sql<Array<{ id: string }>>`UPDATE categories SET is_active = false WHERE is_active RETURNING id`).map((r) => r.id));
    const [category] = await db.sql<Array<{ id: string }>>`
      INSERT INTO categories (slug, name, is_active) VALUES (${SLUG}, ${db.sql.json({ en: 'Invented' })}, true)
      ON CONFLICT (slug) DO UPDATE SET is_active = true RETURNING id`;
    const add = async (name: string, over: { practice?: boolean; image?: boolean; prompt?: Record<string, string>; ranked?: boolean } = {}) => {
      const id = idWhere(over.practice ?? false);
      ids[name] = id;
      await db.sql`INSERT INTO questions (id, category_id, type, difficulty, prompt, status, visibility, ranked_eligible)
        VALUES (${id}, ${category.id}, 'mcq_single', 'easy', ${db.sql.json(over.prompt ?? { en: `Invented bank ${name}?` })}, 'published', 'public', ${over.ranked ?? true})`;
      await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${db.sql.json({ type: 'mcq_single', options: [], ...(over.image ? { image: { url: 'x' } } : {}) })})`;
    };
    await add('free');
    await add('free2');
    await add('picture', { image: true });
    await add('practice', { practice: true });
    await add('unranked', { ranked: false });
    await add('leagueId');
    await add('leagueWords', { prompt: { en: 'Invented bank words one?', ka: 'გამოგონილი  კითხვა ერთი?' } });
    await add('showId');
    await add('showWords', { prompt: { en: 'Invented SHOW words?' } });
    const [tournament] = await db.sql<Array<{ id: string }>>`SELECT id FROM wl_tournaments LIMIT 1`;
    const league = (n: number, payload: Record<string, unknown>, source: string | null) => db.sql`
      INSERT INTO wl_questions (tournament_id, game_index, reserve_ordinal, kind, payload, evaluation, source_question_id)
      VALUES (${tournament.id}, 91, ${n}, 'mcq', ${db.sql.json({ it: SLUG, ...payload } as never)}, '{}'::jsonb, ${source})`;
    if (!tournament) throw new Error('The clone needs one Weekend League tournament');
    await db.sql`ALTER TABLE wl_questions DISABLE TRIGGER USER`;
    try {
      await league(1, { prompt: { en: 'Other words' } }, ids.leagueId);
      // Nested, in one language only, other spacing: still the same question.
      await league(2, { rounds: [{ prompt: { ka: ' გამოგონილი კითხვა   ერთი? ' } }] }, null);
      // Shapes without a prompt per language raise nothing.
      // Longer than an index entry may be, and not compressible.
      await league(4, { prompt: { en: Array.from({ length: 200 }, () => randomUUID()).join('') } }, null);
      await league(3, { prompt: 'plain text', rounds: [1, null, { prompt: null }] }, null);
    } finally { await db.sql`ALTER TABLE wl_questions ENABLE TRIGGER USER`; }
  });
  afterAll(async () => {
    await db.sql`DELETE FROM wl_questions WHERE payload->>'it' = ${SLUG}`;
    await db.sql`DELETE FROM question_payloads WHERE question_id = ANY(${Object.values(ids)}::uuid[])`;
    await db.sql`DELETE FROM questions WHERE id = ANY(${Object.values(ids)}::uuid[])`;
    await db.sql`DELETE FROM categories WHERE slug = ${SLUG}`;
    await db.sql`UPDATE categories SET is_active = true WHERE id = ANY(${paused}::uuid[])`;
    await db.sql.end();
  });

  it('never deals a picture, the practice quarter, an unrated one, or one the league holds by id or by words', async () => {
    expect((await all()).sort()).toEqual([ids.free, ids.free2, ids.showId, ids.showWords].sort());
  });

  it('never deals one a show holds, by id or by words', async () => {
    const pack = { x: [{ source_id: ids.showId }, { prompt: { en: 'invented show  WORDS?' } }] };
    try {
      await db.sql`INSERT INTO wl_show_packs (slug, event_date, pack) VALUES (${SLUG}, '2020-01-01', ${db.sql.json(pack)})`;
      expect((await all()).sort()).toEqual([ids.free, ids.free2].sort());
    } finally {
      await db.sql`DELETE FROM wl_show_packs WHERE slug = ${SLUG}`;
    }
  });

  it('a small draw keeps the same rules and tops up only the difficulty that came up short', async () => {
    const good = [ids.free, ids.free2, ids.showId, ids.showWords];
    for (let i = 0; i < 20; i += 1) {
      const rows = await roomRepo.pickPool('football_treble', [], { easy: 2 }, null, null, null, 'questions');
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.item_id)).size).toBe(2);
      for (const r of rows) expect(good).toContain(r.item_id);
    }
    const mixed = await roomRepo.pickPool('football_treble', [], { easy: 2, hard: 3 }, null, null, null, 'questions');
    expect(mixed.map((r) => r.difficulty)).toEqual(['easy', 'easy']);
  });

  it('gives the question with its prompt beside its options', async () => {
    const [row] = (await roomRepo.pickPool('football_treble', [], { easy: 500 }, null, null, null, 'questions')).filter((r) => r.item_id === ids.free);
    expect(row).toMatchObject({ difficulty: 'easy', seen_at: null, payload: { options: [], prompt: { en: 'Invented bank free?' } } });
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with the seen_before migration applied: SEEN_BEFORE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_topten */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.SEEN_BEFORE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { seenBefore } = await import('../../src/modules/harness/harness.seen-before.js');

/** 25 December, 06:30 in Georgia. */
const night = new Date('2026-12-25T02:30:00Z');

describe.skipIf(!url)('how often players get what they had, counted', () => {
  const people: string[] = [];
  const matches: string[] = [];
  beforeAll(() => { db.sql = postgres(url!, { max: 4 }); });
  const clean = async () => {
    await db.sql`DELETE FROM harness.seen_before`;
    await db.sql`DELETE FROM room_matches WHERE id = ANY(${matches}::uuid[])`;
    await db.sql`DELETE FROM users WHERE id = ANY(${people}::uuid[])`;
    people.length = 0; matches.length = 0;
  };
  beforeEach(clean);
  afterAll(async () => { await clean(); await db.sql.end(); });

  const person = async (ai = false): Promise<string> => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, email, nickname, is_ai, ai_kind) VALUES (${id}, ${`${id}@example.test`}, ${`t-${id.slice(0, 8)}`}, ${ai}, ${ai ? 'ephemeral' : null})`;
    people.push(id);
    return id;
  };
  const match = async (game: string, hoursAgo: number, items: string[], seats: Array<{ id: string; locale: string; admitted?: boolean }>): Promise<void> => {
    const id = randomUUID();
    const at = new Date(Date.now() - hoursAgo * 3_600_000);
    await db.sql`INSERT INTO room_matches (id, game, engine_version, status, state, result, created_at, started_at, ended_at) VALUES (${id}, ${game}, 1, 'completed', '{}', '{}', ${at}, ${at}, ${at})`;
    matches.push(id);
    await db.sql`INSERT INTO room_match_content (match_id, item_ids, content) VALUES (${id}, ${items}, '{}')`;
    for (const [i, s] of seats.entries()) {
      const admitted = s.admitted ?? true;
      await db.sql`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, locale, active) VALUES (${id}, ${s.id}, ${i}, ${admitted ? i : null}, ${admitted}, ${s.locale}, false)`;
    }
  };

  it('counts per language what each person had in earlier matches of that game, leaving out computer seats', async () => {
    const [ann, bo, robot] = [await person(), await person(), await person(true)];
    await match('dato_falso', 60, ['a', 'b', 'c'], [{ id: ann, locale: 'it' }]);
    // Another game, a later match and a seat never admitted are not "had before".
    await match('tenable', 50, ['d'], [{ id: ann, locale: 'it' }]);
    await match('dato_falso', 2, ['a', 'b', 'd'], [{ id: ann, locale: 'it' }, { id: bo, locale: 'en' }, { id: robot, locale: 'en' }]);
    await match('dato_falso', 1, ['a', 'x', 'y'], [{ id: bo, locale: 'en' }, { id: ann, locale: 'it', admitted: false }]);
    // Dealt anew from the same words: not counted at all.
    await match('codenames', 1, ['w'], [{ id: bo, locale: 'en' }]);

    expect(await seenBefore.runDue(night)).toEqual(['dato_falso']);
    const rows = await db.sql`SELECT day::text AS day, game, lang, players, shown, again FROM harness.seen_before ORDER BY lang`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { day: '2026-12-25', game: 'dato_falso', lang: 'en', players: 2, shown: 6, again: 1 },
      { day: '2026-12-25', game: 'dato_falso', lang: 'it', players: 1, shown: 3, again: 2 },
    ]);
    // Once a night, and only at night.
    expect(await seenBefore.runDue(night)).toEqual([]);
    expect(await seenBefore.runDue(new Date('2026-12-25T18:00:00Z'))).toEqual([]);
  });

  it('is written once when two servers count at the same time', async () => {
    const ann = await person();
    await match('dato_falso', 2, ['a'], [{ id: ann, locale: 'it' }]);
    const both = await Promise.all([seenBefore.runDue(night), seenBefore.runDue(night)]);
    expect(both.flat()).toEqual(['dato_falso']);
    const rows = await db.sql`SELECT count(*)::int AS n FROM harness.seen_before`;
    expect(rows[0]!.n).toBe(1);
  });
});

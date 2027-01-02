import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with every migration applied, filled with invented content:
 *   DAILY_MAKERS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; } }));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { findDraftPicks, namedPick, previewDraftPicks } = await import('../../src/modules/harness/harness.report-finder.js');
const { PARKED, reopenRuled, ruleStep } = await import('../../src/modules/harness/harness.report-rules.js');

describe('finding the item in a match', () => {
  it('names one pick only when exactly one footballer of the match has that name', () => {
    const picks = [{ id: 'p1', name: 'Tavo Voss' }, { id: 'p2', name: 'Ilko Marr' }, { id: 'p3', name: 'Ilko Marr' }];
    expect(namedPick(picks, 'tavo  VOSS')).toEqual({ id: 'p1', name: 'Tavo Voss' });
    expect(namedPick(picks, 'Ilko Marr')).toBeNull();
    expect(namedPick(picks, 'Nobody')).toBeNull();
    // Only the whole name: a surname two picks share, or a part of a name, stays with the whole match.
    const same = [{ id: 'p1', name: 'Tavo Voss' }, { id: 'p4', name: 'Rina Voss' }];
    expect(namedPick(same, 'Voss')).toBeNull();
    expect(namedPick(same, 'Tavo')).toBeNull();
    expect(namedPick([{ id: 'p5', name: 'Tavo Vossberg' }], 'Tavo Voss')).toBeNull();
    expect(namedPick(picks, null)).toBeNull();
  });
});

describe.skipIf(!url)('the Draft finder on real Postgres', { timeout: 60_000 }, () => {
  const step = () => db.sql.begin((tx) => findDraftPicks(tx as never));
  const on = (value: boolean) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('reports.finder.on', ${JSON.stringify(value)}::text::jsonb, 'test')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const match = randomUUID(), me = randomUUID();
  const item = `room:${match}`;
  const complain = async (klass: string, name: string | null) => {
    const [{ id }] = await db.sql<[{ id: string }]>`INSERT INTO game_reports (game, place, context, kind, locale, user_id, read_at) VALUES ('draft', 'room', ${match}, 'other', 'en', ${randomUUID()}, now()) RETURNING id`;
    await db.sql`INSERT INTO harness.report_complaints (game, shelf, item_id, report_id, n, class, route, why, name) VALUES ('draft', 'none', ${item}, ${id}, 1, ${klass}, 'person', 'A player says something', ${name})`;
  };
  const rowOf = async (shelf: string, id: string) => (await db.sql<Array<Record<string, any>>>`SELECT * FROM harness.report_items WHERE game = 'draft' AND shelf = ${shelf} AND item_id = ${id}`)[0];

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    await db.sql`INSERT INTO room_matches (id, game, engine_version, status, state, result, ended_at) VALUES (${match}, 'draft', 1, 'completed',
      ${db.sql.json({ game: { phase: 'over', picks: [[{ player: { id: 'p1', name: 'Tavo Voss' }, club: 'Moon FC', season: '2030-31', position: 'GK' }, { player: { id: 'p2', name: 'Ilko Marr' } }]] } } as never)}, '{}', now())`;
  });
  afterAll(async () => {
    if (!db.sql) return;
    await db.sql`DELETE FROM harness.report_complaints WHERE game = 'draft'`;
    await db.sql`DELETE FROM harness.report_items WHERE game = 'draft'`;
    await db.sql`DELETE FROM game_reports WHERE game = 'draft'`;
    await db.sql`DELETE FROM room_matches WHERE id = ${match}`;
    await db.sql`DELETE FROM harness.policies WHERE key IN ('reports.finder.on', 'reports.rules.on')`;
    await db.sql.end();
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM harness.report_complaints WHERE game = 'draft'`;
    await db.sql`DELETE FROM harness.report_items WHERE game = 'draft'`;
    await db.sql`DELETE FROM game_reports WHERE game = 'draft'`;
    await db.sql`INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at, state, said, decided_at)
      VALUES ('draft', 'none', ${item}, ARRAY['other'], 1, now(), now(), 'person', 'Waits for a person', now() - interval '2 days')`;
    await on(true);
  });

  it('moves a complaint of fact that names one footballer of the match onto his pick, and closes the match row as moved, not as fine', async () => {
    await complain('fact_or_question_wrong', 'tavo voss');
    expect(await step()).toBe(1);
    expect(await rowOf('picks', `${match}:p1`)).toMatchObject({ state: 'person', title: 'Tavo Voss' });
    expect((await db.sql`SELECT shelf, item_id FROM harness.report_complaints WHERE game = 'draft'`)[0]).toEqual({ shelf: 'picks', item_id: `${match}:p1` });
    const old = await rowOf('none', item);
    expect(old).toMatchObject({ state: 'fine', decided_by: 'rule:moved-to-pick' });
    expect(old!.said).toMatch(/^Moved to the pick it names: Tavo Voss\. .*not judged$/);
  });

  it('previews what it would do, one line per open complaint, with no word of a player and nothing written', async () => {
    await complain('fact_or_question_wrong', 'tavo voss');
    await complain('fact_or_question_wrong', 'Nobody Here');
    await complain('picture_or_name', 'Tavo Voss');
    const lines = await db.sql.begin((tx) => previewDraftPicks(tx as never));
    expect(lines.map((l) => [l.class, l.would, l.pick])).toEqual(expect.arrayContaining([
      ['fact_or_question_wrong', 'move', 'Tavo Voss (p1)'], ['fact_or_question_wrong', 'no pick named', null], ['picture_or_name', 'not fact', null]]));
    expect(JSON.stringify(lines)).not.toContain('Nobody Here');
    expect((await db.sql`SELECT shelf FROM harness.report_complaints WHERE game = 'draft'`).map((r) => r.shelf)).toEqual(['none', 'none', 'none']);
  });

  it('leaves what names nobody of the match, a picture, or a switch that is off; and keeps the match row while something of it is open', async () => {
    await complain('fact_or_question_wrong', 'Nobody Here');
    await complain('picture_or_name', 'Tavo Voss');
    expect(await step()).toBe(0);
    await complain('fact_or_question_wrong', 'Tavo Voss');
    await on(false);
    expect(await step()).toBe(0);
    await on(true);
    expect(await step()).toBe(1);
    expect((await rowOf('none', item))!.state).toBe('person');
  });

  it('keeps the match row while a report of it is unread, and survives a Draft row that names no match', async () => {
    await db.sql`INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at, state, said, decided_at)
      VALUES ('draft', 'none', 'daily:rating', ARRAY['other'], 1, now(), now(), 'person', 'Waits for a person', now() - interval '2 days')`;
    await complain('fact_or_question_wrong', 'Tavo Voss');
    await db.sql`INSERT INTO game_reports (game, place, context, kind, locale, user_id) VALUES ('draft', 'room', ${match}, 'other', 'en', ${randomUUID()})`;
    expect(await step()).toBe(1);
    expect((await rowOf('none', item))!.state).toBe('person');
  });

  it('runs before the rules: an old parked match row moves to its pick instead of closing as nothing to check', async () => {
    await db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('reports.rules.on', 'true'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    try {
      await db.sql`UPDATE harness.report_items SET said = ${`${PARKED}: words only`}, first_at = now() - interval '9 days', last_at = now() - interval '8 days' WHERE game = 'draft' AND item_id = ${item}`;
      await complain('fact_or_question_wrong', 'Tavo Voss');
      // The order of runDue: the finder, then the rules.
      expect(await step()).toBe(1);
      await db.sql.begin((tx) => ruleStep(tx as never, new Date()));
      expect(await rowOf('picks', `${match}:p1`)).toMatchObject({ state: 'person', decided_by: null });
      expect((await db.sql`SELECT closed_at FROM harness.report_complaints WHERE game = 'draft'`)[0]!.closed_at).toBeNull();
      expect(await rowOf('none', item)).toMatchObject({ state: 'fine', decided_by: 'rule:moved-to-pick' });
    } finally {
      await db.sql`DELETE FROM harness.policies WHERE key = 'reports.rules.on'`;
    }
  });

  it('is never opened again as a rule\'s closing: the complaint sits at the pick, and the match row stays moved', async () => {
    await complain('fact_or_question_wrong', 'Tavo Voss');
    expect(await step()).toBe(1);
    expect(await db.sql.begin((tx) => reopenRuled(tx as never, { game: 'draft', shelf: 'none', item_id: item }, 'Test Person'))).toBe(false);
    expect(await rowOf('none', item)).toMatchObject({ state: 'fine', decided_by: 'rule:moved-to-pick' });
    expect((await db.sql`SELECT shelf FROM harness.report_complaints WHERE game = 'draft'`)[0]!.shelf).toBe('picks');
  });
});

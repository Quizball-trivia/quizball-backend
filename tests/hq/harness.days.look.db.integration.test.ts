import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with every migration applied: WISHES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_wishes */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.WISHES_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 4, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never) }));
const url = process.env.WISHES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { comingDays, lookNotes, lookRound, LOOKED, looksWeak } = await import('../../src/modules/harness/harness.days.look.js');

// Two in the morning in Georgia.
const NIGHT = new Date('2099-02-01T22:00:00Z');
const HOUR = 3_600_000;

describe.skipIf(!url)('stored days nobody has read, read and only looked at', { timeout: 60_000 }, () => {
  // Invented lists: what is read of them is not the point here.
  const top10 = LOOKED.find((g) => g.game === 'tenable')!;
  const items = top10.items;
  const round = (now = NIGHT) => db.sql.begin((t) => lookRound(t as never, now, [top10]));
  type Job = { agent_slug: string; input: { reading: string; game: string; not_by?: string; items: Array<{ id: string; text: string }> } };
  const jobs = () => db.sql<Job[]>`SELECT agent_slug, input FROM harness.jobs WHERE kind = 'day_judge' AND status = 'queued' AND EXISTS (SELECT 1 FROM harness.day_readings r WHERE r.id::text = input->>'reading' AND r.status = 'reading') ORDER BY created_at`;
  const reads = () => db.sql<Array<{ day: string; state: string; note: string }>>`SELECT day::text AS day, state, note FROM harness.day_reads WHERE game = 'look/tenable' ORDER BY day`;
  async function answer(model: string, weak: string[], agent = 'day-judge', now = NIGHT) {
    const job = (await jobs()).find((j) => j.agent_slug === agent)!;
    const said = job.input.items.map((i) => ({ id: i.id, verdict: weak.some((d) => i.id.startsWith(d)) ? 'weak' : 'good', why: `${model} says so`, doubt: '', right: 20, reasons: [] }));
    await db.sql`UPDATE harness.day_readings SET answer = ${db.sql.json(said)}, model = ${model} WHERE id = ${job.input.reading}`;
    await round(now);
  }

  beforeAll(() => { top10.items = async (_tx, rows) => rows.map((r) => [{ key: `list ${r.day}`, text: `Moon list of ${r.day}` }]); });
  beforeEach(async () => {
    for (const t of ['harness.jobs', 'harness.day_readings', 'harness.day_reads', 'tenable_days']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`INSERT INTO harness.worker_skills (skill) VALUES ('day_judge:tenable') ON CONFLICT (skill) DO UPDATE SET seen_at = now()`;
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = ${top10.policy}`;
    for (let i = 1; i <= 7; i += 1) await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${`2099-02-0${i}`}, ${i}, 1, '{}')`;
  });
  afterAll(async () => { top10.items = items; await db.sql.end(); });

  it('takes the days that are still to come, the soonest first, four a call and never one that is read', async () => {
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = ${top10.policy}`;
    await round();
    expect(await reads()).toEqual([]);
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = ${top10.policy}`;
    await round(new Date('2099-02-02T05:00:00Z'));
    expect(await reads()).toEqual([]);
    await round();
    await round();
    expect((await reads()).map((r) => r.day)).toEqual(['2099-02-02', '2099-02-03', '2099-02-04', '2099-02-05', '2099-02-06', '2099-02-07']);
    expect(await jobs()).toHaveLength(1);
    expect((await jobs())[0]!.input).toMatchObject({ game: 'tenable', items: [{ id: '2099-02-02:0' }, { id: '2099-02-03:0' }, { id: '2099-02-04:0' }, { id: '2099-02-05:0' }] });
    await answer('claude-moon', []);
    expect((await jobs())[0]!.input.items.map((i) => i.id)).toEqual(['2099-02-06:0', '2099-02-07:0']);
  });

  it('leaves out a day the judge has read, asks no puzzle twice, and reads a day again when it was changed', async () => {
    const made = (day: string, text: string, version: string) => ({ day, version, items: [{ key: `list ${day}`, text, said: { id: `${day}:0`, verdict: 'good', reasons: [], right: 60, doubt: '', why: 'known' } }] });
    await db.sql`INSERT INTO harness.day_readings (game, status, model, made, seen, result, finished_at) VALUES ('tenable', 'done', 'claude-moon',
      ${db.sql.json([made('2099-02-02', 'Moon list of 2099-02-02', '1'), made('2099-02-03', 'Moon list of 2099-02-03', '9'), made('2099-02-04', 'Another list', '9')])}, '', ${db.sql.json({ stored: ['2099-02-02', '2099-02-03', '2099-02-04'], kept: [], again: [] })}, now())`;
    await round();
    // The 2nd was read as it is. The 3rd has another version and the same text. The 4th says something else now.
    expect((await reads()).slice(0, 2)).toMatchObject([{ day: '2099-02-03', state: 'good' }, { day: '2099-02-04', state: 'reading' }]);
    expect((await jobs())[0]!.input.items.map((i) => i.id)).toEqual(['2099-02-04:0', '2099-02-05:0', '2099-02-06:0', '2099-02-07:0']);
    await answer('claude-moon', []);
    await db.sql`UPDATE tenable_days SET content_version = 2, list = '{"new": 1}' WHERE day = '2099-02-05'`;
    expect((await comingDays(NIGHT)).find((g) => g.game === 'Top 10')).toMatchObject({ stored: 6, looked_at: 5, weak: 0, next_unread: '2099-02-05' });
    top10.items = async (_tx, rows) => rows.map((r) => [{ key: `list ${r.day}`, text: `Sun list of ${r.day}` }]);
    await round(new Date('2099-02-02T22:00:00Z'));
    top10.items = async (_tx, rows) => rows.map((r) => [{ key: `list ${r.day}`, text: `Moon list of ${r.day}` }]);
    expect((await jobs())[0]!.input.items.map((i) => i.text)).toEqual(['Sun list of 2099-02-05']);
  });

  it('asks an AI of another maker about a weak one, writes down what both call weak, and HQ shows both words', async () => {
    await round();
    await answer('claude-moon', ['2099-02-02', '2099-02-03']);
    expect((await reads()).slice(0, 4).map((r) => r.state)).toEqual(['second', 'second', 'good', 'good']);
    expect((await lookNotes('tenable', '2099-02-02')).get(0)).toBe('Day Judge: weak, about 20 of 100 would get it right. claude-moon says so Waits for the second reader.');
    const second = (await jobs()).find((j) => j.agent_slug === 'day-judge-second')!;
    expect(second.input).toMatchObject({ not_by: 'claude-moon', items: [{ text: 'Moon list of 2099-02-02' }, { text: 'Moon list of 2099-02-03' }] });
    await answer('gpt-moon', ['2099-02-02'], 'day-judge-second');
    expect((await reads()).slice(0, 4)).toMatchObject([{ day: '2099-02-02', state: 'person', note: 'Both readers call it weak: claude-moon says so / gpt-moon says so' }, { state: 'good' }, { state: 'good' }, { state: 'good' }]);
    expect((await lookNotes('tenable', '2099-02-02')).get(0)).toContain('Second reader: weak');
    expect([...await looksWeak('tenable', ['2099-02-02', '2099-02-03'])]).toEqual(['2099-02-02']);
    expect(await db.sql`SELECT list FROM tenable_days WHERE day = '2099-02-02'`).toEqual([{ list: {} }]);
  });

  it('does not wait longer than a day for the second reader, and the next ones do not wait behind him', async () => {
    await round();
    await answer('claude-moon', ['2099-02-02']);
    await round(new Date(NIGHT.getTime() + 23 * HOUR));
    expect((await reads())[0]).toMatchObject({ state: 'second' });
    const late = new Date(NIGHT.getTime() + 25 * HOUR);
    await round(late);
    expect((await reads())[0]).toMatchObject({ state: 'person', note: 'Only the Day Judge calls it weak, a reader of another maker had no time within a day: claude-moon says so' });
    await round(late);
    expect((await jobs()).filter((j) => j.agent_slug === 'day-judge-second')).toEqual([]);
  });

  it('does not count a word of the same maker as the first: after a day a person has it', async () => {
    await round();
    await answer('claude-moon', ['2099-02-02']);
    await answer('claude-sun', ['2099-02-02'], 'day-judge-second');
    expect((await reads())[0]).toMatchObject({ state: 'second' });
  });

  it('leaves a day unread after three calls without a word of it', async () => {
    await round();
    for (let i = 0; i < 3; i += 1) {
      const job = (await jobs())[0]!;
      await db.sql`UPDATE harness.day_readings SET answer = ${db.sql.json([{ id: 'nothing of it', verdict: 'good', why: '', doubt: '', right: null, reasons: [] }])}, model = 'claude-moon' WHERE id = ${job.input.reading}`;
      await round();
    }
    expect((await reads())[0]).toMatchObject({ state: 'unread', note: 'No word that counts after 3 calls' });
  });
});

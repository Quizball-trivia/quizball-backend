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
  type Job = { agent_slug: string; priority: number; input: { reading: string; game: string; stored: boolean; not_by?: string; items: Array<{ id: string; text: string }> } };
  const jobs = () => db.sql<Job[]>`SELECT agent_slug, priority, input FROM harness.jobs WHERE kind = 'day_judge' AND status = 'queued' AND EXISTS (SELECT 1 FROM harness.day_readings r WHERE r.id::text = input->>'reading' AND r.status = 'reading') ORDER BY created_at`;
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
    await db.sql`UPDATE harness.policies SET value = '12' WHERE key = 'days.stored.per_day'`;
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
    await answer('claude-moon', ['2099-02-04']);
    await round(new Date(NIGHT.getTime() + 23 * HOUR));
    expect((await reads())[2]).toMatchObject({ state: 'second' });
    const late = new Date(NIGHT.getTime() + 25 * HOUR);
    await round(late);
    expect((await reads())[2]).toMatchObject({ state: 'person', note: 'Only the Day Judge calls it weak, a reader of another maker had no time within a day: claude-moon says so' });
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
    expect((await reads())[0]).toMatchObject({ state: 'unread', note: 'No word that counts after 3 calls. It is asked again another night' });
    await round();
    expect((await reads())[0]).toMatchObject({ state: 'unread' });
  });

  it('asks again another night about a day that was left unread', async () => {
    await db.sql`DELETE FROM tenable_days WHERE day < '2099-02-05'`;
    await round();
    await db.sql`UPDATE harness.day_reads SET state = 'unread'`;
    await db.sql`DELETE FROM harness.day_readings`;
    await round();
    expect((await reads()).map((r) => r.state)).toEqual(['unread', 'unread', 'unread']);
    await round(new Date(NIGHT.getTime() + 24 * HOUR));
    expect((await reads()).map((r) => r.state)).toEqual(['reading', 'reading', 'reading']);
    expect(await jobs()).toHaveLength(1);
  });

  it('asks about the puzzles of one day in two calls when two makers read them first, and never with an empty one', async () => {
    top10.items = async (_tx, rows) => rows.map((r) => ['a', 'b'].map((k) => ({ key: `${k} ${r.day}`, text: `Moon list ${k} of ${r.day}` })));
    try {
      await db.sql`DELETE FROM tenable_days WHERE day > '2099-02-02'`;
      const said = (k: string) => ({ day: '2099-01-01', version: '1', items: [{ key: k, text: `Moon list ${k} of 2099-02-02`, said: { id: 'x', verdict: 'weak', reasons: [], right: 5, doubt: '', why: `weak ${k}` } }] });
      for (const [k, model] of [['a', 'claude-moon'], ['b', 'gpt-moon']] as const) await db.sql`INSERT INTO harness.day_readings (game, status, model, made, seen, finished_at) VALUES ('tenable', 'done', ${model}, ${db.sql.json([said(k)])}, '', now())`;
      await round();
      await round();
      expect(await reads()).toMatchObject([{ state: 'second' }]);
      expect((await jobs()).map((j) => [j.input.not_by, j.input.items.map((i) => i.text)])).toEqual([['claude-moon', ['Moon list a of 2099-02-02']]]);
      await answer('gpt-sun', ['2099-02-02'], 'day-judge-second');
      expect((await jobs()).map((j) => [j.input.not_by, j.input.items.map((i) => i.text)])).toEqual([['gpt-moon', ['Moon list b of 2099-02-02']]]);
      await answer('claude-sun', [], 'day-judge-second');
      expect(await reads()).toMatchObject([{ state: 'person', note: 'Both readers call it weak: weak a / gpt-sun says so' }]);
      expect(await db.sql`SELECT count(*)::int AS n FROM harness.day_readings WHERE starts_with(game, 'look:')`).toEqual([{ n: 2 }]);
    } finally { top10.items = async (_tx, rows) => rows.map((r) => [{ key: `list ${r.day}`, text: `Moon list of ${r.day}` }]); }
  });

  it('gives a day that was changed while it was being read no word about what it was before', async () => {
    await db.sql`DELETE FROM tenable_days WHERE day > '2099-02-03'`;
    await round();
    // The same list by its key, and even the same words: it is another version.
    await db.sql`UPDATE tenable_days SET content_version = 2 WHERE day = '2099-02-02'`;
    await db.sql`UPDATE harness.day_reads SET parts = jsonb_set(parts, '{0,night}', '"2099-02-01"')`;
    await answer('claude-moon', ['2099-02-02', '2099-02-03']);
    expect(await db.sql`SELECT day::text AS day, content_version::int AS v, state FROM harness.day_reads WHERE game = 'look/tenable' ORDER BY day`).toEqual([{ day: '2099-02-02', v: 2, state: 'second' }, { day: '2099-02-03', v: 1, state: 'second' }]);
    // The second is asked about both. Then the 3rd says something else: what he answers of the old one counts for nothing.
    await db.sql`UPDATE tenable_days SET content_version = 2 WHERE day = '2099-02-03'`;
    await answer('gpt-moon', ['2099-02-02', '2099-02-03'], 'day-judge-second', new Date('2099-02-02T05:00:00Z'));
    expect((await reads()).map((r) => r.state)).toEqual(['late', 'second']);
    expect(await looksWeak('tenable', ['2099-02-03'])).toEqual(new Set());
    expect(await db.sql`SELECT 1 FROM harness.events WHERE type = 'day_judge' AND message LIKE '%2099-02-03%'`).toHaveLength(0);
  });

  it('comes after new days, and all games share the calls of a day, a third of them kept for the second reader', async () => {
    await round();
    expect((await jobs())[0]).toMatchObject({ priority: 6, input: { stored: true } });
    await db.sql`DELETE FROM harness.jobs`; await db.sql`DELETE FROM harness.day_readings`;
    await db.sql`INSERT INTO harness.day_readings (game, status, made, seen, finished_at) SELECT 'look:conexiones', 'done', '[]', '', now() FROM generate_series(1, 8)`;
    await round();
    expect(await jobs()).toEqual([]);
    await db.sql`UPDATE harness.policies SET value = '13' WHERE key = 'days.stored.per_day'`;
    await round();
    expect(await jobs()).toEqual([]);
    await db.sql`UPDATE harness.policies SET value = '14' WHERE key = 'days.stored.per_day'`;
    await round();
    expect(await jobs()).toHaveLength(1);
    await db.sql`UPDATE harness.policies SET value = '12' WHERE key = 'days.stored.per_day'`;
    await answer('claude-moon', ['2099-02-02']);
    // Nine calls are gone: none is left for the first reader, three for the second.
    expect((await jobs()).map((j) => j.agent_slug)).toEqual(['day-judge-second']);
  });

  it('closes a reading nobody took for a day, and nobody rests for it', async () => {
    await round();
    await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours'`;
    await round();
    expect(await jobs()).toHaveLength(1);
    expect(await db.sql`SELECT status, error FROM harness.day_readings ORDER BY created_at`).toEqual([{ status: 'failed', error: 'of no use any more' }, { status: 'reading', error: null }]);
  });

  it('asks nothing more about a day that players have', async () => {
    await round();
    const open = new Date('2099-02-03T04:00:00Z');
    await round(open);
    expect((await reads()).slice(0, 3).map((r) => r.state)).toEqual(['late', 'late', 'reading']);
    await answer('claude-moon', ['2099-02-02', '2099-02-04'], 'day-judge', open);
    expect((await reads()).slice(0, 3).map((r) => r.state)).toEqual(['late', 'late', 'second']);
    expect((await jobs()).flatMap((j) => j.input.items.map((i) => i.id))).toEqual(expect.not.arrayContaining(['2099-02-02:0', '2099-02-03:0']));
  });
});

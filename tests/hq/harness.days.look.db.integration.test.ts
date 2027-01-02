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
const { ladders, lookRound, LOOKED } = await import('../../src/modules/harness/harness.days.look.js');

// Two in the morning in Georgia.
const NIGHT = new Date('2099-02-01T22:00:00Z');

describe.skipIf(!url)('days stored before the judge, read and only looked at', { timeout: 60_000 }, () => {
  // Invented lists: what is read of them is not the point here.
  const top10 = LOOKED.find((g) => g.game === 'tenable')!;
  const items = top10.items;
  const round = (now = NIGHT) => db.sql.begin((t) => lookRound(t as never, now));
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

  it('takes the soonest days that are still to come, once a night and never a day that is read', async () => {
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = ${top10.policy}`;
    await round();
    expect(await reads()).toEqual([]);
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = ${top10.policy}`;
    await round();
    await round();
    expect((await reads()).map((r) => r.day)).toEqual(['2099-02-02', '2099-02-03', '2099-02-04', '2099-02-05']);
    expect((await jobs())[0]!.input).toMatchObject({ game: 'tenable', items: [{ id: '2099-02-02:0' }, { id: '2099-02-03:0' }, { id: '2099-02-04:0' }, { id: '2099-02-05:0' }] });
    await round(new Date('2099-02-02T22:00:00Z'));
    expect((await reads()).map((r) => r.day)).toContain('2099-02-07');
  });

  it('asks an AI of another maker about a weak one, waits for him however long, and writes down what both call weak', async () => {
    await round();
    await answer('claude-moon', ['2099-02-02', '2099-02-03']);
    expect((await reads()).map((r) => r.state)).toEqual(['second', 'second', 'good', 'good']);
    const second = (await jobs()).find((j) => j.agent_slug === 'day-judge-second')!;
    expect(second.input).toMatchObject({ not_by: 'claude-moon', items: [{ text: 'Moon list of 2099-02-02' }, { text: 'Moon list of 2099-02-03' }] });
    // Held back for days by its maker's week: it stays asked, nothing is given up and nothing asked twice.
    await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '5 days' WHERE status = 'reading'`;
    await round();
    expect((await jobs()).filter((j) => j.agent_slug === 'day-judge-second')).toHaveLength(1);
    expect((await reads()).map((r) => r.state)).toEqual(['second', 'second', 'good', 'good']);
    await answer('gpt-moon', ['2099-02-02'], 'day-judge-second');
    expect(await reads()).toMatchObject([{ day: '2099-02-02', state: 'person', note: 'list 2099-02-02: claude-moon says so / gpt-moon says so' }, { state: 'good' }, { state: 'good' }, { state: 'good' }]);
    expect(await db.sql`SELECT list FROM tenable_days WHERE day = '2099-02-02'`).toEqual([{ list: {} }]);
  });

  it('gives each footballer of a Who Am I? day as one ladder, the clues in their order', () => {
    const round = (name: string) => ({ difficulty: 'easy', answer: { display: { en: name } }, clues: [{ text: { en: 'I was born on the Moon' } }, { text: { en: 'I played for Moon Club' } }] });
    expect(ladders([round('Zed Quill'), round('Ada Moon')])).toEqual([
      { key: 'Zed Quill', text: '[easy] Zed Quill: (1) I was born on the Moon (2) I played for Moon Club' },
      { key: 'Ada Moon', text: '[easy] Ada Moon: (1) I was born on the Moon (2) I played for Moon Club' },
    ]);
  });

  it('does not count a word of the same maker as the first, and leaves a day unread after three calls', async () => {
    await round();
    await answer('claude-moon', ['2099-02-02']);
    for (let i = 0; i < 3; i += 1) await answer('claude-sun', ['2099-02-02'], 'day-judge-second');
    expect((await reads())[0]).toMatchObject({ state: 'unread', note: 'No word that counts after 3 calls' });
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with every migration applied: WISHES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_wishes */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return {
    sql: connect(process.env.WISHES_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', {
      max: 4,
      onnotice: () => undefined,
      connection: { session_replication_role: 'replica' } as never,
    }),
  };
});
const { member } = vi.hoisted(() => ({ member: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
  withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never),
}));
vi.mock('../../src/modules/hq/index.js', () => ({ hqService: { actingMember: member } }));
const url = process.env.WISHES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { readGridBoards, disableGrid } = await import('../../src/modules/harness/harness.grid-reader.js');
afterAll(async () => db.sql.end());

describe.skipIf(!url)('whole boards', () => {
  it('checks all nine crossings, requires a different second maker and protects the last 31 playable boards', async () => {
    const release = randomUUID();
    const now = new Date('2099-02-01T09:00:00Z');
    const round = () => db.sql.begin((t) => readGridBoards(t as never, now));
    await db.sql`INSERT INTO harness.worker_skills(skill) VALUES ('day_judge:grid-daily')`;
    await db.sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${release}, 7,'published',1,1,${'invented'.repeat(5)},'test',now(),now())`;
    const ids = Array.from({ length: 6 }, () => randomUUID());
    for (const id of ids)
      await db.sql`INSERT INTO football_grid_criteria (id,release_id,criterion_key,family,subtype,label_en,label_ka,difficulty,familiarity_score)
      VALUES (${id},${release},${id},'club','senior-club-appearance',${'Invented ' + id},'Invented','easy',50)`;
    const boards =
      await db.sql`INSERT INTO football_grid_boards (release_id,version,row_criteria,column_criteria,difficulty,familiarity_score,canonical_checksum,approved_by,published_at,theme)
      SELECT ${release},1,${ids.slice(0, 3)}::uuid[],${ids.slice(3)}::uuid[],'easy',50,md5(i::text)||md5(i::text),'test',now(),'european' FROM generate_series(1,33) i RETURNING id`;
    await db.sql`INSERT INTO grid_daily_days(day,number,content_version,board) VALUES ('2099-02-03',10,1,${db.sql.json({ boardId: boards[0]!.id })})`;
    await round();
    expect(await db.sql`SELECT FROM harness.day_reads WHERE game='grid-daily/'`).toHaveLength(0);
    await db.sql`UPDATE harness.policies SET value='true' WHERE key='days.grid-daily.judge'`;
    await round();
    const jobs = () => db.sql`SELECT input FROM harness.jobs WHERE kind='day_judge' AND status='queued'`;
    const input = (await jobs())[0]!.input;
    expect(input.items[0].text.split('×')).toHaveLength(10);
    const answer = async (model: string, verdict = 'weak') => {
      await db.sql`UPDATE harness.day_readings SET answer=${db.sql.json([{ id: input.items[0].id, verdict, why: 'overlap', doubt: '', right: 20, reasons: ['overlap'] }])},model=${model} WHERE game='grid-daily/boards' AND status='reading'`;
      await round();
    };
    await answer('claude-first');
    expect((await jobs())[0]!.input.not_by).toBe('claude-first');
    await answer('claude-again');
    const state = async () => (await db.sql`SELECT state FROM harness.day_reads WHERE game='grid-daily/'`)[0]?.state;
    expect(await state()).toBe('second');
    await answer('gpt-second');
    expect(await state()).toBe('again');
    expect(await db.sql`SELECT FROM harness.replaced_days`).toHaveLength(0);
    const disable = (i: number) => db.sql.begin((t) => disableGrid(t as never, boards[i]!.id));
    expect(await disable(1)).toBeTruthy();
    expect(await disable(2)).toBeNull();
    await db.sql`INSERT INTO football_grid_board_difficulty(board_id,answers,correct,predicted_rate,score,weakest_cell_index,weakest_cell_rate,basis,suggested,verdict,cells)
      VALUES (${boards[3]!.id},0,0,0.8,0.8,0,0.5,'predicted','easy','keep','[]')`;
    await db.sql`UPDATE harness.policies SET value='true' WHERE key='days.readers.replace'`;
    await round();
    await round();
    await answer('gpt-first', 'good');
    expect((await db.sql`SELECT board FROM grid_daily_days WHERE number=10`)[0]!.board).toMatchObject({ boardId: boards[3]!.id, reserved: expect.any(String) });
    expect(await db.sql`SELECT FROM harness.replaced_days`).toHaveLength(1);
    const nightly = () => db.sql.begin((t) => readGridBoards(t as never, new Date('2099-02-01T21:00Z')));
    await nightly();
    await nightly();
    expect(await db.sql`SELECT FROM harness.day_reads WHERE starts_with(game,'grid-online/')`).toHaveLength(4);
  });
});

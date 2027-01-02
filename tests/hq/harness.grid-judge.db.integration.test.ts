import { randomUUID } from 'node:crypto';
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
const { judgeGrids, disableGrid, CALLS_A_BOARD } = await import('../../src/modules/harness/harness.grid-judge.js');
const { readerNotes } = await import('../../src/modules/harness/harness.days.readers.js');
const { scriptDays } = await import('../../src/modules/harness/harness.evidence.js');

// Noon in Georgia; and ten at night UTC, two in the morning there.
const NOON = new Date('2099-02-01T08:00:00Z');
const NIGHT = new Date('2099-02-01T22:00:00Z');

describe.skipIf(!url)('whole Tic Tac Toe boards, read by two makers', { timeout: 60_000 }, () => {
  const release = randomUUID(), version = randomUUID();
  const clues = Array.from({ length: 6 }, (_, i) => ({ id: randomUUID(), definition: randomUUID(), label: `Moon Club ${i}` }));
  // By fame under either id, then by value, then by prime rating, then by name. The answer set's own rank says the opposite.
  const men = [
    { name: 'Abel Nobody' }, { name: 'Bo Nobody' }, { name: 'Cy Prime', prime: 90 }, { name: 'Di Dear', peak: 9_000_000 },
    { name: 'Ed Known', wd: 'Q-moon-1', fame: 30, peak: 5 }, { name: 'Fay Known', fame: 30, peak: 70 }, { name: 'Zed Star', wd: 'Q-moon-2', fame: 80 },
  ].map((m, i) => ({ wd: null, fame: null, peak: null, prime: null, ...m, id: randomUUID(), rank: -i }));
  let boards: string[] = [];
  const round = (now = NOON) => db.sql.begin((t) => judgeGrids(t as never, now));
  const turn = (key: string, on: boolean) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(on)} WHERE key = ${key}`;
  const day = (date: string, board: string) => db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES (${date}, ${Number(date.slice(-2))}, 1, ${db.sql.json({ boardId: board, checksum: board })})`;
  type Job = { agent_slug: string; input: { reading: string; not_by?: string; items: Array<{ id: string; text: string }> } };
  const jobs = () => db.sql<Job[]>`SELECT agent_slug, input FROM harness.jobs WHERE kind = 'day_judge' AND status = 'queued' AND EXISTS (SELECT 1 FROM harness.day_readings r WHERE r.id::text = input->>'reading' AND r.status = 'reading') ORDER BY created_at`;
  const reads = () => db.sql<Array<{ state: string; note: string; parts: Array<{ id: string; edition: string; calls: number }> }>>`SELECT state, note, parts FROM harness.day_reads WHERE starts_with(game, 'grid-board/') ORDER BY game`;
  async function answer(model: string, verdict: 'good' | 'weak', now = NOON) {
    const [job] = await jobs();
    const said = job!.input.items.map((i) => ({ id: i.id, verdict, why: `${model} says so`, doubt: '', right: 20, reasons: verdict === 'weak' ? ['overlap'] : [] }));
    await db.sql`UPDATE harness.day_readings SET answer = ${db.sql.json(said)}, model = ${model} WHERE id = ${job!.input.reading}`;
    await round(now);
  }

  beforeAll(async () => {
    await db.sql`INSERT INTO harness.worker_skills (skill) VALUES ('day_judge:grid-daily') ON CONFLICT (skill) DO UPDATE SET seen_at = now()`;
    await db.sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${release}, 7, 'published', 1, 1, ${'invented'.repeat(5)}, 'test', now(), now())`;
    await db.sql`INSERT INTO football_grid_judge_versions (id, label, status, ready_at, activated_at) VALUES (${version}, 'moon', 'active', now(), now())`;
    for (const c of clues) {
      await db.sql`INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, difficulty, familiarity_score) VALUES (${c.id}, ${release}, ${c.id}, 'club', 'senior-club-appearance', ${c.label}, 'Moon', 'easy', 50)`;
      await db.sql`INSERT INTO football_grid_criterion_bindings (judge_version_id, criterion_id, definition_id, status, reason) VALUES (${version}, ${c.id}, ${c.definition}, 'bound', 'test')`;
      for (const m of men) await db.sql`INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref) VALUES (${version}, ${c.definition}, ${m.id}, 'm:moon')`;
    }
    await db.sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES ('moon', ${'a'.repeat(64)}, 1, 3)`;
    for (const m of men) {
      await db.sql`INSERT INTO football_players (id, name, wikidata_id, transfermarkt_id, peak_value_eur, auction_prime_rating, data_quality_status) VALUES (${m.id}, ${m.name}, ${m.wd}, ${m.id.slice(0, 8)}, ${m.peak}, ${m.prime}, 'usable')`;
      if (m.fame) await db.sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) VALUES ('moon', ${m.wd ? `wd:${m.wd}` : m.id}, ${m.name}, ${m.name.toLowerCase()}, ${m.fame}, '{}')`;
    }
    for (const m of men) await db.sql`INSERT INTO football_grid_judge_players (judge_version_id, football_player_id, name_en, name_ka, rank_score) VALUES (${version}, ${m.id}, ${m.name}, 'Moon', ${m.rank})`;
  });
  beforeEach(async () => {
    for (const t of ['harness.jobs', 'harness.day_readings', 'harness.day_reads', 'harness.replaced_days', 'football_grid_content_quarantines', 'grid_daily_days', 'football_grid_board_certifications', 'football_grid_board_difficulty', 'football_grid_boards']) await db.sql.unsafe(`DELETE FROM ${t}`);
    const ids = clues.map((c) => c.id);
    boards = (await db.sql<Array<{ id: string }>>`
      INSERT INTO football_grid_boards (release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
      SELECT ${release}, 1, ${ids.slice(0, 3)}::uuid[], ${ids.slice(3)}::uuid[], 'easy', 50, md5(i::text) || md5(i::text), 'test', now(), 'european' FROM generate_series(1, 33) i RETURNING id`).map((b) => b.id);
    await db.sql`INSERT INTO football_grid_board_certifications (judge_version_id, board_id, status, metrics) SELECT ${version}, id, 'certified', '{}' FROM football_grid_boards`;
    await turn('days.grid-daily.judge', true);
    await turn('days.grid-daily.judge.acts', false);
  });
  afterAll(async () => db.sql.end());

  it('does nothing while it is off', async () => {
    await turn('days.grid-daily.judge', false);
    await day('2099-02-03', boards[0]!);
    await round();
    expect(await reads()).toEqual([]);
  });

  it('gives the judge all nine squares with a few names, from the day after tomorrow on', async () => {
    await day('2099-02-02', boards[0]!);
    await day('2099-02-03', boards[1]!);
    await round();
    const [job] = await jobs();
    expect(job!.input.items).toHaveLength(1);
    const squares = job!.input.items[0]!.text.split(' | ').slice(3);
    expect(squares).toHaveLength(9);
    expect(squares[1]).toBe('Moon Club 0 × Moon Club 4: 7 count, best known Zed Star, Fay Known, Ed Known');
  });

  it('reaches every coming board, however many there are, not only the first few', async () => {
    for (const [i, board] of boards.slice(0, 11).entries()) await day(`2099-02-${String(i + 3).padStart(2, '0')}`, board);
    for (let i = 0; i < 3; i++) await round();
    while ((await jobs()).length) await answer('claude-first', 'good');
    expect((await reads()).map((r) => [r.state, r.parts[0]!.edition])).toEqual(Array.from({ length: 11 }, () => ['good', 'World daily']));
  });

  it('is shown to HQ with its day: on the day’s page and in the table of proof', async () => {
    const note = async () => (await readerNotes('grid-daily', '2099-02-03')).get(0);
    await day('2099-02-03', boards[0]!);
    expect(await note()).toBe('Not read yet.');
    await round();
    expect(await note()).toBe('Waits to be read.');
    await answer('claude-first', 'weak');
    expect(await note()).toBe('Waits for the second reader. Day Judge: weak. claude-first says so');
    await answer('gpt-second', 'good');
    expect(await note()).toBe('Day Judge: weak. claude-first says so Second reader: good. gpt-second says so');
    // Yesterday's day, read before it opened.
    await db.sql`UPDATE grid_daily_days SET day = (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date - 1`;
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '5 days'`;
    expect((await scriptDays() as Array<Record<string, unknown>>).filter((r) => r.game === 'grid-daily')).toMatchObject([{ judge_before_open: true, second_before_open: true }]);
  });

  it('breaks ties by value, then by prime rating, then by name', async () => {
    await day('2099-02-03', boards[0]!);
    const stars = men.filter((m) => m.fame).map((m) => m.id);
    const text = async () => { await db.sql`DELETE FROM harness.jobs`; await db.sql`DELETE FROM harness.day_readings`; await db.sql`DELETE FROM harness.day_reads`; await round(); return (await jobs())[0]!.input.items[0]!.text; };
    await db.sql`DELETE FROM football_grid_criterion_players WHERE football_player_id = ANY(${stars}::uuid[])`;
    try {
      expect(await text()).toContain('4 count, best known Di Dear, Cy Prime, Abel Nobody');
    } finally {
      for (const c of clues) for (const id of stars) await db.sql`INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref) VALUES (${version}, ${c.definition}, ${id}, 'm:moon')`;
    }
  });

  it('takes the share of a square by its number, and no board that is not bound to the answers in use', async () => {
    await day('2099-02-03', boards[0]!);
    const cells = [{ cell: 8, rate: 0.1 }, { cell: 1, rate: 0.82 }];
    await db.sql`INSERT INTO football_grid_board_difficulty (board_id, answers, correct, predicted_rate, score, weakest_cell_index, weakest_cell_rate, basis, suggested, verdict, cells) VALUES (${boards[0]!}, 0, 0, 0.8, 0.8, 0, 0.5, 'predicted', 'easy', 'keep', ${db.sql.json(cells)})`;
    await db.sql`UPDATE football_grid_judge_versions SET status = 'ready' WHERE id = ${version}`;
    await round();
    expect(await reads()).toEqual([]);
    await db.sql`UPDATE football_grid_judge_versions SET status = 'active' WHERE id = ${version}`;
    await round();
    const squares = (await jobs())[0]!.input.items[0]!.text.split(' | ').slice(3);
    expect([squares[0]!.includes('solved'), squares[1]!.endsWith('solved 82%'), squares[8]!.endsWith('solved 10%')]).toEqual([false, true, true]);
  });

  it('only looks: what both makers call bad is written down, and no day and no board changes', async () => {
    await day('2099-02-03', boards[0]!);
    await round();
    await answer('claude-first', 'weak');
    expect((await jobs())[0]).toMatchObject({ agent_slug: 'day-judge-second', input: { not_by: 'claude-first' } });
    // The same maker again does not count.
    await answer('claude-again', 'weak');
    expect((await reads())[0]!.state).toBe('second');
    await answer('gpt-second', 'weak');
    expect((await reads())[0]).toMatchObject({ state: 'person', note: expect.stringContaining('Nothing was changed') });
    // Nor at night, for the online ones.
    await round(NIGHT);
    expect((await jobs())[0]!.input.items).toHaveLength(4);
    await answer('claude-first', 'weak', NIGHT);
    await answer('gpt-second', 'weak', NIGHT);
    expect((await reads()).filter((r) => r.state === 'person')).toHaveLength(5);
    expect(await db.sql`SELECT 1 FROM football_grid_content_quarantines`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM harness.replaced_days`).toHaveLength(0);
    expect((await db.sql`SELECT board FROM grid_daily_days`)[0]!.board.boardId).toBe(boards[0]);
  });

  it('judges no board twice, also not as another day, in a newer version of its day or under a newer id', async () => {
    await day('2099-02-03', boards[0]!);
    await round();
    await answer('claude-first', 'good');
    await db.sql`UPDATE grid_daily_days SET content_version = 2, day = '2099-02-09'`;
    const [copy] = await db.sql<Array<{ id: string }>>`
      INSERT INTO football_grid_boards (release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
      SELECT gen_random_uuid(), 1, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, 'test', now(), theme FROM football_grid_boards WHERE id = ${boards[0]!} RETURNING id`;
    await day('2099-02-10', copy!.id);
    await round();
    expect(await jobs()).toHaveLength(0);
    expect(await reads()).toMatchObject([{ state: 'good', parts: [{ calls: 1 }] }]);
  });

  it('stops asking for a board after a few calls without a word that counts', async () => {
    await day('2099-02-03', boards[0]!);
    await round();
    for (let i = 0; i < CALLS_A_BOARD; i += 1) await answer('other-model', 'weak');
    expect(await jobs()).toHaveLength(0);
    expect(await reads()).toMatchObject([{ state: 'person', note: expect.stringContaining(`after ${CALLS_A_BOARD} calls`), parts: [{ calls: CALLS_A_BOARD }] }]);
  });

  it('with the second switch on takes an online board out of play, never a daily one, and keeps 31 of a kind', async () => {
    await turn('days.grid-daily.judge.acts', true);
    await day('2099-02-03', boards[0]!);
    await round();
    await answer('claude-first', 'weak');
    await answer('gpt-second', 'weak');
    expect((await db.sql`SELECT board FROM grid_daily_days`)[0]!.board.boardId).toBe(boards[0]);
    expect(await db.sql`SELECT 1 FROM football_grid_content_quarantines`).toHaveLength(0);
    // 32 are left online: one may go.
    await round(NIGHT);
    await answer('claude-first', 'weak', NIGHT);
    await answer('gpt-second', 'weak', NIGHT);
    const off = await db.sql`SELECT board_id, action, actor FROM football_grid_content_quarantines`;
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ action: 'disable', actor: 'Day Judge' });
    expect((await reads()).filter((r) => r.note.includes('Left in play'))).toHaveLength(3);
    // Switched on again by a person: it stays on.
    await db.sql`INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor) VALUES (${release}, ${off[0]!.board_id}, 'enable', 'fine', 'Test')`;
    expect(await db.sql.begin((tx: postgres.TransactionSql) => disableGrid(tx as never, off[0]!.board_id))).toBeNull();
  });
});

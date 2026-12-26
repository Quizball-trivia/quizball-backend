import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Refused answers in HQ, on real Postgres.
 *   REFUSED_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_refusals   (a database with every migration)
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.REFUSED_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { hqService } = await import('../../src/modules/hq/hq.service.js');
const { refusedAnswers, refusedReportSchema } = await import('../../src/modules/harness/harness.refused.js');

const ID = (n: number) => n.toString(16).padStart(16, '0');
const answer = (n: number, more: Record<string, unknown> = {}) => ({
  id: ID(n), game: 'pebble-toss', question: 'Mossford × Fernland', answer: `Ollo Brindle ${n}`, players: 1, verdict: 'right', reason: 'Two sources', cause: 'Missing from the list', action: 'Add him', state: 'ready', ...more,
});
const day = (d: string, answers: unknown[] = [], games: unknown[] = [{ game: 'pebble-toss', refused: 100, judged: 90, right: 5, unsure: 10, spentCents: 1.25 }]) => ({ day: d, games, answers });
const send = (report: unknown) => refusedAnswers.receive(refusedReportSchema.parse(report));
const only = async (n: number) => (await refusedAnswers.list()).answers.find((a) => a.id === ID(n))!;

describe.skipIf(!url)('refused answers in HQ on real Postgres', () => {
  beforeAll(async () => {
    vi.spyOn(hqService, 'actingMember').mockResolvedValue({ name: 'Test Person' } as never);
  });
  beforeEach(async () => { await db.sql`TRUNCATE harness.refused_days, harness.refused_answers, harness.refused_checks`; });
  afterAll(async () => { await db.sql.end(); });

  it('is empty before the first report, and closed to everyone but the server', async () => {
    expect(await refusedAnswers.list()).toEqual({ days: [], answers: [], causes: [], checks: [], totals: { refused: 0, judged: 0, right: 0, unsure: 0, spentCents: 0, open: 0, openByGame: {}, states: { found: 0, ready: 0, added: 0, held: 0, rejected: 0 } } });
    const rls = await db.sql<Array<{ relrowsecurity: boolean }>>`SELECT relrowsecurity FROM pg_class WHERE oid IN ('harness.refused_days'::regclass, 'harness.refused_answers'::regclass)`;
    expect(rls.map((r) => r.relrowsecurity)).toEqual([true, true]);
  });

  it('takes a day, and the same day again changes nothing', async () => {
    const report = day('2030-01-02', [answer(1), answer(2, { verdict: 'unsure', state: 'held' })]);
    await send(report);
    const first = await refusedAnswers.list();
    await send(report);
    expect(await refusedAnswers.list()).toEqual(first);
    expect(first.days).toEqual([{ day: '2030-01-02', game: 'pebble-toss', refused: 100, judged: 90, right: 5, unsure: 10, spentCents: 1.25, different: null, fixed: null, open: null, unclear: null, sampled: null, sampleRight: null, readOnce: null, readTwice: null, notRead: '' }]);
    expect(first.totals).toMatchObject({ refused: 100, right: 5, spentCents: 1.25, open: 1, states: { ready: 1, held: 1 } });
    expect(first.answers[0]).toMatchObject({ id: ID(1), day: '2030-01-02', question: 'Mossford × Fernland', state: 'ready', stateBy: null });
  });

  it('says what is fixed, still open and found at random, which games were not read, and how the checking itself did', async () => {
    const checks = { wrongMen: 1200, wrongMenIn: 1, tests: 800, testsBroken: 2, skipped: 100, skippedRight: 0, late: 3 };
    const sample = { days: 7, read: 420, wrong: { share: 3.9, low: 2.4, high: 5.4 }, open: { share: 2.6, low: 1.5, high: 3.6 } };
    const notCollected = [{ game: 'fern-show', why: 'Judged live by its own readers.' }];
    const loaded = (state: string, answer = 'Olo Brindl') => ({ answer, means: 'Ollo Brindle', game: 'pebble-toss', state, why: state === 'undone' ? 'It let in Pim Dovarel.' : '' });
    const loads = { on: true, spellings: 1, facts: 1, undone: 1, waiting: 4, note: '', items: [loaded('undone'), loaded('in', 'Olo Brindle'), loaded('in', 'Ollo Brindel'), loaded('left out', 'O Brindle')] };
    const full = { game: 'pebble-toss', refused: 100, judged: 90, right: 5, unsure: 10, spentCents: 0, different: 80, fixed: 3, open: 2, unclear: 4, sampled: 30, sampleRight: 1, readOnce: 40, readTwice: 30 };
    const unread = { game: 'moss-run', refused: 40, judged: 0, right: 0, unsure: 0, spentCents: 0, notRead: 'The game keeps no typed text.' };
    await refusedAnswers.receive(refusedReportSchema.parse({ ...day('2030-01-02', [answer(1, { owner: 'Spelling list' }), answer(2, { state: 'added' }), answer(3, { state: 'held' }), answer(4, { game: 'moss-run', state: 'found' })], [full, unread]), checks, sample, notCollected, loads }));
    const said = await refusedAnswers.list();
    expect(said.days).toEqual([{ day: '2030-01-02', ...full, notRead: '' }, expect.objectContaining({ game: 'moss-run', different: null, notRead: 'The game keeps no typed text.' })]);
    expect(said.checks).toEqual([{ day: '2030-01-02', ...checks, sample, notCollected, loads }]);
    expect(said.totals).toMatchObject({ open: 3, openByGame: { 'pebble-toss': 2, 'moss-run': 1 } });
    expect(refusedReportSchema.safeParse({ ...day('2030-01-02'), sample }).success).toBe(false);
    expect(refusedReportSchema.safeParse({ ...day('2030-01-02'), loads }).success).toBe(false);
    expect(refusedReportSchema.safeParse(day('2030-01-02', [], [{ ...full, readTwice: 60 }])).success).toBe(false);
    expect((await only(1)).owner).toBe('Spelling list');
    // The next report of the same day replaces the line, and one without checks keeps them.
    await send(day('2030-01-02', [], [{ ...full, fixed: 5, open: 0 }]));
    const later = await refusedAnswers.list();
    expect(later.days).toEqual([expect.objectContaining({ fixed: 5, open: 0 })]);
    expect(later.checks).toHaveLength(1);
    // One that has the other checks and not what the night put in keeps that record.
    await refusedAnswers.receive(refusedReportSchema.parse({ ...day('2030-01-02', [], [full]), checks: { ...checks, late: 9 } }));
    expect((await refusedAnswers.list()).checks).toEqual([expect.objectContaining({ late: 9, loads })]);
    const takes = (change: object) => refusedReportSchema.safeParse({ ...day('2030-01-02'), checks, loads: { ...loads, ...change } }).success;
    const hundred = Array.from({ length: 100 }, () => loaded('in'));
    expect(takes({ spellings: 60, facts: 40, undone: 0, items: hundred })).toBe(true);
    expect(takes({ spellings: 60, facts: 41, undone: 0, items: [...hundred, loaded('in')] })).toBe(false);
    // The answers must add up to the totals.
    expect(takes({ spellings: 0, facts: 0, undone: 0, items: hundred })).toBe(false);
    expect(takes({ undone: 0 })).toBe(false);
    expect(takes({ items: [] })).toBe(false);
  });

  it('drops a game a corrected day no longer has, and leaves other days alone', async () => {
    const game = (id: string) => ({ game: id, refused: 1, judged: 1, right: 0, unsure: 0, spentCents: 0 });
    await send(day('2030-01-01', [], [game('moss-run')]));
    await send(day('2030-01-02', [], [game('pebble-toss'), game('moss-run')]));
    await send(day('2030-01-02', [], [game('pebble-toss')]));
    expect((await refusedAnswers.list()).days.map((d) => [d.day, d.game])).toEqual([['2030-01-02', 'pebble-toss'], ['2030-01-01', 'moss-run']]);
  });

  it('keeps one row per answer: a newer day replaces it, an older one does not', async () => {
    await send(day('2030-01-02', [answer(1, { players: 3 })]));
    await send(day('2030-01-03', [answer(1, { players: 5, state: 'added' })]));
    await send(day('2030-01-01', [answer(1, { players: 1, state: 'held' })]));
    expect(await only(1)).toMatchObject({ day: '2030-01-03', players: 5, state: 'added' });
  });

  it('keeps what a person decided and tells the check, until the game accepts the answer', async () => {
    await send(day('2030-01-02', [answer(1), answer(2, { verdict: 'unsure', state: 'held' })]));
    expect(await refusedAnswers.decide(ID(1), { state: 'held' }, randomUUID())).toMatchObject({ state: 'held', stateBy: 'Test Person' });
    expect((await refusedAnswers.decide(ID(2), { state: 'ready' }, randomUUID())).state).toBe('ready');
    const again = await send(day('2030-01-03', [answer(1), answer(2, { verdict: 'unsure', state: 'held' }), answer(3)]));
    expect(again.decided.sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: ID(1), state: 'held' }, { id: ID(2), state: 'ready' }]);
    // Also when the report has nothing new to say of them.
    expect((await send(day('2030-01-09'))).decided).toHaveLength(2);
    expect([(await only(1)).state, (await only(2)).state, (await only(3)).state]).toEqual(['held', 'ready', 'ready']);
    await send(day('2030-01-04', [answer(1, { state: 'added' })]));
    expect((await only(1)).state).toBe('added');
    await send(day('2030-01-05', [answer(1)]));
    expect((await only(1)).state).toBe('added');
    // A new doubt about it does not leave an accepted answer that is not right.
    await send(day('2030-01-06', [answer(1, { verdict: 'unsure', state: 'held' })]));
    expect(await only(1)).toMatchObject({ state: 'added', verdict: 'right' });
    // Found wrong, it says so: the game accepts it, and somebody has to take it out.
    await send(day('2030-01-07', [answer(1, { verdict: 'wrong', state: 'rejected' })]));
    expect(await only(1)).toMatchObject({ state: 'added', verdict: 'wrong' });
  });

  it('opens a fixed answer again when the game is seen to refuse it, and a person\'s decision is still there', async () => {
    const again = (n: number) => answer(n, { state: 'found', refusedNow: true });
    await send(day('2030-01-02', [answer(1, { state: 'found' }), answer(2, { state: 'found' })]));
    await refusedAnswers.decide(ID(2), { state: 'held' }, randomUUID());
    await send(day('2030-01-03', [answer(1, { state: 'added' }), answer(2, { state: 'added' })]));
    expect((await refusedAnswers.list()).totals).toMatchObject({ open: 0, states: { added: 2 } });
    // The older check, which plays nothing, does not open it.
    await send(day('2030-01-04', [answer(1, { state: 'found' })]));
    expect((await only(1)).state).toBe('added');
    await send(day('2030-01-04', [again(1), again(2)]));
    expect(await only(1)).toMatchObject({ state: 'found', verdict: 'right', stateBy: null });
    expect(await only(2)).toMatchObject({ state: 'held', stateBy: 'Test Person' });
    expect((await refusedAnswers.list()).totals.open).toBe(2);
    await send(day('2030-01-05', [answer(1, { state: 'added' }), answer(2, { state: 'added' })]));
    expect((await refusedAnswers.list()).totals).toMatchObject({ open: 0, states: { added: 2 } });
    expect(refusedReportSchema.safeParse(day('2030-01-05', [answer(1, { state: 'added', refusedNow: true })])).success).toBe(false);
  });

  it('refuses a decision on an answer that is wrong, already added, or not there', async () => {
    await send(day('2030-01-02', [answer(1, { verdict: 'wrong', state: 'rejected' }), answer(2, { state: 'added' })]));
    await expect(refusedAnswers.decide(ID(1), { state: 'ready' }, randomUUID())).rejects.toThrow(/found wrong/);
    await expect(refusedAnswers.decide(ID(2), { state: 'held' }, randomUUID())).rejects.toThrow(/already/);
    await expect(refusedAnswers.decide(ID(9), { state: 'held' }, randomUUID())).rejects.toThrow(/not found/i);
  });

  it('filters by game and verdict, newest first, at most 400 of each state', async () => {
    const games = ['pebble-toss', 'moss-run'].map((game) => ({ game, refused: 500, judged: 500, right: 400, unsure: 0, spentCents: 0 }));
    await send(day('2030-01-01', [answer(9000, { game: 'moss-run', verdict: 'wrong', state: 'rejected' })], games));
    await send(day('2030-01-02', Array.from({ length: 390 }, (_, i) => answer(i + 1, { players: i + 1 })), games));
    await send(day('2030-01-03', Array.from({ length: 30 }, (_, i) => answer(i + 1000, { players: 5000 - i })), games));
    const all = await refusedAnswers.list();
    expect(all.answers).toHaveLength(401);
    expect(all.answers[0].players).toBe(5000);
    expect(all.answers.filter((a) => a.state === 'ready')).toHaveLength(400);
    expect(all.totals.states.ready).toBe(420);
    expect((await refusedAnswers.list({ game: 'moss-run' })).answers.map((a) => a.id)).toEqual([ID(9000)]);
    expect((await refusedAnswers.list({ verdict: 'wrong' })).answers).toHaveLength(1);
    expect((await refusedAnswers.list({ game: 'moss-run', verdict: 'right' })).answers).toEqual([]);
  });

  it('tells why good answers were refused, without the wrong ones', async () => {
    await send(day('2030-01-02', [
      answer(1, { players: 3 }), answer(2, { state: 'added', players: 4 }),
      answer(3, { cause: 'Small typing mistake', verdict: 'unsure', state: 'held' }), answer(4, { cause: 'Not a right answer', verdict: 'wrong', state: 'rejected' }),
    ]));
    expect((await refusedAnswers.list()).causes).toEqual([
      { cause: 'Missing from the list', answers: 2, typed: 7, added: 1, ready: 1 }, { cause: 'Small typing mistake', answers: 1, typed: 1, added: 0, ready: 0 },
    ]);
  });

  it('shows the last 60 days and forgets old wrong answers, not old right ones', async () => {
    await send(day('2030-01-01', [answer(1, { verdict: 'wrong', state: 'rejected' }), answer(2)]));
    await send(day('2030-03-05', [answer(3)]));
    const list = await refusedAnswers.list();
    expect(list.days.map((d) => d.day)).toEqual(['2030-03-05']);
    expect(list.answers.map((a) => a.id)).toEqual([ID(3), ID(2)]);
  });
});

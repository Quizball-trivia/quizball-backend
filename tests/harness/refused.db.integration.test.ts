import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Refused answers in HQ, on real Postgres.
 *   REFUSED_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_refused   (a database with an empty harness schema)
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
    await db.sql`DROP TABLE IF EXISTS harness.refused_days, harness.refused_answers`;
    await db.sql.begin((tx) => tx.unsafe(readFileSync(new URL('../../supabase/migrations/20261223180000_harness_refused.sql', import.meta.url), 'utf8')));
    vi.spyOn(hqService, 'actingMember').mockResolvedValue({ name: 'Test Person' } as never);
  });
  beforeEach(async () => { await db.sql`TRUNCATE harness.refused_days, harness.refused_answers`; });
  afterAll(async () => { await db.sql.end(); });

  it('is empty before the first report, and closed to everyone but the server', async () => {
    expect(await refusedAnswers.list()).toEqual({ days: [], answers: [], causes: [], totals: { refused: 0, judged: 0, right: 0, unsure: 0, spentCents: 0, states: { found: 0, ready: 0, added: 0, held: 0, rejected: 0 } } });
    const rls = await db.sql<Array<{ relrowsecurity: boolean }>>`SELECT relrowsecurity FROM pg_class WHERE oid IN ('harness.refused_days'::regclass, 'harness.refused_answers'::regclass)`;
    expect(rls.map((r) => r.relrowsecurity)).toEqual([true, true]);
  });

  it('takes a day, and the same day again changes nothing', async () => {
    const report = day('2030-01-02', [answer(1), answer(2, { verdict: 'unsure', state: 'held' })]);
    await send(report);
    const first = await refusedAnswers.list();
    await send(report);
    expect(await refusedAnswers.list()).toEqual(first);
    expect(first.days).toEqual([{ day: '2030-01-02', game: 'pebble-toss', refused: 100, judged: 90, right: 5, unsure: 10, spentCents: 1.25 }]);
    expect(first.totals).toMatchObject({ refused: 100, right: 5, spentCents: 1.25, states: { ready: 1, held: 1 } });
    expect(first.answers[0]).toMatchObject({ id: ID(1), day: '2030-01-02', question: 'Mossford × Fernland', state: 'ready', stateBy: null });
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

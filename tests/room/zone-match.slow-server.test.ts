import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// No database here: these two would wait for one before every command.
vi.mock('../../src/modules/footballers/footballers.russian.js', async (original) => ({ ...(await original<object>()), activeRussianVersion: async () => null }));
vi.mock('../../src/modules/footballers/footballers.greek.js', async (original) => ({ ...(await original<object>()), activeGreekVersion: async () => null }));

const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { judgedByArrival, startMatch, zoneMatchPackSchema } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');
const { waitingAnswers } = await import('../../src/modules/room/room.waiting-answers.js');
const { roomEngineFor } = await import('../../src/modules/room/room.registry.js');
const { LATE_ANSWER_MS, MCQ_REVEAL_MS, NUMERIC_REVEAL_MS } = await import('../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js');
type ZoneMatchState = import('../../src/modules/room/games/zone-match/zone-match.engine.js').ZoneMatchState;

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Made-up ${n} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })));
const content = zoneMatchPackSchema.parse({
  seed: 4242, categories, mcqs, fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Invented number ${i}?`), unit: text('units'), value: 10 + i * 7, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

const ANSWER = { type: 'answer', key: 1, index: mcqs[0]!.correctIndex };
const START = 1_000_000;
const CLOSES = 9_000;

/** A match with a question open until START + 9 s, in memory. `lockWaitMs`: how long a command waits for the match. */
function room(matchId: string, open: 'mcq' | 'numeric' = 'mcq') {
  const clock = { db: START, process: 0, lockWaitMs: 0 };
  const pass = (ms: number) => { clock.db += ms; clock.process += ms; };
  vi.spyOn(performance, 'now').mockImplementation(() => clock.process);
  const s = startMatch(2, content, START);
  const q = mcqs[0]!;
  const both = <T>(value: T) => ({ player: value, opponent: value });
  const question = { id: q.id, prompt: q.prompt, options: q.options, correctIndex: q.correctIndex, categoryId: q.categoryId };
  const step = open === 'mcq'
    ? { battleStep: 'mcq', advanceAt: START + CLOSES + LATE_ANSWER_MS,
        mcq: { key: 1, question, startedAt: START + 2_000, deadline: START + CLOSES, answers: both(null), answeredAt: both(null), hidden: both([]), hiddenAt: both(null), firstMiss: both(null) } }
    : { battleStep: 'numeric', advanceAt: START + CLOSES,
        numeric: { key: 1, question: content.numerics[0], startedAt: START, deadline: START + CLOSES, guesses: both({ value: null, lockedAtMs: null }), result: null } };
  let row: Record<string, unknown> = {
    id: matchId, game: 'zone_match', engine_version: 2, lobby_id: null, status: 'active', state_version: 1, phase_token: 1, result: null, has_content: true,
    phase_deadline_at: new Date(step.advanceAt),
    state: { ...s, phase: 'match', status: ['in', 'in'], lastMoveAt: [START, START], deadline: step.advanceAt, match: { ...s.match, stage: 'play', duelNo: 1, ...step } },
  };
  const seats = ['a', 'b'].map((user_id, seat) => ({
    user_id, seat, slot: seat, admitted: true, active: true, connected: true, presence_gen: 1, absence_used_ms: 0, is_guest: false, locale: 'en',
    absent_since: null, absence_deadline_at: null, ready_at: new Date(START), left_at: null,
  }));
  const tx = { savepoint: (work: (sp: unknown) => unknown) => work(tx) };
  vi.spyOn(roomRepo, 'withTx').mockImplementation(async (work) => work(tx as never));
  vi.spyOn(roomRepo, 'getMatch').mockImplementation(async () => ({ ...row, now: new Date(clock.db) }) as never);
  vi.spyOn(roomRepo, 'lockMatch').mockImplementation(async () => { pass(clock.lockWaitMs); return { ...row, now: new Date(clock.db), clockAskedAt: clock.process } as never; });
  vi.spyOn(roomRepo, 'getContent').mockResolvedValue(content as never);
  vi.spyOn(roomRepo, 'seats').mockImplementation(async () => seats.map((seat) => ({ ...seat })) as never);
  vi.spyOn(roomRepo, 'bumpPresence').mockResolvedValue(undefined as never);
  vi.spyOn(roomRepo, 'findCommand').mockResolvedValue(null as never);
  vi.spyOn(roomRepo, 'insertCommand').mockResolvedValue(undefined as never);
  vi.spyOn(roomRepo, 'saveState').mockImplementation(async (_tx, _id, data) => {
    row = { ...row, state: data.state, phase_deadline_at: data.deadlineAt, phase_token: (row.phase_token as number) + 1 };
    return row as never;
  });
  let n = 0;
  const send = async (user: 'a' | 'b', receivedAt: number | undefined, command: object) => {
    n += 1;
    const { result } = await roomService.command(matchId, user, `00000000-0000-4000-8000-0000000000${10 + n}`, command, receivedAt);
    return result;
  };
  return {
    /** Milliseconds from now until the room moves on by itself. */
    untilNext: () => (row.phase_deadline_at as Date).getTime() - clock.db,
    now: () => clock.db - START,
    pass, send,
    received: () => clock.process,
    /** The scheduler, `lateMs` after it was due. */
    async wake(lateMs: number) { pass((row.phase_deadline_at as Date).getTime() + lateMs - clock.db); return roomService.expire(matchId, row.phase_token as number); },
    state: () => row.state as ZoneMatchState,
    /** `at` (after START) the command reaches the server, which then takes `slowMs` to get the match. */
    async sendAt(user: 'a' | 'b', at: number, slowMs: number, command: object = ANSWER) {
      pass(START + at - clock.db);
      clock.lockWaitMs = slowMs;
      const result = await send(user, clock.process, command);
      clock.lockWaitMs = 0;
      return result;
    },
  };
}

let id = 0;
const nextId = () => `00000000-0000-4000-8000-00000000010${id++}`;

describe('an answer that reached the server in time while the server was slow', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each([100, 700, 1_500, 4_000])('counts when the match took %i ms to get', async (slowMs) => {
    const r = room(nextId());
    expect(await r.sendAt('a', CLOSES + 200, slowMs)).toEqual({ ok: true });
  });

  it.each(['mcq', 'numeric'] as const)('both players in time: the first one handled does not shut the other out (%s)', async (open) => {
    const r = room(nextId(), open);
    const command = open === 'mcq' ? ANSWER : { type: 'guess', key: 1, value: 12 };
    r.pass(CLOSES - 100);
    const received = r.received();
    r.pass(1_500);
    expect(await r.send('a', received, command)).toEqual({ ok: true });
    r.pass(200);
    expect(await r.send('b', received, command)).toEqual({ ok: true });
    const { match } = r.state();
    const at = START + CLOSES - 100;
    if (open === 'mcq') expect(match.mcq!.answeredAt).toEqual({ player: at, opponent: at });
    else expect(match.numeric!.guesses).toEqual({ player: { value: 12, lockedAtMs: at }, opponent: { value: 12, lockedAtMs: at } });
  });

  it.each([['mcq', LATE_ANSWER_MS + 50], ['numeric', 50]] as const)('that moment is no extra time for a late one (%s)', async (open, lateMs) => {
    const r = room(nextId(), open);
    const command = open === 'mcq' ? ANSWER : { type: 'guess', key: 1, value: 12 };
    r.pass(CLOSES - 100);
    const inTime = r.received();
    r.pass(100 + lateMs);
    const late = r.received();
    r.pass(500);
    expect(await r.send('a', inTime, command)).toEqual({ ok: true });
    expect(await r.send('b', late, command)).toEqual({ ok: false, code: 'rejected' });
    expect(await r.send('b', r.received(), command)).toEqual({ ok: false, code: 'rejected' });
  });

  it('with nobody else to wait for, the question closes a moment later', async () => {
    const r = room(nextId());
    await r.sendAt('a', CLOSES + 200, 1_500);
    expect(r.state().match.battleStep).toBe('mcq');
    expect(r.untilNext()).toBe(600);
    await r.wake(0);
    expect(r.state().match.battleStep).toBe('mcqReveal');
    expect(r.state().match.mcq!.answers).toEqual({ player: mcqs[0]!.correctIndex, opponent: null });
  });

  it('is still refused when it reached the server too late', async () => {
    const r = room(nextId());
    expect(await r.sendAt('a', CLOSES + LATE_ANSWER_MS + 50, 300)).toMatchObject({ ok: false });
  });

  it("keeps its real time against the rival's (the faster one wins ties)", async () => {
    const r = room(nextId());
    await r.sendAt('a', 5_000, 900);
    expect(r.state().match.mcq!.answeredAt.player).toBe(START + 5_000);
  });

  it('a number locked in before the end counts too', async () => {
    const r = room(nextId(), 'numeric');
    expect(await r.sendAt('a', CLOSES - 100, 600, { type: 'guess', key: 1, value: 12 })).toEqual({ ok: true });
    expect(r.state().match.numeric!.guesses.player).toEqual({ value: 12, lockedAtMs: START + CLOSES - 100 });
    await r.wake(0);
    expect(r.state().match.battleStep).toBe('numericReveal');
  });

  it.each(['mcq', 'numeric'] as const)('the last one in opens the result at once, for its full time from now (%s)', async (open) => {
    const r = room(nextId(), open);
    const command = open === 'mcq' ? ANSWER : { type: 'guess', key: 1, value: 12 };
    await r.sendAt('b', 5_000, 0, command);
    await r.sendAt('a', 6_000, 2_500, command);
    expect(r.state().match.battleStep).toBe(`${open}Reveal`);
    expect(r.untilNext()).toBe(open === 'mcq' ? MCQ_REVEAL_MS : NUMERIC_REVEAL_MS);
  });

  it('two answers handled in the wrong order each keep their own time', async () => {
    const r = room(nextId());
    r.pass(5_000);
    const first = r.received();
    r.pass(400);
    await r.send('b', r.received(), ANSWER);
    r.pass(300);
    await r.send('a', first, ANSWER);
    expect(r.state().match.mcq!.answeredAt).toEqual({ player: START + 5_000, opponent: START + 5_400 });
    expect(r.untilNext()).toBe(MCQ_REVEAL_MS);
  });

  it.each(['mcq', 'numeric'] as const)('waiting while the server was down, it counts in the question that starts again (%s)', async (open) => {
    const r = room(nextId(), open);
    r.pass(12_000);
    const waiting = r.received();
    await r.wake(5_500);
    r.pass(3_000);
    expect(await r.send('a', waiting, open === 'mcq' ? ANSWER : { type: 'guess', key: 1, value: 12 })).toEqual({ ok: true });
    const { match } = r.state();
    expect(open === 'mcq' ? match.mcq!.answeredAt.player : match.numeric!.guesses.player.lockedAtMs).toBe(START + r.now());
  });

  it('only answers and guesses, and only in the question they were given to', () => {
    const mcq = room(nextId()).state();
    const numeric = room(nextId(), 'numeric').state();
    expect(judgedByArrival(mcq, { type: 'answer', key: 1, index: 0 }, START + 2_000)).toBe(true);
    expect(judgedByArrival(mcq, { type: 'answer', key: 1, index: 0 }, START + 1_999)).toBe(false);
    expect(judgedByArrival(numeric, { type: 'guess', key: 1, value: 3 }, START)).toBe(true);
    expect(judgedByArrival(numeric, { type: 'guess', key: 1, value: 3 }, START - 1)).toBe(false);
    for (const command of [{ type: 'ban', categoryId: 'cat1' }, { type: 'category', round: 0, categoryId: 'cat1' }, { type: 'card', duel: 1, card: null }, { type: 'home', duel: 1, categoryId: 'cat1' }] as const) {
      expect(judgedByArrival(mcq, command, START + 5_000), command.type).toBe(false);
    }
  });
});

describe('the timer gets to the match before an answer that is already here', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each(['mcq', 'numeric'] as const)('lets it in first, then closes (%s)', async (open) => {
    const matchId = nextId();
    const r = room(matchId, open);
    r.pass(CLOSES - 50);
    const received = r.received();
    waitingAnswers.add(matchId, 'c1');
    const effects = await r.wake(20);
    expect(r.state().match.battleStep).toBe(open);
    expect(effects!.timer!.dueAt.getTime() - (START + r.now())).toBe(150);
    expect(await r.send('a', received, open === 'mcq' ? ANSWER : { type: 'guess', key: 1, value: 12 })).toEqual({ ok: true });
    waitingAnswers.done(matchId, 'c1');
    await r.wake(0);
    expect(r.state().match.battleStep).toBe(open === 'mcq' ? 'mcqReveal' : 'numericReveal');
  });

  it.each(['mcq', 'numeric'] as const)("the rival's answer, too late, does not close it on one that waits either (%s)", async (open) => {
    const matchId = nextId();
    const r = room(matchId, open);
    const command = open === 'mcq' ? ANSWER : { type: 'guess', key: 1, value: 12 };
    r.pass(r.untilNext() - 20);
    const inTime = r.received();
    waitingAnswers.add(matchId, 'mine');
    r.pass(30);
    expect(await r.send('b', r.received(), command)).toEqual({ ok: false, code: 'rejected' });
    expect(await r.send('b', r.received(), { type: 'ban', categoryId: 'cat1' })).toMatchObject({ ok: false });
    expect(r.state().match.battleStep).toBe(open);
    expect(await r.send('a', inTime, command)).toEqual({ ok: true });
    waitingAnswers.done(matchId, 'mine');
  });

  it('holds only an open question, and tells nobody (nothing changed)', async () => {
    const matchId = nextId();
    const r = room(matchId);
    waitingAnswers.add(matchId, 'c1');
    expect((await r.wake(0))!.userIds).toEqual([]);
    waitingAnswers.done(matchId, 'c1');
    await r.wake(0);
    expect(r.state().match.battleStep).toBe('mcqReveal');
    waitingAnswers.add(matchId, 'c2');
    await r.wake(0);
    expect(r.state().match.battleStep).not.toBe('mcqReveal');
    waitingAnswers.done(matchId, 'c2');
  });

  it('waits a second and a half at most, so the result still shows', async () => {
    const matchId = nextId();
    const r = room(matchId);
    waitingAnswers.add(matchId, 'c1');
    await r.wake(1_400);
    expect(r.state().match.battleStep).toBe('mcq');
    await r.wake(1_600);
    expect(r.state().match.battleStep).toBe('mcqReveal');
    waitingAnswers.done(matchId, 'c1');
  });

  it('closes on time when nothing is waiting, or only in another match', async () => {
    const r = room(nextId());
    waitingAnswers.add(nextId(), 'c1');
    await r.wake(0);
    expect(r.state().match.battleStep).toBe('mcqReveal');
  });
});

it('only Kick Off is judged by arrival, in every version', () => {
  const judged = (game: string) => Array.from({ length: 12 }, (_, i) => roomEngineFor(game, i + 1)).filter((e) => e !== null).map((e) => e!.judgedByArrival !== undefined);
  expect(new Set(judged('zone_match'))).toEqual(new Set([true]));
  for (const game of ['shared_player', 'name_chain', 'tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'draft']) {
    expect(new Set(judged(game)), game).toEqual(new Set([false]));
  }
});

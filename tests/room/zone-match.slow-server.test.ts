import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { startMatch, zoneMatchPackSchema } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');
const { LATE_ANSWER_MS } = await import('../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js');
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
  return {
    state: () => row.state as ZoneMatchState,
    /** `at` (after START) the command reaches the server, which then takes `slowMs` to get the match. */
    async send(user: 'a' | 'b', at: number, slowMs: number, command: object = { type: 'answer', key: 1, index: q.correctIndex }) {
      pass(START + at - clock.db);
      const receivedAt = clock.process;
      clock.lockWaitMs = slowMs;
      n += 1;
      const { result } = await roomService.command(matchId, user, `00000000-0000-4000-8000-0000000000${10 + n}`, command, receivedAt);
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
    expect(await r.send('a', CLOSES + 200, slowMs)).toEqual({ ok: true });
  });

  it('the question still closes at once when its time has passed meanwhile', async () => {
    const r = room(nextId());
    await r.send('a', CLOSES + 200, 1_500);
    expect(r.state().match.battleStep).toBe('mcqReveal');
    expect(r.state().match.mcq!.answers).toEqual({ player: mcqs[0]!.correctIndex, opponent: null });
  });

  it('is still refused when it reached the server too late', async () => {
    const r = room(nextId());
    expect(await r.send('a', CLOSES + LATE_ANSWER_MS + 50, 300)).toMatchObject({ ok: false });
  });

  it("keeps its real time against the rival's (the faster one wins ties)", async () => {
    const r = room(nextId());
    await r.send('a', 5_000, 900);
    expect(r.state().match.mcq!.answeredAt.player).toBe(START + 5_000);
  });

  it('a number locked in before the end counts too', async () => {
    const r = room(nextId(), 'numeric');
    expect(await r.send('a', CLOSES - 100, 600, { type: 'guess', key: 1, value: 12 })).toEqual({ ok: true });
    expect(r.state().match.numeric!.guesses.player).toEqual({ value: 12, lockedAtMs: START + CLOSES - 100 });
    expect(r.state().match.battleStep).toBe('numericReveal');
  });
});

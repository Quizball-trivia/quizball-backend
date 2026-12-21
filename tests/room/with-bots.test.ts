import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RoomEngine, RoomEngineState } from '../../src/modules/room/room.engine.js';
import { onlyBotsLeft, withBots, type BotPolicy } from '../../src/modules/room/kit/with-bots.js';

// A tiny turn game: seats pick a number in turn; a turn left open for TURN_MS is a miss (-1). Six turns, then over.
const TURN_MS = 10_000;
interface Toy extends RoomEngineState { turn: number; picks: number[] }
type Cmd = { pick: number };
const toy: RoomEngine<null, Toy, Cmd, null> = {
  game: 'zone_match',
  version: 1,
  commandSchema: z.object({ pick: z.number().int() }),
  parseContent: () => null,
  parseOptions: () => null,
  deal: async () => null,
  start: (seats, _c, now) => ({ deadline: now + TURN_MS, status: Array.from({ length: seats }, () => 'in' as const), turn: 0, picks: [] }),
  tick(s, _c, now) {
    if (s.turn >= 6 || now < s.deadline) return s;
    return { ...s, turn: s.turn + 1, picks: [...s.picks, -1], deadline: s.turn + 1 >= 6 ? Infinity : s.deadline + TURN_MS };
  },
  afterOutage: (s, _c, now) => (s.turn >= 6 ? s : { ...s, deadline: now + TURN_MS }),
  seatsChanged: (s, changes) => {
    if (changes.length === 0) return s;
    const status = s.status.slice();
    for (const c of changes) status[c.seat] = c.change === 'leave' ? 'withdrawn' : c.change === 'away' ? 'away' : 'in';
    return { ...s, status };
  },
  apply(s, _c, seat, cmd, now) {
    if (s.turn >= 6) return { state: s, error: 'over' };
    if (seat !== s.turn % s.status.length) return { state: s, error: 'not_your_turn' };
    if (cmd.pick < 0) return { state: s, error: 'bad_pick' };
    return { state: { ...s, turn: s.turn + 1, picks: [...s.picks, cmd.pick], deadline: s.turn + 1 >= 6 ? Infinity : now + TURN_MS } };
  },
  terminal: (s) => (s.turn >= 6 ? 'completed' : null),
  standings: (s) => s.status.map((_, seat) => ({ seat, points: 0, roundWins: 0, place: 1 })),
  view: (s) => ({ turn: s.turn, picks: s.picks }),
};

const policy: BotPolicy<Toy, null, Cmd> = {
  decisionKey: (s, seat) => (s.turn < 6 && seat === s.turn % s.status.length ? `turn:${s.turn}` : null),
  decide: (_s, _c, _seat, rand) => ({ thinkMs: 1_000 + Math.floor(rand() * 2_000), command: { pick: Math.floor(rand() * 10) } }),
};

const T0 = 1_700_000_000_000;
const engine = withBots(toy, policy);
// Seat 0 human, seats 1 and 2 bots.
const fresh = () => engine.start(3, null, T0, { locales: ['en', 'en', 'en'], russianVersion: null, bots: [false, true, true] });

/** Drives the match like the runtime: tick at each deadline until over (humans never act). */
function playOut(start = fresh()) {
  let s = start;
  const seen = [s];
  for (let i = 0; i < 50 && !engine.terminal(s); i += 1) {
    s = engine.tick(s, null, s.deadline);
    seen.push(s);
  }
  return { final: s, seen };
}

describe('withBots', () => {
  it('plans nothing while it is a human turn, and the deadline is the game deadline', () => {
    const s = fresh();
    expect(s.bots.plans).toEqual([null, null, null]);
    expect(s.deadline).toBe(T0 + TURN_MS);
  });

  it('a bot acts on its own turn, strictly before the game deadline', () => {
    const afterHuman = engine.tick(fresh(), null, T0 + TURN_MS); // the human misses turn 0
    const plan = afterHuman.bots.plans[1]!;
    expect(plan.key).toBe('turn:1');
    expect(plan.at).toBeLessThan(afterHuman.game.deadline);
    expect(afterHuman.deadline).toBe(plan.at);
    const played = engine.tick(afterHuman, null, plan.at);
    expect(played.game.picks).toEqual([-1, plan.command.pick]);
    expect(played.bots.plans[2]?.key).toBe('turn:2');
  });

  it('is deterministic: the same start plays the same match', () => {
    expect(playOut().final).toEqual(playOut().final);
    expect(playOut().final.game.picks.filter((p) => p >= 0)).toHaveLength(4); // bots played turns 1, 2, 4, 5
  });

  it('a late timer still plays the bot move that was due before the deadline (never a miss)', () => {
    const afterHuman = engine.tick(fresh(), null, T0 + TURN_MS);
    const late = engine.tick(afterHuman, null, afterHuman.game.deadline + 60_000);
    expect(late.game.picks[1]).toBe(afterHuman.bots.plans[1]!.command.pick);
  });

  it('presence churn of a human does not change any bot plan', () => {
    const afterHuman = engine.tick(fresh(), null, T0 + TURN_MS);
    const away = engine.seatsChanged(afterHuman, [{ seat: 0, change: 'away' }], T0 + TURN_MS + 10);
    const back = engine.seatsChanged(away, [{ seat: 0, change: 'back' }], T0 + TURN_MS + 20);
    expect(back.bots.plans).toEqual(afterHuman.bots.plans);
    expect(back.bots.rng).toBe(afterHuman.bots.rng);
  });

  it('a human cannot send commands for a bot seat', () => {
    const afterHuman = engine.tick(fresh(), null, T0 + TURN_MS);
    expect(engine.apply(afterHuman, null, 1, { pick: 3 }, T0 + TURN_MS + 1).error).toBe('bot_seat');
  });

  it('an outage keeps every bot decision and move, only shifted into the new window', () => {
    const afterHuman = engine.tick(fresh(), null, T0 + TURN_MS);
    const before = afterHuman.bots.plans[1]!;
    const now = afterHuman.game.deadline + 600_000;
    const rebased = engine.afterOutage(afterHuman, null, now);
    const plan = rebased.bots.plans[1]!;
    expect(plan.key).toBe(before.key);
    expect(plan.command).toEqual(before.command);
    expect(rebased.bots.rng).toBe(afterHuman.bots.rng);
    expect(plan.at).toBeGreaterThanOrEqual(now);
    expect(plan.at).toBeLessThan(rebased.game.deadline);
  });

  it('a refused plan is dropped, not retried in a loop', () => {
    const refusing = withBots(toy, { ...policy, decide: () => ({ thinkMs: 0, command: { pick: -5 } }) });
    let s = refusing.tick(refusing.start(3, null, T0, { locales: [], russianVersion: null, bots: [false, true, true] }), null, T0 + TURN_MS);
    s = refusing.tick(s, null, s.deadline);
    expect(s.bots.plans[1]).toBeNull();
    expect(s.bots.done[1]).toBe('turn:1');
    expect(s.deadline).toBe(s.game.deadline); // falls back to the game's own clock: a miss at the deadline
  });

  it('views never carry the bot plans or their random stream', () => {
    for (const s of playOut().seen) {
      const json = JSON.stringify(engine.view(s, null, 0, 'en'));
      expect(json).not.toContain('plans');
      expect(json).not.toContain('rng');
    }
  });

  it('returns the same state object when nothing changed', () => {
    const s = fresh();
    expect(engine.tick(s, null, T0 + 1)).toBe(s);
    expect(engine.seatsChanged(s, [], T0 + 1)).toBe(s);
  });

  it('onlyBotsLeft: true once every human seat has withdrawn', () => {
    expect(onlyBotsLeft(['withdrawn', 'in', 'in'], [false, true, true])).toBe(true);
    expect(onlyBotsLeft(['away', 'in', 'in'], [false, true, true])).toBe(false);
    expect(onlyBotsLeft(['withdrawn', 'in'], [false, false])).toBe(false);
  });

  it('a plan made for a long window moves forward when the game cuts the window short', () => {
    // The same toy, but a human going away leaves the open turn 500 ms.
    const short = withBots({ ...toy, seatsChanged: (s, changes, now) => (changes.length === 0 ? s : { ...s, deadline: Math.min(s.deadline, now + 500) }) }, policy);
    let s = short.start(3, null, T0, { locales: ['en', 'en', 'en'], russianVersion: null, bots: [true, false, false] });
    const planned = s.bots.plans[0]!;
    expect(planned.at).toBeGreaterThanOrEqual(T0 + 1_000);
    // (The runtime always runs the clock after a seat change; that tick is where plans are remade.)
    s = short.tick(short.seatsChanged(s, [{ seat: 1, change: 'away' }], T0 + 100), null, T0 + 100);
    expect(s.bots.plans[0]).toEqual({ ...planned, at: T0 + 599 });
    expect(s.deadline).toBe(T0 + 599);
    // Unchanged again: the same object, and the move is played, not missed.
    expect(short.tick(s, null, T0 + 200)).toBe(s);
    expect(short.tick(s, null, T0 + 600).game.picks).toEqual([planned.command.pick]);
  });
});

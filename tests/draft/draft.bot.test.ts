import { describe, expect, it } from 'vitest';
import { draftPacks, setActiveReleaseForTests } from '../../src/modules/draft/draft.content.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { DRAFT_ONLINE_VERSION, draftBestPickChance, draftOnlineEngine as engine } from '../../src/modules/room/games/draft/draft.bot.js';
import { optionsFor, slotsOf } from '../../src/modules/draft/draft.engine.js';
import { destination, wallet } from '../../src/modules/draft/draft.rules.js';
import { thaw, type DraftRoomContent } from '../../src/modules/room/games/draft/draft.room.js';
import { inventedUniverse } from './draft.fixture.js';
import { activeSeatOf } from './draft.room.helpers.js';

// Invented clubs and footballers only (tests/draft/draft.fixture.ts): the repository is public.
const u = inventedUniverse();
draftPacks.set('r', u);
setActiveReleaseForTests('r');
const content = (seed: string): DraftRoomContent => ({ setup: { release: 'r', leagueId: 'sol', era: 'all', formation: '4-3-3', variant: 'budget', seed }, universe: u });
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });

function play(seed: number, skills: [number, number], watch?: (state: State, c: DraftRoomContent) => void) {
  const c = content(`bot-${seed}`);
  let state = engine.start(2, c, 1_000_000 + seed, ctx([true, true], skills));
  for (let step = 0; step < 400 && !engine.terminal(state); step += 1) {
    watch?.(state, c);
    const next = engine.tick(state, c, state.deadline);
    if (next === state) throw new Error('the draft stopped moving');
    state = next;
  }
  return { state, c };
}

describe('Football Draft: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats draft eleven each by hand and one of them wins', () => {
    expect(engine.version).toBe(DRAFT_ONLINE_VERSION);
    expect(onlineGame('draft')?.engine.version).toBe(DRAFT_ONLINE_VERSION);
    const { state } = play(1, [0.5, 0.5]);
    expect(engine.terminal(state)).toBe('completed');
    expect(state.game.picks.every((row) => row.every(Boolean))).toBe(true);
    expect(engine.standings(state).map((r) => r.place).sort()).toEqual([1, 2]);
    expect(engine.unitsPlayed!(state)).toBe(11);
    // The rated outcome takes "points" as a sign of scoring: a draft reports none, only the places.
    expect(engine.standings(state).map((r) => r.points)).toEqual([0, 0]);
    // Every turn a seat had it took itself (an academy signing forced by the rules is no turn).
    for (const p of engine.participation!(state)) { expect(p.attempted).toBe(p.total); expect(p.total).toBeGreaterThanOrEqual(9); expect(p.scored).toBe(true); }
  });

  it('the same draft plays the same way again; nothing of the plans or the counters reaches a view', () => {
    expect(play(5, [0.7, 0.3]).state).toEqual(play(5, [0.7, 0.3]).state);
    play(6, [0.7, 0.3], (state, c) => {
      expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
      for (const seat of [0, 1]) expect(JSON.stringify(engine.view(state, c, seat, 'en'))).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"bot"|"made"|"had"/);
    });
  });

  it('the computer seat only plans on its own turn, and takes seconds, never the whole clock', () => {
    play(9, [0.9, 0.1], (state) => {
      const turn = activeSeatOf(state.game);
      state.bots.plans.forEach((plan, seat) => {
        if (!plan) return;
        expect(seat).toBe(turn);
        const left = state.game.deadline - plan.at;
        expect(left).toBeGreaterThanOrEqual(1_500);
        expect(left).toBeLessThanOrEqual(12_000);
      });
    });
  });

  it('a stronger seat drafts the better side', () => {
    expect(draftBestPickChance(0.9)).toBeGreaterThan(draftBestPickChance(0.2));
    let strong = 0; let weak = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const { state } = play(100 + seed, seed % 2 ? [0.95, 0.05] : [0.05, 0.95]);
      const winner = engine.standings(state)[0].seat;
      if ((seed % 2 ? 0 : 1) === winner) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak);
  });

  it('on the last place a strong seat takes the best player it can pay for, whatever he costs', () => {
    let seen = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      play(600 + seed, [1, 1], (state, c) => {
        const seat = activeSeatOf(state.game);
        const plan = seat === null ? null : state.bots.plans[seat];
        if (seat === null || !plan || state.game.picks[seat].filter(Boolean).length !== 10) return;
        const d = thaw(u, c.setup, state.game);
        const options = optionsFor(d, seat);
        if (options.length < 2) return;
        const slots = slotsOf(d);
        const rating = (p: (typeof options)[number]) => destination(p, slots, state.game.picks[seat])!.rating;
        const chosen = options.find((p) => p.id === (plan.command as { playerId?: string }).playerId)!;
        expect(rating(chosen)).toBe(Math.max(...options.map(rating)));
        seen += 1;
      });
    }
    expect(seen).toBeGreaterThan(20);
  });

  it('strength counts most around the middle, where most tables are, and the budget gets spent', () => {
    expect(draftBestPickChance(0.5)).toBeCloseTo(0.63);
    expect(draftBestPickChance(0.6) - draftBestPickChance(0.4)).toBeGreaterThan(0.5);
    expect(draftBestPickChance(0.7)).toBe(1);
    expect(draftBestPickChance(0)).toBeGreaterThan(0);
    const left = (skill: number) => {
      let sum = 0;
      for (let seed = 1; seed <= 40; seed += 1) sum += wallet(play(400 + seed, [skill, 0.5]).state.game.picks[0], 300).left;
      return sum / 40;
    };
    expect(left(0.9)).toBeGreaterThanOrEqual(0);
    expect(left(0.9)).toBeLessThan(left(0.2));
  });

  it('a person against the computer seat: hand-made picks and clock signings are counted apart; a walk-out ends the match as a forfeit', () => {
    const c = content('human');
    let state = engine.start(2, c, 2_000_000, ctx([false, true]));
    let byHand = 0; let byClock = 0;
    for (let step = 0; step < 400 && !engine.terminal(state) && state.game.round < 4; step += 1) {
      if (activeSeatOf(state.game) === 0 && state.game.phase === 'picking') {
        const view = engine.view(state, c, 0, 'en') as { spin: { players: Array<{ id: string }> }; taken: Array<{ playerId: string }> };
        // Every second turn by hand (the first player the rules accept), the others left to the clock.
        if ((byHand + byClock) % 2 === 0) {
          const round = state.game.round;
          for (const p of view.spin.players) {
            const applied = engine.apply(state, c, 0, { type: 'pick', round, turn: state.game.turn, playerId: p.id }, state.game.deadline - 5_000);
            if (!applied.error) { state = applied.state; byHand += 1; break; }
          }
          continue;
        }
        const before = state.game.picks[0].filter(Boolean).length;
        state = engine.tick(state, c, state.deadline);
        if (state.game.picks[0].filter(Boolean).length > before) byClock += 1;
        continue;
      }
      state = engine.tick(state, c, state.deadline);
    }
    expect(byHand).toBeGreaterThan(0);
    expect(byClock).toBeGreaterThan(0);
    expect(engine.participation!(state)[0]).toEqual({ attempted: byHand, total: byHand + byClock, scored: byHand / (byHand + byClock) >= 0.5 });
    // The computer seat cannot be played for.
    expect(engine.apply(state, c, 1, { type: 'pick', round: 0, turn: 0, playerId: 'x' }, 0).error).toBe('bot_seat');
    const left = engine.seatsChanged(state, [{ seat: 0, change: 'leave' }], state.deadline);
    expect(engine.terminal(left)).toBe('cancelled');
    expect(engine.forfeited!(left)).toEqual([true, false]);
    expect(engine.unitsPlayed!(left)).toBe(4);
    // Someone only away keeps the match going.
    expect(engine.terminal(engine.seatsChanged(state, [{ seat: 0, change: 'away' }], state.deadline))).toBeNull();
  });

  it('a loss with one pick left to the clock still pays: half the picks made by hand count as having played', () => {
    const game = RANKED_GAMES.draft;
    const at = { byForfeit: false, playedMs: 200_000, units: 11, repeatFactor: 1 };
    const scored = (made: number, had: number) => (engine.participation!({ ...stateFor(made, had) } as never)[0]).scored;
    const loss = (made: number, had = 11) => coinsFor(game, { admittedAs: 'user', result: 'loss', forfeit: false, points: 0, turns: { attempted: made, total: had }, scored: scored(made, had) }, at);
    expect(loss(10)).toEqual({ coins: 0, rule: 'paid' });
    expect(loss(6)).toEqual({ coins: 0, rule: 'paid' });
    expect(loss(5)).toEqual({ coins: 0, rule: 'participation' });
    expect(loss(0)).toEqual({ coins: 0, rule: 'participation' });
  });

  it('pay: a full draft with half the picks by hand pays the winner; a loss pays only with every pick by hand; a walk-out win from six rounds on', () => {
    const game = RANKED_GAMES.draft;
    const side = (result: 'win' | 'loss', attempted: number, total = 11) => ({ admittedAs: 'user', result, forfeit: false, points: 50, turns: { attempted, total }, scored: false });
    const at = (units: number) => ({ byForfeit: false, playedMs: 200_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 6), at(11)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 5), at(11))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 11), at(11)).rule).toBe('paid');
    expect(coinsFor(game, side('loss', 10), at(11))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('win', 6, 6), at(6)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 5, 5), at(5))).toEqual({ coins: 0, rule: 'participation' });
  });
});

/** A ranked draft's counters only (what the participation rule reads). */
function stateFor(made: number, had: number) {
  return { game: { status: ['in', 'in'], made: [made, had], had: [had, had] }, bots: null };
}

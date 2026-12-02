import { describe, expect, it } from 'vitest';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { SHARED_PLAYER_ONLINE_VERSION, sharedPlayerHitChance, sharedPlayerOnlineEngine } from '../../src/modules/room/games/shared-player/shared-player.bot.js';
import {
  COUNTDOWN_MS, matchUnits, participationOf, RACE_MS, roundsPlayed, seatsChanged, startMatch, submitAnswer, tick, withRoundCounters,
  type SharedPlayerContent, type SharedPlayerItem, type SharedPlayerState,
} from '../../src/modules/room/games/shared-player/shared-player.engine.js';

// Invented footballers and clubs only: the repository is public.
const SYL = ['Tar', 'Emi', 'Dag', 'Ste', 'Zek', 'Joa', 'Mil', 'Ren', 'Vik', 'Oto'];
const PLAYERS: UniversePlayer[] = Array.from({ length: 80 }, (_, i) => {
  const name = `${SYL[i % 10]}on ${SYL[(i * 7 + 3) % 10]}arvel${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
  return { pid: `p-${i}`, name, game: name.split(' ').pop()!, fame: 90 - i, aliases: [] };
});
const universe = buildUniverse('rel-bot', PLAYERS);
const label = (name: string) => ({ es: name, en: name, ka: name, tr: name });
const club = (key: string) => ({ key, label: label(key), crest: `/clubs/${key}.webp` });
const pair = (n: number): SharedPlayerItem => ({ id: `pair-${n}`, release: 'rel-bot', a: club(`north-${n}`), b: club(`south-${n}`), accepted: PLAYERS.slice(n * 8, n * 8 + 8).map((p) => p.pid), examples: 4 });
const content: SharedPlayerContent = { pack: { release: 'rel-bot', pairs: Array.from({ length: 10 }, (_, n) => pair(n)) }, universe };
const engine = sharedPlayerOnlineEngine;
type State = ReturnType<typeof engine.start>;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  let state = engine.start(2, content, 1_000_000 + seed, { locales: ['en', 'en'], russianVersion: null, bots: [true, true], botSkill: skills });
  for (let step = 0; step < 2_000 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return { state, standings: engine.standings(state) };
}

describe('Played for both: computer seat', () => {
  it('is the ranked queue\'s engine, version 2, and plays a whole match to a result', () => {
    expect(engine.version).toBe(SHARED_PLAYER_ONLINE_VERSION);
    expect(onlineGame('shared_player')?.engine.version).toBe(SHARED_PLAYER_ONLINE_VERSION);
    const { state } = play(7, [0.6, 0.6]);
    expect(engine.terminal(state)).toBe('completed');
    expect(state.game.results.length).toBeGreaterThanOrEqual(3);
  });

  it('the same match plays the same way again', () => {
    expect(play(19, [0.7, 0.3]).state).toEqual(play(19, [0.7, 0.3]).state);
  });

  it('nothing about the plans, the strength or the answer reaches a view before the reveal; the public deadline is the game\'s', () => {
    let seen = 0;
    play(31, [0.8, 0.4], (state) => {
      const inner = state.game;
      expect(engine.publicDeadline!(state)).toBe(inner.deadline);
      for (const seat of [0, 1]) {
        const text = JSON.stringify(engine.view(state, content, seat, 'en'));
        expect(text).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"typed"|"tried"|"had"|"late"/);
        if (inner.phase === 'countdown' || inner.phase === 'race') {
          const other = inner.hits[1 - seat];
          // The other seat's footballer is never named before the reveal.
          if (other !== null) expect(text).not.toContain(universe.player(other)!.name);
          seen += 1;
        }
      }
    });
    expect(seen).toBeGreaterThan(10);
  });

  it('answers only inside a race, never in its last instant, at most twice a round, and never before a person could', () => {
    for (const seed of [3, 5, 8, 13, 21, 34]) {
      play(seed, [0.9, 0.2], (state) => {
        const inner = state.game;
        state.bots.plans.forEach((plan, seat) => {
          if (!plan) return;
          expect(['race', 'settle']).toContain(inner.phase);
          expect(inner.attempts[seat]).toBeLessThan(2);
          if (inner.phase === 'race') {
            const start = inner.deadline - RACE_MS;
            expect(plan.at - start).toBeGreaterThanOrEqual(2_200);
            expect(plan.at).toBeLessThanOrEqual(inner.deadline - 300);
          }
        });
      });
    }
  });

  it('a stronger seat wins more often, and the middle of the ladder leaves rounds for a person to win', () => {
    let strong = 0; let weak = 0; let rounds = 0; let empty = 0; let botFirstMs = 0; let answered = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const { standings, state } = play(seed, [0.8, 0.3]);
      if (standings[0].place === 1 && standings[0].points !== standings[1].points) (standings[0].seat === 0 ? (strong += 1) : (weak += 1));
      void state;
    }
    for (let seed = 1; seed <= 200; seed += 1) {
      let lastRound = -1;
      const { state } = play(1_000 + seed, [0.5, 0.5], (s) => {
        // The moment the first answer of a round is planned for, from the race's start.
        if (s.game.phase === 'race' && s.game.round !== lastRound) {
          const at = Math.min(...s.bots.plans.flatMap((p) => (p ? [p.at] : [])));
          if (Number.isFinite(at)) { botFirstMs += at - (s.game.deadline - RACE_MS); answered += 1; lastRound = s.game.round; }
        }
      });
      rounds += state.game.results.length;
      empty += state.game.results.filter((r) => r.winners.length === 0).length;
    }
    expect(strong).toBeGreaterThan(weak * 2);
    // Two middling bots leave a fair share of rounds unanswered, and their first name takes seconds, not instants.
    expect(empty / rounds).toBeGreaterThan(0.1);
    expect(empty / rounds).toBeLessThan(0.6);
    expect(botFirstMs / answered).toBeGreaterThan(3_500);
    expect(sharedPlayerHitChance(0.9, 0, 30)).toBeGreaterThan(sharedPlayerHitChance(0.2, 0, 30));
    expect(sharedPlayerHitChance(0.5, 0, 30)).toBeGreaterThan(sharedPlayerHitChance(0.5, 6, 30));
  });
});

describe('Played for both: ranked round counters', () => {
  const answer = (s: SharedPlayerState, seat: number, text: string, now: number) => submitAnswer(s, content, seat, { type: 'answer', round: s.round, attempt: s.attempts[seat], text }, now).state;
  const open = (): SharedPlayerState => tick(withRoundCounters(startMatch(2, 0, { locales: ['en', 'en'], russianVersion: null })), COUNTDOWN_MS);
  const name = (n: number) => PLAYERS[n].name;

  it('a seat that scored is not charged for rounds it had no name for; a seat without a point answers for every round', () => {
    // Round 0: seat 0 answers right at once; seat 1 never typed.
    let s = answer(open(), 0, name(0), COUNTDOWN_MS + 2_000);
    // Inside the tie window the round already counts as played (a walk-out now does not take it from its winner).
    expect([s.phase, roundsPlayed(s)]).toEqual(['settle', 1]);
    s = tick(s, s.deadline);
    expect([s.phase, roundsPlayed(s)]).toEqual(['reveal', 1]);
    expect(participationOf(s)).toEqual([{ attempted: 1, total: 1, scored: true }, { attempted: 0, total: 1, scored: false }]);
    // Round 1: nobody answers.
    s = tick(s, s.deadline); s = tick(s, s.deadline); s = tick(s, s.deadline);
    expect(s.phase).toBe('reveal');
    expect(participationOf(s)).toEqual([{ attempted: 1, total: 1, scored: true }, { attempted: 0, total: 1, scored: false }]);
    // Round 2: seat 0 answers late in the race: seat 1 had its chance and did not take it.
    s = tick(s, s.deadline); s = tick(s, s.deadline);
    s = answer(s, 0, name(16), s.deadline - 3_000); s = tick(s, s.deadline);
    expect(participationOf(s)[1]).toEqual({ attempted: 0, total: 2, scored: false });
  });

  it('typing a real footballer who is wrong counts as a try, nonsense does not; one name in a match lost to nil is not every round tried', () => {
    let s = answer(open(), 1, 'xxxxqq', COUNTDOWN_MS + 1_000);
    expect(s.typed).toEqual([false, false]);
    s = answer(s, 1, name(40), COUNTDOWN_MS + 2_500);
    expect(s.typed).toEqual([false, true]);
    // The open round counts for a seat that tried it when the match ends there.
    expect(participationOf(s)[1]).toEqual({ attempted: 1, total: 1, scored: false });
    // Swept 3–0 having offered a name in the first round only: one of three.
    for (let round = 0; round < 3; round += 1) {
      s = answer(s, 0, name(round * 8), s.phase === 'race' ? s.deadline - 4_000 : s.deadline);
      s = tick(s, s.deadline);
      if (round < 2) { s = tick(s, s.deadline); s = tick(s, s.deadline); }
    }
    expect(s.scores).toEqual([3, 0]);
    // (Each round was closed late in its race, so each was a fair chance.)
    expect(participationOf(s)[1]).toEqual({ attempted: 1, total: 3, scored: false });
    expect(coinsFor(RANKED_GAMES.shared_player, { admittedAs: 'user', result: 'loss', forfeit: false, points: 0, turns: { attempted: 1, total: 3 }, scored: false }, { byForfeit: false, playedMs: 40_000, units: 3, repeatFactor: 1 }))
      .toEqual({ coins: 0, rule: 'participation' });
  });

  it('friend rooms keep no counters, and the payout rule then asks only for the play time', () => {
    const s = tick(startMatch(2, 0), COUNTDOWN_MS);
    expect(s.typed).toBeUndefined();
    expect(participationOf(s)[0].total).toBeNull();
  });

  it('pays from three revealed rounds on (the shortest decided match), whatever the clock says', () => {
    const game = RANKED_GAMES.shared_player;
    const side = { admittedAs: 'user', result: 'win' as const, forfeit: false, points: 3, turns: { attempted: 3, total: 3 }, scored: true };
    const ctx = (units: number | null, playedMs = 31_000) => ({ byForfeit: false, playedMs, units, repeatFactor: 1 });
    expect(coinsFor(game, side, ctx(3))).toEqual({ coins: 300, rule: 'paid' });
    // Two rounds (the opponent walked out early): not yet a match.
    expect(coinsFor(game, side, ctx(2, 600_000))).toEqual({ coins: 0, rule: 'participation' });
    // The loser of a 3–0 never typed and has no point: no pay; nor has a seat handed a win by a walk-out without playing.
    expect(coinsFor(game, { ...side, points: 0, scored: false, turns: { attempted: 0, total: 1 } }, ctx(5))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, { ...side, result: 'loss', points: 0, scored: false, turns: { attempted: 0, total: 1 } }, ctx(3))).toEqual({ coins: 0, rule: 'participation' });
    // A 3–2 winner who had no name for four empty rounds is paid.
    expect(coinsFor(game, { ...side, turns: { attempted: 3, total: 3 } }, ctx(9)).coins).toBe(300);
    // A game without a unit keeps the general play time; a match with no unit count falls back to it.
    expect(coinsFor(RANKED_GAMES.tenable, side, ctx(null)).rule).toBe('participation');
    expect(coinsFor(game, side, ctx(null, 61_000)).rule).toBe('paid');
    expect(sharedPlayerOnlineEngine.unitsPlayed!(play(7, [0.6, 0.6]).state)).toBeGreaterThanOrEqual(3);
  });

  it('swept by a fast opponent: the rounds closed within seconds are not held against the loser, but half the match is', () => {
    let s = open();
    for (let round = 0; round < 3; round += 1) {
      // Seat 1 offers a real (wrong) name in the first two rounds; seat 0 answers right two seconds in.
      if (round < 2) s = answer(s, 1, name(79), s.deadline - RACE_MS + 1_000);
      s = answer(s, 0, name(round * 8), s.deadline - RACE_MS + 2_000);
      s = tick(s, s.deadline);
      if (round < 2) { s = tick(s, s.deadline); s = tick(s, s.deadline); }
    }
    expect(s.scores).toEqual([3, 0]);
    // Two of three tried, none held against it beyond those: every fair round tried: the loss pays.
    expect(participationOf(s)[1]).toEqual({ attempted: 2, total: 2, scored: false });
  });

  it('a quitter cannot deny a 2–0 leader: two rounds won by the seat that stayed count as a match; two won by the leaver do not', () => {
    let s = open();
    for (let round = 0; round < 2; round += 1) {
      s = answer(s, 0, name(round * 8), s.deadline - 4_000);
      s = tick(s, s.deadline); s = tick(s, s.deadline); s = tick(s, s.deadline);
    }
    expect(s.scores).toEqual([2, 0]);
    expect(matchUnits(seatsChanged(s, [{ seat: 1, change: 'leave' }]))).toBe(3);
    expect(matchUnits(seatsChanged(s, [{ seat: 0, change: 'leave' }]))).toBe(2);
  });

  it('a footballer found in the tie window when the opponent walks out counts as scoring', () => {
    let s = answer(open(), 1, name(0), COUNTDOWN_MS + 6_000);
    expect(s.phase).toBe('settle');
    s = seatsChanged(s, [{ seat: 0, change: 'leave' }]);
    expect(participationOf(s)[1]).toMatchObject({ scored: true });
  });
});

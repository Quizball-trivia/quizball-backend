import { randomBytes } from 'node:crypto';
import { seededRng } from '../../duel/duel.rng.js';
import { DuelRuleError, type DuelEngine, type DuelLocale, type Seat, type Step } from '../../duel/duel.types.js';
import type { RoomEngine, RoomEngineStanding, RoomEngineState, RoomPoolPick, RoomSeatChange } from '../room.engine.js';
import type { RoomGameId } from '../room.types.js';

/**
 * A "duel" game's rules (src/modules/duel/engines: pure, two seats, a phase clock) presented as a room engine, so the
 * game gets ranked tables on the room runtime: the online queue, computer seats and the rank layer. Friend duels stay
 * on the duel runtime; nothing of the rules is rewritten here.
 *
 * What the room side adds: the absolute deadline of the engine's phase clock; the match's own random stream (seed and
 * counter in the state, as the duel runtime keeps them); and seats that leave: a ranked table ends the moment one
 * walks out (a result once something was played, the leaver last; before that a cancelled match, which the rated
 * outcome reads as a forfeit). Leaving once the last round's answer is on screen changes nothing: the score stands.
 */
export interface DuelRoomState<S> extends RoomEngineState {
  inner: S;
  /** Length of the open phase's window (an outage gives the same window again). */
  ms: number;
  seed: string;
  draws: number;
  /** Seats that walked out while the match was open. */
  left: boolean[];
  ended: 'over' | 'cancelled' | null;
  /** What the game's spec counts across the match for the payout (the engine's own state may forget it between rounds). */
  counts?: number[][];
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Content names the game the spec belongs to.
export interface DuelRoomSpec<_Content, S> {
  /** Picks and orders one match's content from the pool; null when it cannot be dealt. */
  deal(pick: RoomPoolPick): Promise<{ itemIds: string[]; content: unknown } | null>;
  /** Rounds (or the game's own unit) played so far; `left`: the seats that walked out. */
  unitsPlayed(inner: S, left: readonly boolean[]): number;
  /** The rated outcome is given places without points (a game where a point can come from the other seat's failure). */
  placesOnly?: boolean;
  /** The result can no longer change (the last round's answer is on screen). */
  decided(inner: S): boolean;
  participation(inner: S, counts: number[][] | undefined): Array<{ attempted: number; total: number | null; scored: boolean }>;
  /** Counters kept beside the engine's state: called after every engine step with the state before and after it. */
  count?(before: S, after: S, counts: number[][]): number[][];
  /** The counters a match starts with (required with `count`). */
  counts?: () => number[][];
}

export function duelAsRoom<Content, S, C>(engine: DuelEngine<Content, S, C>, spec: DuelRoomSpec<Content, S>, version = 1): RoomEngine<Content, DuelRoomState<S>, C, null> {
  const over = (s: DuelRoomState<S>) => s.ended !== null || engine.outcome(s.inner) !== null;
  /** The room state after an engine step taken at `nowMs`. */
  const stepped = (s: DuelRoomState<S>, step: Step<S>, draws: number, nowMs: number): DuelRoomState<S> => {
    const clock = step.phase === 'keep' ? { deadline: s.deadline, ms: s.ms } : step.phase === null ? { deadline: nowMs, ms: s.ms } : { deadline: nowMs + step.phase.ms, ms: step.phase.ms };
    const counts = spec.count && s.counts ? { counts: spec.count(s.inner, step.state, s.counts) } : {};
    return { ...s, ...clock, ...counts, inner: step.state, draws, ended: step.phase === null || engine.outcome(step.state) !== null ? 'over' : null };
  };
  const ctx = (s: DuelRoomState<S>, nowMs: number) => {
    const stream = seededRng(s.seed, s.draws);
    return { stream, ctx: { rng: stream.rng, remainingMs: Math.max(0, s.deadline - nowMs) } };
  };
  const quitter = (s: DuelRoomState<S>): number | null => {
    const walked = s.left.flatMap((l, seat) => (l ? [seat] : []));
    if (walked.length === 1) return walked[0];
    return walked.length === 0 ? engine.outcome(s.inner)?.idle ?? null : null;
  };

  return {
    game: engine.game as RoomGameId,
    version,
    commandSchema: engine.commandSchema,

    // (The parser's error can quote an answer: it is swallowed, never logged.)
    parseContent(raw) { try { return engine.parseContent(raw); } catch { return null; } },
    parseOptions: (raw) => (raw === null || raw === undefined ? null : undefined),
    deal: (pick) => spec.deal(pick),

    start(seats, content, nowMs) {
      if (seats !== 2) throw new Error('A duel game seats exactly two');
      const seed = randomBytes(16).toString('hex');
      const stream = seededRng(seed, 0);
      const step = engine.start(content, { rng: stream.rng, remainingMs: 0 });
      const base: DuelRoomState<S> = { inner: step.state, deadline: nowMs, ms: 0, seed, draws: 0, status: ['in', 'in'], left: [false, false], ended: null, ...(spec.counts ? { counts: spec.counts() } : {}) };
      // (The opening step is no move: nothing is counted for it.)
      return { ...stepped({ ...base, counts: undefined }, step, stream.used(), nowMs), ...(spec.counts ? { counts: spec.counts() } : {}) };
    },

    tick(state, content, nowMs) {
      if (over(state) || nowMs < state.deadline) return state;
      const { stream, ctx: c } = ctx(state, nowMs);
      try {
        return stepped(state, engine.expire(state.inner, content, c), stream.used(), nowMs);
      } catch (error) {
        // A rule refusal here is an engine fault no player caused. It must not throw under the match lock, nor leave a
        // deadline in the past (the clock would fire again at once, for ever): the match ends as cancelled.
        if (error instanceof DuelRuleError) return { ...state, ended: 'cancelled', deadline: nowMs };
        throw error;
      }
    },

    afterOutage: (state, _content, nowMs) => (over(state) || state.ms <= 0 ? state : { ...state, deadline: nowMs + state.ms }),

    seatsChanged(state, changes: readonly RoomSeatChange[], nowMs) {
      const status = state.status.slice();
      const left = state.left.slice();
      const open = !over(state) && !spec.decided(state.inner);
      for (const { seat, change } of changes) {
        if (status[seat] === 'withdrawn') continue;
        status[seat] = change === 'leave' ? 'withdrawn' : change === 'away' ? 'away' : 'in';
        if (change === 'leave' && open) left[seat] = true;
      }
      const next = { ...state, status, left };
      if (!open || !left.some(Boolean)) return next;
      // One walked out: a result when something was played, else nothing was (cancelled). Both gone: cancelled.
      const both = left.every(Boolean);
      return { ...next, ended: both || spec.unitsPlayed(state.inner, [false, false]) === 0 ? 'cancelled' : 'over', deadline: nowMs };
    },

    apply(state, content, seat, command, nowMs) {
      if (over(state)) return { state, error: 'match_over' };
      if (state.status[seat] === 'withdrawn') return { state, error: 'left_match' };
      // Same boundary as tick(): at the deadline the phase is over, whichever runs first.
      if (nowMs >= state.deadline) return { state, error: 'not_open' };
      const { stream, ctx: c } = ctx(state, nowMs);
      try {
        return { state: stepped(state, engine.apply(state.inner, content, seat as Seat, command, c), stream.used(), nowMs) };
      } catch (error) {
        if (error instanceof DuelRuleError) return { state, error: error.code };
        throw error;
      }
    },

    terminal: (state) => (state.ended === 'cancelled' ? 'cancelled' : over(state) ? 'completed' : null),

    standings(state): RoomEngineStanding[] {
      const scores = engine.scores(state.inner);
      const out = quitter(state);
      const rows = [0, 1].map((seat) => ({ seat, points: scores[seat], quit: seat === out }));
      rows.sort((a, b) => Number(a.quit) - Number(b.quit) || b.points - a.points || a.seat - b.seat);
      const level = out === null && scores[0] === scores[1];
      return rows.map((r, i) => ({ seat: r.seat, points: spec.placesOnly ? 0 : r.points, roundWins: 0, place: level ? 1 : i + 1 }));
    },

    forfeited: (state) => [0, 1].map((seat) => quitter(state) === seat),
    participation: (state) => spec.participation(state.inner, state.counts),
    unitsPlayed: (state) => spec.unitsPlayed(state.inner, state.left),

    // Content gaps the applied command revealed (Clues and Último feed the Content Fixer from them).
    gaps: engine.gaps ? (before, after, content, seat, command) => engine.gaps!(before.inner, after.inner, content, seat as Seat, command) : undefined,

    view(state, content, seat, locale) {
      const inner = engine.view(state.inner, content, seat as Seat, locale as DuelLocale) as Record<string, unknown>;
      return {
        ...inner,
        seatStatus: state.status,
        over: over(state),
        standings: over(state) ? this.standings(state) : null,
        deadline: over(state) ? null : new Date(state.deadline).toISOString(),
        ...(over(state) && engine.review ? { review: engine.review(state.inner, content, locale as DuelLocale) } : {}),
      };
    },
  };
}

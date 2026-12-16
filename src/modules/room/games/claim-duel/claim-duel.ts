import { z } from 'zod';
import { mergeLocalizedAcceptedAnswers } from '../../../../lib/localization.js';
import { normalizeAnswer } from '../../../daily-challenges/verified/answer-matching.js';
import type { RoomEngine, RoomEngineStanding, RoomEngineState, RoomSeatChange, RoomSeatStatus } from '../../room.engine.js';

/**
 * What Countdown and Career Path duels share: two seats race for the same answers, whoever says one first takes it.
 * The questions are the published ones the daily challenges play (see room.repo's question pools).
 */

export const CLAIM_SEATS = 2;
export type ClaimEnd = 'over' | 'cancelled';
export interface ClaimState<P extends string> extends RoomEngineState { phase: P | ClaimEnd }

/** A text per language as the question holds it (any set of languages; English is the fallback). */
export const textsSchema = z.record(z.string().max(400)).refine((t) => Object.values(t).some((v) => v.trim().length > 0), 'Empty text');
export type Texts = z.infer<typeof textsSchema>;
export const textIn = (texts: Texts, locale: string): string =>
  texts[locale]?.trim() || texts.en?.trim() || Object.values(texts).find((v) => v.trim()) || '';

/** Everything a player may type for an answer: the accepted spellings and its name in every language. */
export const acceptedOf = (accepted: readonly string[], display: Texts): string[] => mergeLocalizedAcceptedAnswers(accepted, display);

/** Words that stand in many names and name nobody alone. */
const PARTICLES = new Set(['de', 'da', 'do', 'di', 'du', 'dos', 'das', 'del', 'della', 'der', 'den', 'des', 'van', 'von', 'ter', 'ten', 'the', 'el', 'al', 'la', 'le', 'los', 'las', 'ben', 'bin', 'ibn', 'abu', 'jr', 'fc', 'cf', 'ac', 'sc', 'san', 'and']);
/**
 * A text worth judging in a race: the dailies accept any whole word of a name, so in a match against someone a bare
 * particle ("van") or a letter or two would take an answer nobody named. A full accepted spelling always counts.
 */
export function isRealGuess(text: string, accepted: ReadonlyArray<readonly string[]>): boolean {
  const said = normalizeAnswer(text);
  if (!said) return false;
  const words = said.split(' ').filter((w) => !PARTICLES.has(w));
  if (words.some((w) => w.length >= 3)) return true;
  return accepted.some((list) => list.some((a) => normalizeAnswer(a) === said));
}

/**
 * Fewer than two seats left: the one who stayed wins while they are here; if they are away too, the match waits for
 * them (back wins it, their absence running out cancels it). Nobody left cancels.
 */
function settleTerminal<P extends string, S extends ClaimState<P>>(s: S): S {
  if (s.phase === 'over' || s.phase === 'cancelled') return s;
  const live = s.status.flatMap((st, seat) => (st === 'withdrawn' ? [] : [seat]));
  if (live.length >= CLAIM_SEATS) return s;
  if (live.length === 0) return { ...s, phase: 'cancelled' };
  return s.status[live[0]] === 'in' ? { ...s, phase: 'over' } : s;
}

/** Seat changes that arrive together, then one terminal check (everyone leaving at once cancels). */
export function claimSeatsChanged<P extends string, S extends ClaimState<P>>(s: S, changes: readonly RoomSeatChange[]): S {
  if (s.phase === 'over' || s.phase === 'cancelled') return s;
  const status: RoomSeatStatus[] = [...s.status];
  for (const { seat, change } of changes) {
    if (status[seat] === 'withdrawn') continue;
    status[seat] = change === 'leave' ? 'withdrawn' : change === 'away' ? 'away' : 'in';
  }
  return settleTerminal<P, S>({ ...s, status });
}

/** The last player standing is away: the end waits for them. */
export const loneAway = (status: readonly RoomSeatStatus[]): boolean => {
  const live = status.filter((st) => st !== 'withdrawn');
  return live.length === 1 && live[0] === 'away';
};

/** Points first; equal points share a place; a seat that left ranks below the one that stayed. */
export function claimStandings(status: readonly RoomSeatStatus[], points: readonly number[], wins: readonly number[]): RoomEngineStanding[] {
  const order = status.map((st, seat) => ({ seat, out: st === 'withdrawn', points: points[seat] }))
    .sort((a, b) => Number(a.out) - Number(b.out) || b.points - a.points || a.seat - b.seat);
  const place = new Map<number, number>();
  order.forEach((x, i) => {
    const prev = order[i - 1];
    place.set(x.seat, prev && prev.out === x.out && prev.points === x.points ? place.get(prev.seat)! : i + 1);
  });
  return status.map((_, seat) => ({ seat, points: points[seat], roundWins: wins[seat], place: place.get(seat)! }));
}

/**
 * The friend room's seat rule as a ranked table plays it: a walk-out ends it at once, the seat that stayed winning even
 * while it is only away (waiting for it and then cancelling would erase the leaver's loss). `decided`: the last round
 * is on screen, so the score stands whoever closes the page now.
 */
export function rankedSeatsChanged<Content, P extends string, S extends ClaimState<P>, C>(engine: RoomEngine<Content, S, C, null>, decided: (s: S) => boolean): RoomEngine<Content, S, C, null>['seatsChanged'] {
  return (state, changes, nowMs) => {
    if (state.phase !== 'over' && state.phase !== 'cancelled' && decided(state) && changes.some((c) => c.change === 'leave')) return { ...state, phase: 'over' };
    const next = engine.seatsChanged(state, changes, nowMs);
    if (next.phase === 'over' || next.phase === 'cancelled') return next;
    const gone = next.status.filter((st) => st === 'withdrawn').length;
    return gone === 0 ? next : { ...next, phase: gone >= next.status.length ? 'cancelled' : 'over' };
  };
}

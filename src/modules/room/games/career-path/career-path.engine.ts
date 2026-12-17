import { z } from 'zod';
import { fuzzyMatchesAnswer } from '../../../daily-challenges/verified/answer-matching.js';
import type { RoomEngineStanding, RoomSeatStatus } from '../../room.engine.js';
import { claimStandings, isRealGuess, loneAway, textIn, textsSchema, type ClaimState } from '../claim-duel/claim-duel.js';

/**
 * A Career Path duel, pure: ten careers, both players looking at the same clubs. The first to name the footballer takes
 * the point; three wrong names (or a pass) and a player is out of that career; it closes when somebody names him, when
 * both are out, or at its clock. The name is shown to both then.
 */

export const CP_CAREERS = 10;
export const CP_TRIES = 3;
export const INTRO_MS = 3_000;
export const CAREER_MS = 25_000;
export const REVEAL_MS = 5_000;
/** A deadline this far overdue is an outage: the open career gets a fresh window. */
export const OUTAGE_MS = 5_000;

const careerSchema = z.object({
  id: z.string().min(1).max(64),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  clubs: z.array(textsSchema).min(2).max(20),
  answer: textsSchema,
  accepted: z.array(z.string()).min(1),
}).strict();
export type Career = z.infer<typeof careerSchema>;
export const careerPathPackSchema = z.object({ careers: z.array(careerSchema).length(CP_CAREERS) }).strict()
  .refine((p) => new Set(p.careers.map((c) => c.id)).size === p.careers.length, 'A career appears twice');
export type CareerPathContent = z.infer<typeof careerPathPackSchema>;

const career = z.number().int().min(0).max(CP_CAREERS - 1);
/** `n`: the tries the sender had used: the same guess arriving twice is judged once. */
export const careerPathCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('guess'), career, n: z.number().int().min(0).max(CP_TRIES - 1), text: z.string().trim().min(1).max(60) }).strict(),
  z.object({ type: z.literal('pass'), career }).strict(),
]);
export type CareerPathCommand = z.infer<typeof careerPathCommandSchema>;

/** How a career ended: who named him (null: nobody) and each seat's tries and pass. */
/** `guesses`: what each seat typed, in order (absent on careers stored before it was kept). */
export interface CpResult { career: number; winner: number | null; tries: number[]; passed: boolean[]; guesses?: string[][] }
export interface CareerPathState extends ClaimState<'intro' | 'career' | 'reveal'> {
  career: number;
  tries: number[];
  passed: boolean[];
  /** What each seat typed on the open career: shown to nobody before the match is over. */
  guesses?: string[][];
  results: CpResult[];
}

export function startMatch(seats: number, nowMs: number): CareerPathState {
  if (seats !== 2) throw new Error('A Career Path duel needs 2 admitted seats');
  return { phase: 'intro', career: 0, deadline: nowMs + INTRO_MS, status: ['in', 'in'], tries: [0, 0], passed: [false, false], guesses: [[], []], results: [] };
}

const open = (s: CareerPathState, index: number, nowMs: number): CareerPathState =>
  ({ ...s, phase: 'career', career: index, deadline: nowMs + CAREER_MS, tries: [0, 0], passed: [false, false], guesses: [[], []] });
const close = (s: CareerPathState, winner: number | null, nowMs: number): CareerPathState =>
  ({ ...s, phase: 'reveal', deadline: nowMs + REVEAL_MS, results: [...s.results, { career: s.career, winner, tries: s.tries, passed: s.passed, ...(s.guesses ? { guesses: s.guesses } : {}) }] });

export const isOut = (s: CareerPathState, seat: number): boolean => s.status[seat] === 'withdrawn' || s.passed[seat] || s.tries[seat] >= CP_TRIES;
export const totals = (s: CareerPathState): number[] => s.status.map((_, seat) => s.results.filter((r) => r.winner === seat).length);

export function tick(s: CareerPathState, content: CareerPathContent, nowMs: number): CareerPathState {
  if (s.phase === 'intro') return nowMs >= s.deadline ? open(s, 0, nowMs) : s;
  if (s.phase === 'career') {
    if (nowMs - s.deadline > OUTAGE_MS) return { ...s, deadline: nowMs + CAREER_MS };
    return nowMs >= s.deadline || s.status.every((_, seat) => isOut(s, seat)) ? close(s, null, nowMs) : s;
  }
  if (s.phase === 'reveal' && nowMs >= s.deadline) {
    if (s.career + 1 < content.careers.length) return open(s, s.career + 1, nowMs);
    return loneAway(s.status) ? { ...s, deadline: nowMs + REVEAL_MS } : { ...s, phase: 'over' };
  }
  return s;
}

export const afterOutage = (s: CareerPathState, nowMs: number): CareerPathState => (s.phase === 'career' ? { ...s, deadline: nowMs + CAREER_MS } : s);

export const isRight = (c: Career, text: string): boolean => isRealGuess(text, [c.accepted]) && fuzzyMatchesAnswer(text, c.accepted);

export function applyCommand(s: CareerPathState, content: CareerPathContent, seat: number, cmd: CareerPathCommand, nowMs: number): { state: CareerPathState; error?: string } {
  if (s.phase !== 'career' || nowMs >= s.deadline) return { state: s, error: 'not_open' };
  if (cmd.career !== s.career) return { state: s, error: 'stale_career' };
  if (s.status[seat] === 'withdrawn') return { state: s, error: 'withdrawn' };
  if (isOut(s, seat)) return { state: s, error: 'out_of_tries' };
  if (cmd.type === 'pass') return { state: { ...s, passed: s.passed.map((p, x) => p || x === seat) } };
  if (cmd.n !== s.tries[seat]) return { state: s, error: 'stale_guess' };
  const next = {
    ...s, tries: s.tries.map((t, x) => (x === seat ? t + 1 : t)),
    ...(s.guesses ? { guesses: s.guesses.map((said, x) => (x === seat ? [...said, cmd.text] : said)) } : {}),
  };
  return { state: isRight(content.careers[s.career], cmd.text) ? close(next, seat, nowMs) : next };
}

export const standings = (s: CareerPathState): RoomEngineStanding[] => claimStandings(s.status, totals(s), totals(s));

export interface CareerPathView {
  phase: 'intro' | 'career' | 'reveal' | 'over';
  career: number;
  totalCareers: number;
  careerMs: number;
  maxTries: number;
  /** The clubs in order; `matchName` is the English name, for the crest. */
  current: { id: string; clubs: Array<{ label: string; matchName: string }> } | null;
  seats: Array<{ seat: number; status: RoomSeatStatus; score: number; tries: number; passed: boolean; out: boolean }>;
  mySeat: number;
  reveal: { career: number; name: string; winner: number | null } | null;
  /** Who took each closed career (null: nobody), with the footballer's name. */
  results: Array<{ career: number; name: string; winner: number | null }>;
  standings: RoomEngineStanding[] | null;
  deadline: string | null;
  /** Once the match is over: every closed career, with its clubs and what each seat typed. */
  review?: Array<{ name: string; clubs: string[]; winner: number | null; guesses: string[][]; passed: boolean[] }>;
}

/** What `seat` sees: the clubs of the open career, never the footballer (nor a wrong name the other player tried). */
export function viewOf(s: CareerPathState, content: CareerPathContent, seat: number, locale: string): CareerPathView {
  const ended = s.phase === 'over' || s.phase === 'cancelled';
  // (The last career stays in view behind the result.)
  const showing = s.phase === 'career' || s.phase === 'reveal' || (s.phase === 'over' && s.results.length > 0);
  const score = totals(s);
  const told = s.results.map((r) => ({ career: r.career, name: textIn(content.careers[r.career].answer, locale), winner: r.winner }));
  return {
    phase: s.phase === 'cancelled' ? 'over' : s.phase,
    career: s.career,
    totalCareers: content.careers.length,
    careerMs: CAREER_MS,
    maxTries: CP_TRIES,
    current: showing ? { id: content.careers[s.career].id, clubs: content.careers[s.career].clubs.map((c) => ({ label: textIn(c, locale), matchName: textIn(c, 'en') })) } : null,
    seats: s.status.map((status, x) => ({ seat: x, status, score: score[x], tries: s.tries[x], passed: s.passed[x], out: isOut(s, x) })),
    mySeat: seat,
    reveal: s.phase === 'reveal' ? told[told.length - 1] : null,
    results: told,
    standings: ended ? standings(s) : null,
    deadline: ended ? null : new Date(s.deadline).toISOString(),
    ...(ended ? {
      review: s.results.map((r) => ({
        name: textIn(content.careers[r.career].answer, locale), clubs: content.careers[r.career].clubs.map((c) => textIn(c, locale)), winner: r.winner,
        guesses: r.guesses ?? s.status.map(() => []), passed: r.passed,
      })),
    } : {}),
  };
}

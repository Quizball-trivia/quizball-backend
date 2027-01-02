import { z } from 'zod';
import type { CountdownGroup } from '../../../daily-challenges/verified/answer-matching.js';
import { readCountdown } from '../../../daily-challenges/verified/countdown.read.js';
import type { RoomEngineStanding, RoomSeatStatus } from '../../room.engine.js';
import { claimStandings, isRealGuess, loneAway, textIn, textsSchema, type ClaimState } from '../claim-duel/claim-duel.js';

/**
 * A Countdown duel, pure: three lists, one at a time, both players on the same one. Whoever names an answer first takes
 * it; a list closes at its clock or when every answer is taken; the answers nobody named come out only then. Most
 * answers over the three lists wins.
 */

export const CD_LISTS = 3;
export const INTRO_MS = 3_000;
export const LIST_MS = 45_000;
export const REVEAL_MS = 7_000;
/** A deadline this far overdue is an outage: the open list gets a fresh window. */
export const OUTAGE_MS = 5_000;
export const CD_MIN_ANSWERS = 5;
export const CD_MAX_ANSWERS = 60;

const listSchema = z.object({
  id: z.string().min(1).max(64),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  prompt: textsSchema,
  answers: z.array(z.object({ display: textsSchema, accepted: z.array(z.string()).min(1) }).strict()).min(CD_MIN_ANSWERS).max(CD_MAX_ANSWERS),
}).strict();
export type CountdownList = z.infer<typeof listSchema>;
export const countdownPackSchema = z.object({ lists: z.array(listSchema).length(CD_LISTS) }).strict()
  .refine((p) => new Set(p.lists.map((l) => l.id)).size === p.lists.length, 'A list appears twice');
export type CountdownContent = z.infer<typeof countdownPackSchema>;

/** `n`: how many answers of this list the sender had taken when they typed it (their screen waits for more than that). */
export const countdownCommandSchema = z.object({
  type: z.literal('name'), list: z.number().int().min(0).max(CD_LISTS - 1), n: z.number().int().min(0).max(CD_MAX_ANSWERS), text: z.string().trim().min(1).max(60),
}).strict();
export type CountdownCommand = z.infer<typeof countdownCommandSchema>;

/** One taken answer: which, and by whom. */
export interface CdClaim { seat: number; answer: number }
export interface CountdownState extends ClaimState<'intro' | 'list' | 'reveal'> {
  list: number;
  /** The claims of every list opened so far, in the order they were made; the last one is the list on screen. */
  claims: CdClaim[][];
  /** Lists played to their end (a walk-out leaves the open one unfinished, whatever the phase says then). */
  closed: number;
  /** When each seat last took an answer on the open list (its opening before that). */
  since: number[];
}

export function startMatch(seats: number, nowMs: number): CountdownState {
  if (seats !== 2) throw new Error('A Countdown duel needs 2 admitted seats');
  return { phase: 'intro', list: 0, deadline: nowMs + INTRO_MS, status: ['in', 'in'], claims: [], closed: 0, since: [nowMs, nowMs] };
}

const openList = (s: CountdownState, list: number, nowMs: number): CountdownState =>
  ({ ...s, phase: 'list', list, deadline: nowMs + LIST_MS, claims: [...s.claims, []], since: [nowMs, nowMs] });

const current = (s: CountdownState): CdClaim[] => s.claims[s.list] ?? [];
export const totals = (s: CountdownState): number[] => s.status.map((_, seat) => s.claims.reduce((n, list) => n + list.filter((c) => c.seat === seat).length, 0));
/** Lists each seat won outright. */
export const listWins = (s: CountdownState): number[] => s.status.map((_, seat) => s.claims.filter((list) => {
  const mine = list.filter((c) => c.seat === seat).length;
  return mine > list.length - mine;
}).length);

const close = (s: CountdownState, nowMs: number): CountdownState => ({ ...s, phase: 'reveal', closed: s.closed + 1, deadline: nowMs + REVEAL_MS });

export function tick(s: CountdownState, content: CountdownContent, nowMs: number): CountdownState {
  if (s.phase === 'intro') return nowMs >= s.deadline ? openList(s, 0, nowMs) : s;
  if (s.phase === 'list') {
    if (nowMs - s.deadline > OUTAGE_MS) return { ...s, deadline: nowMs + LIST_MS };
    return nowMs >= s.deadline || current(s).length >= content.lists[s.list].answers.length ? close(s, nowMs) : s;
  }
  if (s.phase === 'reveal' && nowMs >= s.deadline) {
    if (s.list + 1 < content.lists.length) return openList(s, s.list + 1, nowMs);
    return loneAway(s.status) ? { ...s, deadline: nowMs + REVEAL_MS } : { ...s, phase: 'over' };
  }
  return s;
}

export const afterOutage = (s: CountdownState, nowMs: number): CountdownState => (s.phase === 'list' ? { ...s, deadline: nowMs + LIST_MS } : s);

const groupsOf = new WeakMap<CountdownList, CountdownGroup[]>();

/** The answer `text` names on a list, taken or not; null when it names none (or could be several). */
export function answerNamed(list: CountdownList, text: string): number | null {
  if (!isRealGuess(text, list.answers.map((a) => a.accepted))) return null;
  let groups = groupsOf.get(list);
  if (!groups) groupsOf.set(list, (groups = list.answers.map((a, i) => ({ id: String(i), acceptedAnswers: a.accepted }))));
  // (A room sends no half-typed names: the player sent this one.)
  const id = readCountdown(text, groups, [], undefined, true);
  return id === null ? null : Number(id);
}

export function applyCommand(s: CountdownState, content: CountdownContent, seat: number, cmd: CountdownCommand, nowMs: number): { state: CountdownState; error?: string } {
  if (s.phase !== 'list' || nowMs >= s.deadline) return { state: s, error: 'not_open' };
  if (cmd.list !== s.list) return { state: s, error: 'stale_list' };
  if (s.status[seat] === 'withdrawn') return { state: s, error: 'withdrawn' };
  const answer = answerNamed(content.lists[s.list], cmd.text);
  if (answer === null) return { state: s, error: 'not_on_list' };
  return claim(s, seat, answer, nowMs);
}

export function claim(s: CountdownState, seat: number, answer: number, nowMs: number): { state: CountdownState; error?: string } {
  const taken = current(s);
  const by = taken.find((c) => c.answer === answer);
  if (by) return { state: s, error: by.seat === seat ? 'already_yours' : 'already_taken' };
  return {
    state: {
      ...s,
      claims: s.claims.map((list, i) => (i === s.list ? [...list, { seat, answer }] : list)),
      since: s.since.map((t, x) => (x === seat ? nowMs : t)),
    },
  };
}

export const standings = (s: CountdownState): RoomEngineStanding[] => claimStandings(s.status, totals(s), listWins(s));

export interface CountdownView {
  phase: 'intro' | 'list' | 'reveal' | 'over';
  list: number;
  totalLists: number;
  listMs: number;
  current: { id: string; prompt: string; answers: number } | null;
  /** The answers taken on this list, oldest first. */
  claims: Array<{ seat: number; name: string }>;
  /** After the list closed: the answers nobody named. */
  missed: string[] | null;
  seats: Array<{ seat: number; status: RoomSeatStatus; score: number; here: number }>;
  mySeat: number;
  /** Answers per seat, per closed list. */
  results: number[][];
  standings: RoomEngineStanding[] | null;
  deadline: string | null;
  /** Once the match is over: every closed list, with who named what and the answers nobody named. */
  review?: Array<{ prompt: string; claims: Array<{ seat: number; name: string }>; missed: string[] }>;
}

/** What `seat` sees: an open list shows how many answers it has, never one nobody has named. */
export function viewOf(s: CountdownState, content: CountdownContent, seat: number, locale: string): CountdownView {
  const ended = s.phase === 'over' || s.phase === 'cancelled';
  // (The last list stays in view behind the result.)
  const showing = s.claims.length > 0 && s.phase !== 'cancelled';
  const list = content.lists[s.list];
  const taken = current(s);
  const score = totals(s);
  const named = new Set(taken.map((c) => c.answer));
  const closed = s.claims.slice(0, s.closed);
  return {
    phase: s.phase === 'cancelled' ? 'over' : s.phase,
    list: s.list,
    totalLists: content.lists.length,
    listMs: LIST_MS,
    current: showing ? { id: list.id, prompt: textIn(list.prompt, locale), answers: list.answers.length } : null,
    claims: showing ? taken.map((c) => ({ seat: c.seat, name: textIn(list.answers[c.answer].display, locale) })) : [],
    missed: s.phase === 'reveal' ? list.answers.flatMap((a, i) => (named.has(i) ? [] : [textIn(a.display, locale)])) : null,
    seats: s.status.map((status, x) => ({ seat: x, status, score: score[x], here: taken.filter((c) => c.seat === x).length })),
    mySeat: seat,
    results: closed.map((claims) => s.status.map((_, x) => claims.filter((c) => c.seat === x).length)),
    standings: ended ? standings(s) : null,
    deadline: ended ? null : new Date(s.deadline).toISOString(),
    ...(ended ? {
      review: closed.map((claims, i) => {
        const { prompt, answers } = content.lists[i];
        const said = new Set(claims.map((c) => c.answer));
        return {
          prompt: textIn(prompt, locale), claims: claims.map((c) => ({ seat: c.seat, name: textIn(answers[c.answer].display, locale) })),
          missed: answers.flatMap((a, x) => (said.has(x) ? [] : [textIn(a.display, locale)])),
        };
      }),
    } : {}),
  };
}

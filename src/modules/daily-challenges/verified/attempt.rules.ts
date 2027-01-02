/**
 * Server-verified classic Daily Challenges (Season 3): per challenge, how the day's session (built by the existing
 * selection code, answers included) splits into a public header and server-side items, what the browser may see of an
 * item (never an answer before it closes), how each step is judged, and what the run scores. Pure: the attempt
 * service owns storage, locking and the clock. Rules mirror the browser games they replace (src/features/daily/*).
 */

import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DailyChallengeType } from '../daily-challenges.types.js';
import { fuzzyMatchesAnswer, matchesName, matchesUnseenName, normalizeAnswer } from './answer-matching.js';
import { readCountdown } from './countdown.read.js';
import { looksPrivate, storable } from '../../content-gaps/content-gaps.buffer.js';
import type { PassChainUnread } from '../pass-chain.resolve.js';
import { CD_CLUE_COSTS, freeCluesFor, isClueKey, type CdClueKey } from '../../partners/games/card-detective/cd-partner.rules.js';
import { isDeskItem } from '../local-questions.js';

export type EndCause = 'answered' | 'timeout' | 'skipped';

export interface ItemStateBase {
  resolved: boolean;
  cause?: EndCause;
  /** The player acted on this item (an answer, a guess): what makes a run "played". */
  answered?: boolean;
}

/** A step a rule judged. `runEnds`: the whole run is over after this step (Money Drop). */
export interface StepResult<S, R> {
  state: S;
  feedback: unknown;
  run?: R;
  runEnds?: boolean;
}

export interface StepContext<R> {
  index: number;
  itemCount: number;
  now: number;
  run: R;
  /** Only Pass Chain needs it: judges one typed link against the player universe. */
  passChainLink?: PassChainLinkJudge;
}

export type PassChainLinkJudge = (input: { puzzleId: string; fromPlayerId: string; targetPlayerId: string; chain?: readonly string[]; text: string }) => Promise<PassChainLinkResult>;

export interface PassChainLinkResult {
  status: 'linked' | 'noLink' | 'unknown';
  why?: PassChainUnread;
  player: { id: string; name: string; clubs: string[]; imageUrl: string | null } | null;
  viaClub: string | null;
  viaKind: 'club' | 'manager' | null;
  reachesTarget: boolean;
  targetClub: string | null;
  targetKind: 'club' | 'manager' | null;
}

export interface TypedAgainst { unit: string; answers: readonly string[]; text: string }

export interface AttemptRules<I = any, S extends ItemStateBase = any, A = any, R extends Record<string, unknown> = any> {
  type: DailyChallengeType;
  /** The legacy session's item array key (questions / rounds / squads / puzzles / cards). */
  itemsKey: string;
  build(session: Record<string, unknown>): { items: I[]; run: R };
  /** Seconds the item is open; null = the game shows no clock (the server still closes it after UNTIMED_CAP_S). */
  seconds(header: Record<string, unknown>, item: I): number | null;
  initialState(item: I, openedAt: number, header: Record<string, unknown>): S;
  /** The item as the clock has moved it by `now` (Who Am I opens clues); return `s` when nothing changed. */
  project?(item: I, s: S, now: number, header: Record<string, unknown>): S;
  /** The item's deadline when it moves with the play (Who Am I); else opened + seconds. */
  deadline?(item: I, s: S, header: Record<string, unknown>): number | null;
  view(item: I, s: S, run: R): unknown;
  action: z.ZodType<A>;
  act(item: I, s: S, action: A, ctx: StepContext<R>): StepResult<S, R> | Promise<StepResult<S, R>>;
  /** The answers a typed text was judged against, for the record of refused texts (content gaps); null for any other step. */
  typed?(item: I, action: A): TypedAgainst | null;
  /** Where the box is read while it is typed in: what stayed unmatched, asked once, when the item closes. */
  leftover?(item: I, s: S): TypedAgainst[];
  close(item: I, s: S, cause: EndCause, run: R, ctx: { index: number; itemCount: number }): { state: S; run?: R; runEnds?: boolean };
  /** The answer fields of a resolved item, named as the legacy session named them. */
  reveal(item: I, s: S): unknown;
  points(item: I, s: S): number;
  total(items: I[], states: Array<S | null>, run: R): number;
  perfect(items: I[], states: Array<S | null>, run: R, score: number): boolean;
  /** Public run state (Money Drop's bank and lifelines). */
  publicRun?(run: R): unknown;
  /** Card Detective: the per-card outcomes the completion keeps. */
  cardOutcomes?(items: I[], states: Array<S | null>): Array<{ cardId: string; solved: boolean; cluesRevealed: number; coinsLeft: number }>;
}

/** An item the game shows no clock for is still closed by the server after this long. */
export const UNTIMED_CAP_S = 30 * 60;

const text = (max = 120) => z.string().max(max);
const resolvedCount = <S extends ItemStateBase>(states: Array<S | null>) => states.filter((s) => s?.resolved).length;
const allResolved = <S extends ItemStateBase>(items: unknown[], states: Array<S | null>) => resolvedCount(states) === items.length;
const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function without<T extends Record<string, unknown>>(value: T, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...value };
  for (const key of keys) delete out[key];
  return out;
}

// --- one-answer games (True or False, Imposter, Career Path, Football Logic) ----------------------------------------

interface SingleState<T> extends ItemStateBase {
  picked?: T | null;
  correct?: boolean;
}

function singleAnswerRules<I extends Record<string, unknown>, T, A extends { type: string }>(spec: {
  type: DailyChallengeType;
  hidden: string[];
  /** Per-attempt preparation of an item (Imposter shuffles its options). */
  prepare?(item: I): I;
  action: z.ZodType<A>;
  input(action: A): T | null;
  judge(item: I, value: T): boolean;
  /** Typed games only: the answers a text is judged against. */
  accepted?(item: I): readonly string[];
  reveal(item: I): Record<string, unknown>;
}): AttemptRules<I, SingleState<T>, A, Record<string, never>> {
  return {
    type: spec.type,
    itemsKey: 'questions',
    build: (session) => ({ items: asArray<I>(session.questions).map((item) => (spec.prepare ? spec.prepare(item) : item)), run: {} }),
    seconds: (header) => num(header.secondsPerQuestion, 30),
    initialState: () => ({ resolved: false }),
    view: (item) => without(item, spec.hidden),
    action: spec.action,
    act(item, _s, action) {
      const value = spec.input(action);
      if (value === null) return { state: { resolved: true, cause: 'skipped', picked: null, correct: false }, feedback: { correct: false } };
      const correct = spec.judge(item, value);
      return { state: { resolved: true, cause: 'answered', answered: true, picked: value, correct }, feedback: { correct } };
    },
    typed(item, action) {
      const value = spec.input(action);
      return spec.accepted && typeof value === 'string' ? { unit: String(item.id), answers: spec.accepted(item), text: value } : null;
    },
    close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, correct: false } }),
    reveal: (item, s) => ({ ...spec.reveal(item), picked: s.picked ?? null, correct: s.correct === true }),
    points: (_item, s) => (s.correct ? 1 : 0),
    total: (_items, states) => states.filter((s) => s?.correct === true).length,
    perfect: (items, states) => allResolved(items, states) && states.every((s) => s?.correct === true),
  };
}

const trueFalseRules = singleAnswerRules<Record<string, unknown> & { correctAnswer: boolean }, boolean, { type: 'answer'; value: boolean | null }>({
  type: 'trueFalse',
  hidden: ['correctAnswer'],
  action: z.object({ type: z.literal('answer'), value: z.boolean().nullable() }),
  input: (action) => action.value,
  judge: (item, value) => value === item.correctAnswer,
  reveal: (item) => ({ correctAnswer: item.correctAnswer }),
});

const imposterRules = singleAnswerRules<Record<string, unknown> & { options: Array<{ id: string }>; correctOptionIds: string[] }, string[], { type: 'select'; optionIds: string[] | null }>({
  type: 'imposter',
  hidden: ['correctOptionIds'],
  // Content is authored with the right options first: the order and the ids are the attempt's own.
  prepare(item) {
    const ids = new Map(item.options.map((o) => [o.id, randomUUID()]));
    return {
      ...item,
      options: shuffle(item.options.map((o) => ({ ...o, id: ids.get(o.id)! }))),
      correctOptionIds: item.correctOptionIds.map((id) => ids.get(id) ?? id),
    };
  },
  action: z.object({ type: z.literal('select'), optionIds: z.array(z.string().min(1).max(100)).max(12).nullable() }),
  input: (action) => action.optionIds,
  judge(item, value) {
    const picked = [...new Set(value)].sort();
    const wanted = [...item.correctOptionIds].sort();
    return picked.length === wanted.length && picked.every((id, i) => id === wanted[i]);
  },
  reveal: (item) => ({ correctOptionIds: item.correctOptionIds }),
});

const careerPathRules = singleAnswerRules<Record<string, unknown> & { displayAnswer: string; acceptedAnswers: string[] }, string, { type: 'guess'; text: string | null }>({
  type: 'careerPath',
  hidden: ['displayAnswer', 'acceptedAnswers', 'explanation'],
  action: z.object({ type: z.literal('guess'), text: text().nullable() }),
  input: (action) => (action.text?.trim() ? action.text.trim() : null),
  judge: (item, value) => fuzzyMatchesAnswer(value, item.acceptedAnswers),
  accepted: (item) => item.acceptedAnswers,
  reveal: (item) => ({ displayAnswer: item.displayAnswer }),
});

const footballLogicRules = singleAnswerRules<Record<string, unknown> & { displayAnswer: string; acceptedAnswers: string[]; explanation: string | null }, string, { type: 'guess'; text: string | null }>({
  type: 'footballLogic',
  hidden: ['displayAnswer', 'acceptedAnswers', 'explanation'],
  action: z.object({ type: z.literal('guess'), text: text().nullable() }),
  input: (action) => (action.text?.trim() ? action.text.trim() : null),
  judge: (item, value) => fuzzyMatchesAnswer(value, item.acceptedAnswers),
  accepted: (item) => item.acceptedAnswers,
  reveal: (item) => ({ displayAnswer: item.displayAnswer, explanation: item.explanation ?? null }),
});

// --- Money Drop ---------------------------------------------------------------------------------------------------

interface MoneyDropItem {
  id: string;
  options: string[];
  correctAnswerIndex: number;
  clue: string | null;
  [key: string]: unknown;
}
interface MoneyDropState extends ItemStateBase {
  allocations?: number[];
  kept?: number;
  hidden?: number[];
  clueShown?: boolean;
  changed?: boolean;
}
interface MoneyDropRun extends Record<string, unknown> {
  startingMoney: number;
  bank: number;
  /** A bet the player confirmed themselves (not the timer): a run without one scores 0. */
  manual: boolean;
  fiftyUsed: boolean;
  clueUsed: boolean;
  changeUsed: boolean;
  /** The run reached its last question (not ended by a bust or an empty timeout). */
  completed: boolean;
  /** A bet the timer placed: such a run is never perfect. */
  autoBet: boolean;
}
type MoneyDropAction =
  | { type: 'bet'; allocations: number[]; auto: boolean }
  | { type: 'fiftyFifty' }
  | { type: 'clue' }
  | { type: 'change' };

const moneyDropRules: AttemptRules<MoneyDropItem, MoneyDropState, MoneyDropAction, MoneyDropRun> = {
  type: 'moneyDrop',
  itemsKey: 'questions',
  build(session) {
    const startingMoney = num(session.startingMoney, 1000);
    // Options in the attempt's own order (the bank's order is not the browser's to keep).
    const items = asArray<MoneyDropItem>(session.questions).map((item) => {
      const mixed = (q: MoneyDropItem): MoneyDropItem => {
        const order = shuffle(q.options.map((_, i) => i));
        return { ...q, options: order.map((i) => q.options[i]), correctAnswerIndex: order.indexOf(q.correctAnswerIndex) };
      };
      return isDeskItem(item) ? { ...mixed(item), spare: mixed(item.spare as MoneyDropItem) } : mixed(item);
    });
    return {
      items,
      run: { startingMoney, bank: startingMoney, manual: false, fiftyUsed: false, clueUsed: false, changeUsed: false, completed: false, autoBet: false },
    };
  },
  seconds: (header) => num(header.secondsPerQuestion, 30),
  initialState: () => ({ resolved: false }),
  view: (item, s) => ({
    ...without(item, ['correctAnswerIndex', 'clue', 'desk', 'spare', 'version']),
    hasClue: typeof item.clue === 'string' && item.clue.trim().length > 0,
    clue: s.clueShown ? item.clue : null,
    hiddenAnswers: s.hidden ?? [],
  }),
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('bet'), allocations: z.array(z.number().int().min(0).max(10_000_000)).max(8), auto: z.boolean() }),
    z.object({ type: z.literal('fiftyFifty') }),
    z.object({ type: z.literal('clue') }),
    z.object({ type: z.literal('change') }),
  ]),
  act(item, s, action, ctx) {
    const run = ctx.run;
    if (action.type === 'fiftyFifty') {
      if (run.fiftyUsed) return { state: s, feedback: { hidden: s.hidden ?? [] } };
      const wrong = shuffle(item.options.map((_, i) => i).filter((i) => i !== item.correctAnswerIndex)).slice(0, 2);
      return { state: { ...s, hidden: wrong }, run: { ...run, fiftyUsed: true }, feedback: { hidden: wrong } };
    }
    if (action.type === 'clue') {
      const has = typeof item.clue === 'string' && item.clue.trim().length > 0;
      // Only a question with a clue uses the lifeline (as in the browser game).
      if (!has || run.clueUsed) return { state: s, feedback: { clue: s.clueShown ? item.clue : null } };
      return { state: { ...s, clueShown: true }, run: { ...run, clueUsed: true }, feedback: { clue: item.clue } };
    }
    if (action.type === 'change') {
      if (run.changeUsed || ctx.index >= ctx.itemCount - 1) return { state: s, feedback: { changed: false } };
      return { state: { ...s, resolved: true, cause: 'skipped', changed: true }, run: { ...run, changeUsed: true }, feedback: { changed: true } };
    }
    const allocations = item.options.map((_, i) => action.allocations[i] ?? 0);
    const placed = allocations.reduce((sum, a) => sum + a, 0);
    const hidden = new Set(s.hidden ?? []);
    const invalid = placed > run.bank || allocations.some((a, i) => a > 0 && hidden.has(i)) || (!action.auto && placed !== run.bank);
    if (invalid) return { state: s, feedback: { rejected: true } };
    if (placed === 0) {
      // Nothing placed when the timer ran out: an absent player. The run ends and keeps the bank it had.
      return { state: { ...s, resolved: true, cause: 'timeout', allocations, kept: run.bank }, run, feedback: { kept: run.bank, correctAnswerIndex: item.correctAnswerIndex }, runEnds: true };
    }
    const kept = allocations[item.correctAnswerIndex] ?? 0;
    const last = ctx.index >= ctx.itemCount - 1;
    const next: MoneyDropRun = { ...run, bank: kept, manual: run.manual || !action.auto, autoBet: run.autoBet || action.auto, completed: last && kept > 0 };
    return {
      state: { ...s, resolved: true, cause: 'answered', answered: true, allocations, kept },
      run: next,
      feedback: { kept, correctAnswerIndex: item.correctAnswerIndex },
      runEnds: kept === 0,
    };
  },
  // The server's own timeout knows of no bet: nothing placed, the run ends with its bank.
  close: (_item, s, cause, run) => ({ state: { ...s, resolved: true, cause, kept: run.bank }, run, runEnds: cause === 'timeout' }),
  reveal: (item, s) => ({ correctAnswerIndex: item.correctAnswerIndex, clue: item.clue, kept: s.kept ?? null }),
  points: (_item, s) => s.kept ?? 0,
  total: (_items, _states, run) => (run.manual ? run.bank : 0),
  // Every question played with the player's own bet and the whole bank kept to the end.
  perfect: (_items, _states, run, score) => run.completed && run.manual && !run.autoBet && score === run.startingMoney,
  publicRun: (run) => ({ bank: run.bank, manual: run.manual, fiftyUsed: run.fiftyUsed, clueUsed: run.clueUsed, changeUsed: run.changeUsed }),
};

// --- Who Am I (clues) ----------------------------------------------------------------------------------------------

interface CluesItem {
  id: string;
  displayAnswer: string;
  acceptedAnswers: string[];
  clues: Array<{ type: string; content: string }>;
  [key: string]: unknown;
}
interface CluesState extends ItemStateBase {
  revealed: number;
  stepStartedAt: number;
  solved?: boolean;
  points?: number;
}

export const cluesPoints = (revealed: number) => Math.max(20, 100 - Math.max(0, revealed - 1) * 20);

const cluesRules: AttemptRules<CluesItem, CluesState, { type: 'guess'; text: string }, Record<string, never>> = {
  type: 'clues',
  itemsKey: 'questions',
  build: (session) => ({ items: asArray<CluesItem>(session.questions), run: {} }),
  seconds: (header, item) => num(header.secondsPerClueStep, 15) * Math.max(1, item.clues.length),
  initialState: (_item, openedAt) => ({ resolved: false, revealed: 1, stepStartedAt: openedAt }),
  project(item, s, now, header) {
    if (s.resolved) return s;
    const step = num(header.secondsPerClueStep, 15) * 1000;
    let { revealed, stepStartedAt } = s;
    while (revealed < item.clues.length && now >= stepStartedAt + step) {
      revealed += 1;
      stepStartedAt += step;
    }
    return revealed === s.revealed ? s : { ...s, revealed, stepStartedAt };
  },
  // The last clue's step ends the item.
  deadline: (item, s, header) => s.stepStartedAt + num(header.secondsPerClueStep, 15) * 1000 * (item.clues.length - s.revealed + 1),
  view: (item, s) => ({
    ...without(item, ['displayAnswer', 'acceptedAnswers', 'clues']),
    clueCount: item.clues.length,
    revealedClues: s.resolved ? item.clues.length : s.revealed,
    // Unopened clues keep their slot (and kind) but not their text.
    clues: item.clues.map((clue, i) => ({ type: clue.type, content: s.resolved || i < s.revealed ? clue.content : '' })),
  }),
  action: z.object({ type: z.literal('guess'), text: text().min(1) }),
  act(item, s, action, ctx) {
    if (matchesUnseenName(action.text, item.acceptedAnswers, item.displayAnswer, item.clues.slice(0, s.revealed).map((clue) => clue.content))) {
      const points = cluesPoints(s.revealed);
      return { state: { ...s, resolved: true, cause: 'answered', answered: true, solved: true, points }, feedback: { correct: true, points } };
    }
    if (s.revealed < item.clues.length) {
      return { state: { ...s, answered: true, revealed: s.revealed + 1, stepStartedAt: ctx.now }, feedback: { correct: false, revealed: s.revealed + 1 } };
    }
    return { state: { ...s, resolved: true, cause: 'answered', answered: true, solved: false, points: 0 }, feedback: { correct: false } };
  },
  typed: (item, action) => ({ unit: item.id, answers: item.acceptedAnswers, text: action.text }),
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, solved: s.solved ?? false, points: s.points ?? 0 } }),
  reveal: (item, s) => ({ displayAnswer: item.displayAnswer, clues: item.clues, solved: s.solved === true, points: s.points ?? 0 }),
  points: (_item, s) => s.points ?? 0,
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.points ?? 0), 0),
  perfect: (items, states) => allResolved(items, states) && states.every((s) => s?.solved === true),
};

// --- Countdown -----------------------------------------------------------------------------------------------------

/** Above what a round of typing produces (the game checks while you type), low enough to stop a guess flood. */
export const COUNTDOWN_MAX_GUESSES_PER_ROUND = 200;
const COUNTDOWN_PLAYED_ROUNDS = 2;

interface CountdownItem {
  id: string;
  prompt: string;
  answerGroups: Array<{ id: string; display: string; acceptedAnswers: string[] }>;
  [key: string]: unknown;
}
interface CountdownState extends ItemStateBase {
  found: string[];
  /** Distinct guesses tried (the game checks while you type: a repeat is free). */
  tried: string[];
  /** As typed, every guess that was refused and names no answer found before it (none in an attempt started before this was kept). */
  refused?: string[];
  /** Something like a phone number or an email was typed. */
  hidden?: boolean;
}

const countdownRules: AttemptRules<CountdownItem, CountdownState, { type: 'guess'; text: string } | { type: 'skip' }, Record<string, never>> = {
  type: 'countdown',
  itemsKey: 'rounds',
  // The daily plays two rounds whatever the config says (as the browser game always has).
  build: (session) => ({ items: asArray<CountdownItem>(session.rounds).slice(0, COUNTDOWN_PLAYED_ROUNDS), run: {} }),
  seconds: (header) => num(header.secondsPerRound, 30),
  initialState: () => ({ resolved: false, found: [], tried: [] }),
  view: (item, s) => ({
    ...without(item, ['answerGroups']),
    answerCount: item.answerGroups.length,
    found: s.found.map((id) => item.answerGroups.find((g) => g.id === id)?.display ?? ''),
  }),
  action: z.discriminatedUnion('type', [z.object({ type: z.literal('guess'), text: text(80).min(1) }), z.object({ type: z.literal('skip') })]),
  act(item, s, action) {
    if (action.type === 'skip') return { state: { ...s, resolved: true, cause: 'skipped' }, feedback: null };
    const key = normalizeAnswer(action.text);
    if (!key) return { state: s, feedback: { accepted: false } };
    const seen = s.tried.includes(key);
    if (!seen && s.tried.length >= COUNTDOWN_MAX_GUESSES_PER_ROUND) return { state: s, feedback: { accepted: false, limited: true } };
    // A guess typed is a round played, found or not (the game checks while you type, so a word, not a prefix of one).
    const next = seen ? s : { ...s, tried: [...s.tried, key], answered: s.answered || key.length >= 3 };
    const id = readCountdown(action.text, item.answerGroups, s.found);
    if (!id) {
      // Contact details typed by mistake: from then on nothing refused in this round is kept, only how many guesses it was.
      const typed = storable(action.text, 120);
      if (s.hidden || looksPrivate(typed)) return { state: { ...next, hidden: true, refused: [], tried: [...s.tried, ''].map((_, i) => `#${i}`) }, feedback: { accepted: false } };
      const known = seen || s.found.some((one) => readCountdown(action.text, item.answerGroups, s.found.filter((other) => other !== one)) === one);
      return { state: known ? next : { ...next, refused: [...(s.refused ?? []), typed] }, feedback: { accepted: false } };
    }
    // It fitted two answers at first and one now that the other is found: no refusal any more.
    const refused = s.refused?.filter((text) => normalizeAnswer(text) !== key);
    const found = [...s.found, id];
    const display = item.answerGroups.find((g) => g.id === id)?.display ?? '';
    // Every answer found ends the round early, like running out of answers to type.
    const done = found.length >= item.answerGroups.length;
    return {
      state: { ...next, found, ...(refused ? { refused } : {}), answered: true, ...(done ? { resolved: true, cause: 'answered' as const } : {}) },
      feedback: { accepted: true, display },
    };
  },
  leftover(item, s) {
    // "ron", "rona", "ronal" are one name being typed: only the longest of them was an answer.
    const whole = (key: string) => key.length >= 3 && !s.tried.some((other) => other !== key && other.startsWith(key));
    const answers = item.answerGroups.flatMap((g) => g.acceptedAnswers);
    return (s.refused ?? []).filter((text) => whole(normalizeAnswer(text))).map((text) => ({ unit: item.id, answers, text }));
  },
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause } }),
  reveal: (item, s) => ({
    answerGroups: item.answerGroups.map((g) => ({ id: g.id, display: g.display, acceptedAnswers: [] })),
    found: s.found.map((id) => item.answerGroups.find((g) => g.id === id)?.display ?? ''),
  }),
  points: (_item, s) => s.found.length,
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.found.length ?? 0), 0),
  perfect: (items, states) => allResolved(items, states) && items.every((item, i) => (states[i]?.found.length ?? 0) >= item.answerGroups.length),
};

// --- Put in Order --------------------------------------------------------------------------------------------------

interface PutInOrderItem {
  id: string;
  items: Array<{ id: string; sortValue: number; [key: string]: unknown }>;
  [key: string]: unknown;
}
interface PutInOrderState extends ItemStateBase {
  order?: string[];
  correct?: boolean;
}

export const PUT_IN_ORDER_POINTS_PER_ROUND = 100;

const putInOrderRules: AttemptRules<PutInOrderItem, PutInOrderState, { type: 'order'; itemIds: string[] }, Record<string, never>> = {
  type: 'putInOrder',
  itemsKey: 'rounds',
  // Item ids are the attempt's own: authored ids could follow the right order.
  build: (session) => ({
    items: asArray<PutInOrderItem>(session.rounds).map((round) => ({ ...round, items: round.items.map((entry) => ({ ...entry, id: randomUUID() })) })),
    run: {},
  }),
  seconds: () => null,
  initialState: () => ({ resolved: false }),
  view: (item) => ({ ...item, items: item.items.map((entry) => without(entry, ['sortValue'])) }),
  action: z.object({ type: z.literal('order'), itemIds: z.array(z.string().min(1).max(100)).max(20) }),
  act(item, s, action) {
    const ids = item.items.map((entry) => entry.id);
    const isPermutation = action.itemIds.length === ids.length && new Set(action.itemIds).size === ids.length && action.itemIds.every((id) => ids.includes(id));
    if (!isPermutation) return { state: s, feedback: { rejected: true } };
    // sort_value is the rank (1 = first in the right order), whatever the round's direction label says.
    const right = [...item.items].sort((a, b) => a.sortValue - b.sortValue).map((entry) => entry.id);
    const correct = action.itemIds.every((id, i) => id === right[i]);
    return { state: { resolved: true, cause: 'answered', answered: true, order: action.itemIds, correct }, feedback: { correct } };
  },
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, correct: false } }),
  reveal: (item, s) => ({ items: item.items.map((entry) => ({ id: entry.id, sortValue: entry.sortValue })), correct: s.correct === true }),
  points: (_item, s) => (s.correct ? PUT_IN_ORDER_POINTS_PER_ROUND : 0),
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.correct ? PUT_IN_ORDER_POINTS_PER_ROUND : 0), 0),
  perfect: (items, states) => allResolved(items, states) && states.every((s) => s?.correct === true),
};

// --- Higher or Lower -----------------------------------------------------------------------------------------------

interface HighLowItem {
  id: string;
  matchups: Array<{ id: string; leftName: string; leftValue: number; rightName: string; rightValue: number }>;
  [key: string]: unknown;
}
interface HighLowState extends ItemStateBase {
  matchupIndex: number;
  picks: Array<{ matchupId: string; side: 'left' | 'right'; correct: boolean }>;
  cleared?: boolean;
}

const highLowRules: AttemptRules<HighLowItem, HighLowState, { type: 'pick'; matchupIndex: number; side: 'left' | 'right' }, Record<string, never>> = {
  type: 'highLow',
  itemsKey: 'rounds',
  build(session) {
    // Sides are shuffled here, once: the browser shows them as served (it used to shuffle them itself).
    const items = asArray<HighLowItem>(session.rounds).map((round) => ({
      ...round,
      matchups: round.matchups.map((m) => (randomInt(2) === 0 ? m : { id: m.id, leftName: m.rightName, leftValue: m.rightValue, rightName: m.leftName, rightValue: m.leftValue })),
    }));
    return { items, run: {} };
  },
  seconds: (header) => num(header.secondsPerRound, 30),
  initialState: () => ({ resolved: false, matchupIndex: 0, picks: [] }),
  view: (item, s) => ({
    ...item,
    matchupIndex: s.matchupIndex,
    matchups: item.matchups.map((m, i) => (i < s.picks.length || s.resolved
      ? m
      : { id: m.id, leftName: m.leftName, rightName: m.rightName })),
  }),
  action: z.object({ type: z.literal('pick'), matchupIndex: z.number().int().min(0).max(100), side: z.enum(['left', 'right']) }),
  act(item, s, action) {
    // A repeated or out-of-order pick (retry, double tap) changes nothing.
    if (action.matchupIndex !== s.matchupIndex) return { state: s, feedback: null };
    const m = item.matchups[s.matchupIndex];
    if (!m) return { state: s, feedback: null };
    const [picked, other] = action.side === 'left' ? [m.leftValue, m.rightValue] : [m.rightValue, m.leftValue];
    const correct = picked >= other;
    const picks = [...s.picks, { matchupId: m.id, side: action.side, correct }];
    const feedback = { correct, leftValue: m.leftValue, rightValue: m.rightValue };
    const base = { ...s, picks, answered: true };
    if (!correct) return { state: { ...base, resolved: true, cause: 'answered', cleared: false }, feedback };
    if (s.matchupIndex >= item.matchups.length - 1) return { state: { ...base, resolved: true, cause: 'answered', cleared: true }, feedback };
    return { state: { ...base, matchupIndex: s.matchupIndex + 1 }, feedback };
  },
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, cleared: false } }),
  reveal: (item, s) => ({ matchups: item.matchups, cleared: s.cleared === true }),
  points: (_item, s) => (s.cleared ? 1 : 0),
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.cleared ? 1 : 0), 0),
  perfect: (items, states) => allResolved(items, states) && states.every((s) => s?.cleared === true),
};

// --- Missing XI ----------------------------------------------------------------------------------------------------

export const MISSING_XI_MAX_MISSES = 3;

interface MissingXiSlot {
  id: string;
  name: string;
  acceptedAnswers: string[];
  imageUrl: string | null;
  /** Absent on content and stored attempts made before it was known. */
  footballerId?: string;
  [key: string]: unknown;
}
interface MissingXiItem {
  id: string;
  slots: MissingXiSlot[];
  [key: string]: unknown;
}
interface MissingXiState extends ItemStateBase {
  claimed: string[];
  misses: number;
}

const missingXiRules: AttemptRules<MissingXiItem, MissingXiState, { type: 'name'; slotId: string; text: string } | { type: 'skip' }, Record<string, never>> = {
  type: 'missingXi',
  itemsKey: 'squads',
  build: (session) => ({ items: asArray<MissingXiItem>(session.squads), run: {} }),
  seconds: (header) => num(header.secondsPerSquad, 120),
  initialState: () => ({ resolved: false, claimed: [], misses: 0 }),
  view: (item, s) => ({
    ...item,
    // A shirt shows its name and face only once it is named (or the squad is over).
    slots: item.slots.map((slot) => (s.resolved || s.claimed.includes(slot.id)
      ? { ...without(slot, ['acceptedAnswers', 'footballerId']), acceptedAnswers: [] }
      : { ...without(slot, ['name', 'acceptedAnswers', 'imageUrl', 'footballerId']), name: '', acceptedAnswers: [], imageUrl: null })),
    claimed: s.claimed,
    misses: s.misses,
  }),
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('name'), slotId: z.string().min(1).max(100), text: text().min(1) }),
    z.object({ type: z.literal('skip') }),
  ]),
  act(item, s, action) {
    if (action.type === 'skip') return { state: { ...s, resolved: true, cause: 'skipped' }, feedback: null };
    const slot = item.slots.find((entry) => entry.id === action.slotId);
    if (!slot || s.claimed.includes(slot.id)) return { state: s, feedback: { ok: false, stale: true } };
    if (fuzzyMatchesAnswer(action.text, slot.acceptedAnswers, { footballerId: slot.footballerId })) {
      const claimed = [...s.claimed, slot.id];
      const done = claimed.length >= item.slots.length;
      return {
        state: { ...s, claimed, answered: true, ...(done ? { resolved: true, cause: 'answered' as const } : {}) },
        feedback: { ok: true, slotId: slot.id, name: slot.name, imageUrl: slot.imageUrl },
      };
    }
    const misses = s.misses + 1;
    const out = misses >= MISSING_XI_MAX_MISSES;
    return { state: { ...s, misses, answered: true, ...(out ? { resolved: true, cause: 'answered' as const } : {}) }, feedback: { ok: false, misses } };
  },
  // Wrong as this slot's man, whoever else of the squad he is.
  typed(item, action) {
    const slot = action.type === 'name' ? item.slots.find((entry) => entry.id === action.slotId) : undefined;
    return slot && action.type === 'name' ? { unit: `${item.id}#${slot.id}`, answers: slot.acceptedAnswers, text: action.text } : null;
  },
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause } }),
  reveal: (item, s) => ({ slots: item.slots.map((slot) => ({ id: slot.id, name: slot.name, imageUrl: slot.imageUrl })), claimed: s.claimed }),
  points: (_item, s) => s.claimed.length,
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.claimed.length ?? 0), 0),
  perfect: (items, states) => allResolved(items, states) && items.every((item, i) => (states[i]?.claimed.length ?? 0) >= item.slots.length),
};

// --- Pass Chain ----------------------------------------------------------------------------------------------------

interface PassChainItem {
  id: string;
  start: { id: string };
  target: { id: string };
  solution: unknown[];
  [key: string]: unknown;
}
interface PassChainLink {
  player: NonNullable<PassChainLinkResult['player']>;
  viaClub: string;
  kind: 'club' | 'manager';
}
interface PassChainState extends ItemStateBase {
  chain: PassChainLink[];
  endClub?: { label: string; kind: 'club' | 'manager' } | null;
  solved?: boolean;
}

const passChainRules: AttemptRules<PassChainItem, PassChainState, { type: 'link'; text: string } | { type: 'giveUp' }, Record<string, never>> = {
  type: 'passChain',
  itemsKey: 'puzzles',
  build: (session) => ({ items: asArray<PassChainItem>(session.puzzles), run: {} }),
  seconds: (header) => num(header.secondsPerPuzzle, 120),
  initialState: () => ({ resolved: false, chain: [] }),
  view: (item, s) => ({ ...without(item, ['solution']), solution: [], chain: s.chain, endClub: s.endClub ?? null }),
  action: z.discriminatedUnion('type', [z.object({ type: z.literal('link'), text: text().min(1) }), z.object({ type: z.literal('giveUp') })]),
  async act(item, s, action, ctx) {
    if (action.type === 'giveUp') return { state: { ...s, resolved: true, cause: 'skipped', solved: false }, feedback: null };
    if (!ctx.passChainLink) throw new Error('pass chain judge missing');
    const from = s.chain.length > 0 ? s.chain[s.chain.length - 1].player.id : item.start.id;
    const result = await ctx.passChainLink({ puzzleId: item.id, fromPlayerId: from, targetPlayerId: item.target.id, chain: [item.start.id, ...s.chain.map((link) => link.player.id)], text: action.text });
    const state = { ...s, answered: true };
    if (result.status !== 'linked' || !result.player || !result.viaClub) return { state, feedback: result };
    const player = result.player;
    if (player.id === item.start.id || s.chain.some((link) => link.player.id === player.id)) return { state, feedback: { ...result, already: true } };
    const viaKind = result.viaKind ?? 'club';
    if (result.reachesTarget) {
      const typedTarget = player.id === item.target.id;
      const chain = typedTarget ? s.chain : [...s.chain, { player, viaClub: result.viaClub, kind: viaKind }];
      const endClub = typedTarget ? { label: result.viaClub, kind: viaKind } : result.targetClub ? { label: result.targetClub, kind: result.targetKind ?? 'club' } : null;
      return { state: { ...state, chain, endClub, resolved: true, cause: 'answered', solved: true }, feedback: result };
    }
    return { state: { ...state, chain: [...s.chain, { player, viaClub: result.viaClub, kind: viaKind }] }, feedback: result };
  },
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, solved: s.solved ?? false } }),
  reveal: (item, s) => ({ solution: item.solution, solved: s.solved === true }),
  points: (_item, s) => (s.solved ? 1 : 0),
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.solved ? 1 : 0), 0),
  // Perfect is the game's own "perfect": every chain solved in par links or fewer.
  perfect: (items, states) => allResolved(items, states)
    && items.every((item, i) => states[i]?.solved === true && states[i]!.chain.length + 1 <= num(item.par, Infinity)),
};

// --- Stat Sniper ---------------------------------------------------------------------------------------------------

interface StatSniperItem {
  id: string;
  value: number;
  min: number;
  max: number;
  step: number;
  [key: string]: unknown;
}
interface StatSniperState extends ItemStateBase {
  guess?: number;
  points?: number;
}

/** Proximity points 0–100: full marks on the exact value, nothing beyond a quarter of the slider span. */
export function sniperPoints(guess: number, item: Pick<StatSniperItem, 'value' | 'min' | 'max'>): number {
  if (guess === item.value) return 100;
  const span = item.max - item.min;
  if (span <= 0) return 0;
  return Math.max(0, Math.round(100 * (1 - (Math.abs(guess - item.value) / span) * 4)));
}
/** Stat Sniper's "perfect": a day's mean accuracy at or above this. */
export const STAT_SNIPER_PERFECT = 90;

const statSniperRules: AttemptRules<StatSniperItem, StatSniperState, { type: 'guess'; value: number }, Record<string, never>> = {
  type: 'statSniper',
  itemsKey: 'questions',
  build: (session) => ({ items: asArray<StatSniperItem>(session.questions), run: {} }),
  seconds: (header) => num(header.secondsPerQuestion, 30),
  initialState: () => ({ resolved: false }),
  view: (item) => without(item, ['value']),
  action: z.object({ type: z.literal('guess'), value: z.number().finite() }),
  act(item, _s, action) {
    const guess = Math.min(item.max, Math.max(item.min, action.value));
    const points = sniperPoints(guess, item);
    return { state: { resolved: true, cause: 'answered', answered: true, guess, points }, feedback: { points, value: item.value, guess } };
  },
  // The clock ran out with no guess sent: that is no answer, not the middle of the slider. (A browser that still sends
  // the slider's value at zero is sending a guess, and it is scored as one.)
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, points: 0 } }),
  reveal: (item, s) => ({ value: item.value, guess: s.guess ?? null, points: s.points ?? 0 }),
  points: (_item, s) => s.points ?? 0,
  total: (items, states) => (items.length === 0 ? 0 : Math.round(states.reduce((sum, s) => sum + (s?.points ?? 0), 0) / items.length)),
  perfect: (items, states, _run, score) => allResolved(items, states) && score >= STAT_SNIPER_PERFECT,
};

// --- Card Detective ------------------------------------------------------------------------------------------------

export const CARD_DETECTIVE_START = 100;
export const CARD_DETECTIVE_WRONG = 15;

interface CardItem {
  id: string;
  name: string;
  acceptedAnswers: string[];
  overall: number;
  position: string;
  nation: string;
  nationCode: string;
  league: string;
  club: string;
  leagueName?: string;
  clubName?: string;
  stats: Record<'pac' | 'sho' | 'pas' | 'dri' | 'def' | 'phy', number>;
  faceUrl: string | null;
  footballerId?: string;
  [key: string]: unknown;
}
interface CardState extends ItemStateBase {
  coins: number;
  open: CdClueKey[];
  wrong: number;
  solved?: boolean;
}

function cardClues(card: CardItem, open: CdClueKey[]): Record<string, unknown> {
  const clues: Record<string, unknown> = {};
  for (const key of open) {
    if (key === 'rating') clues.rating = card.overall;
    else if (key === 'position') clues.position = card.position;
    else if (key === 'nation') clues.nation = { name: card.nation, code: card.nationCode };
    else if (key === 'league') Object.assign(clues, { league: card.league }, card.leagueName && { leagueName: card.leagueName });
    else if (key === 'club') Object.assign(clues, { club: card.club }, card.clubName && { clubName: card.clubName });
    else clues[key] = card.stats[key];
  }
  return clues;
}

const cardDetectiveRules: AttemptRules<CardItem, CardState, { type: 'buy'; clue: string } | { type: 'guess'; text: string } | { type: 'giveUp' }, Record<string, never>> = {
  type: 'cardDetective',
  itemsKey: 'cards',
  build: (session) => ({ items: asArray<CardItem>(session.cards), run: {} }),
  seconds: () => null,
  initialState: (item) => ({ resolved: false, coins: CARD_DETECTIVE_START, open: freeCluesFor(item.id), wrong: 0 }),
  view: (item, s) => ({
    id: item.id,
    edition: item.edition,
    editionLabel: item.editionLabel,
    difficulty: item.difficulty,
    coins: s.coins,
    open: s.open,
    // The free starters (by the card's real id, which the browser never sees): hints bought = open − free.
    free: freeCluesFor(item.id),
    clues: cardClues(item, s.open),
  }),
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('buy'), clue: z.string().max(20) }),
    z.object({ type: z.literal('guess'), text: text().min(1) }),
    z.object({ type: z.literal('giveUp') }),
  ]),
  act(item, s, action) {
    if (action.type === 'giveUp') return { state: { ...s, resolved: true, cause: 'skipped', solved: false }, feedback: null };
    if (action.type === 'buy') {
      const key = action.clue;
      if (!isClueKey(key) || s.open.includes(key) || s.coins < CD_CLUE_COSTS[key]) return { state: s, feedback: { bought: false } };
      const open = [...s.open, key];
      return { state: { ...s, open, coins: s.coins - CD_CLUE_COSTS[key] }, feedback: { bought: true, clue: key, value: cardClues(item, [key])[key] } };
    }
    if (matchesName(action.text, item.acceptedAnswers, undefined, item.footballerId)) {
      return { state: { ...s, answered: true, resolved: true, cause: 'answered', solved: true }, feedback: { correct: true, points: s.coins } };
    }
    return { state: { ...s, answered: true, wrong: s.wrong + 1, coins: Math.max(0, s.coins - CARD_DETECTIVE_WRONG) }, feedback: { correct: false } };
  },
  typed: (item, action) => (action.type === 'guess' ? { unit: item.id, answers: item.acceptedAnswers, text: action.text } : null),
  close: (_item, s, cause) => ({ state: { ...s, resolved: true, cause, solved: s.solved ?? false } }),
  reveal: (item, s) => ({
    name: item.name,
    overall: item.overall,
    position: item.position,
    nation: item.nation,
    nationCode: item.nationCode,
    league: item.league,
    club: item.club,
    leagueName: item.leagueName,
    clubName: item.clubName,
    stats: item.stats,
    faceUrl: item.faceUrl,
    solved: s.solved === true,
    points: s.solved ? s.coins : 0,
  }),
  points: (_item, s) => (s.solved ? s.coins : 0),
  total: (_items, states) => states.reduce((sum, s) => sum + (s?.solved ? s.coins : 0), 0),
  perfect: (items, states) => allResolved(items, states) && states.every((s) => s?.solved === true),
  cardOutcomes: (items, states) => items.map((item, i) => {
    const s = states[i];
    const free = freeCluesFor(item.id);
    return {
      cardId: item.id,
      solved: s?.solved === true,
      cluesRevealed: s ? s.open.filter((key) => !free.includes(key)).length : 0,
      coinsLeft: s?.coins ?? 0,
    };
  }),
};

// -----------------------------------------------------------------------------------------------------------------

/** Every classic challenge the server can verify. FIFA Cards (retired 2026-09-06; the web sends it to Card Detective) has none. */
export const ATTEMPT_RULES: Partial<Record<DailyChallengeType, AttemptRules>> = {
  moneyDrop: moneyDropRules,
  trueFalse: trueFalseRules,
  clues: cluesRules,
  countdown: countdownRules,
  putInOrder: putInOrderRules,
  imposter: imposterRules,
  careerPath: careerPathRules,
  highLow: highLowRules,
  footballLogic: footballLogicRules,
  missingXi: missingXiRules,
  passChain: passChainRules,
  statSniper: statSniperRules,
  cardDetective: cardDetectiveRules,
};

export function rulesFor(type: DailyChallengeType): AttemptRules | null {
  return ATTEMPT_RULES[type] ?? null;
}

/** The session header the browser gets: the legacy session without its items. */
export function headerOf(session: Record<string, unknown>, itemsKey: string): Record<string, unknown> {
  return without(session, [itemsKey]);
}

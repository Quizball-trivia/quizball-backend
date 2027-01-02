import { z } from 'zod';
import { inSlices } from '../../../../core/index-build.js';
import type { RoomEngineStanding, RoomSeatChange, RoomSeatStatus } from '../../room.engine.js';
import type { SeatItemAnswer } from '../../room.item-crowd.js';
import type { RoomLocale } from '../../room.types.js';
import { CARDS, type CardId } from './engine/zoneMatch.cards.js';
import {
  BOTH_IN_HOLD_MS, CATEGORY_COUNT, DRAFT_BAN_MS, DRAFT_BANS, DRAFT_LEAD_MS, IDLE, MCQ_MS, questionMs, reducer, skippable, type Action, type Category, type Content, type MatchState, type NumericItem,
} from './engine/zoneMatch.machine.js';
import { RULES, setRules } from './engine/zoneMatch.playtest.js';
import { MATCH_ROUNDS } from './engine/zoneMatch.rules.js';
import { withRandom } from './engine/zoneMatch.random.js';
import { shootoutGoals } from './engine/zoneMatch.shootout.js';
import { answerResult, seatView, type AnswerResult } from './engine/zoneMatch.view.js';
import { answerCheck, type AnswerCheck } from './zone-match.answer-check.js';

/**
 * Zone match (Ranked 2.0 beta) on the room runtime: a 1v1, server-run with the web's own engine (engine/, copied).
 * Seat 0 plays as the engine's "player", seat 1 as its "opponent"; each seat's view is turned round so it is always
 * "player". The match: the engine from the start (showdown → categories → line-up → ten attacks → a shootout when
 * level), with no cards in either hand (helplines are gone; no loadout to pick). Every step runs inside
 * `withRandom` on a seed of the match, with the match's frozen rules.
 */

/** Picking the loadout before the showdown: only matches stored before loadouts were removed are in this phase. */
export const LOADOUT_MS = 30_000;
/** A deadline this far overdue is an outage: the open step gets a fresh window, nobody is charged. */
export const OUTAGE_MS = 5_000;
/** The step that's always pending while nothing is scheduled (the runtime needs a deadline). */
const IDLE_MS = 60_000;
/**
 * A connected seat that hasn't sent an accepted command for this long has walked away: the match must not run forever.
 * The clock restarts at kick-off; the longest legitimate input-free stretch after it (a goal, the next round's
 * reveals, a full question passed on) stays under a minute.
 */
export const IDLE_FORFEIT_MS = 150_000;

const CARD_IDS = CARDS.map((card) => card.id) as [CardId, ...CardId[]];
const cardId = z.enum(CARD_IDS);
const i18n = z.record(z.string().max(400));

/** One MCQ in every language the pool has; the engine works on ids, a seat's view gets its language's text. */
const mcqSchema = z.object({
  id: z.string().min(1).max(64),
  categoryId: z.string().min(1).max(64),
  prompt: i18n,
  options: z.array(i18n).length(4),
  correctIndex: z.number().int().min(0).max(3),
}).strict();
export type ZoneMcq = z.infer<typeof mcqSchema>;

/**
 * Each match shows a question's options in an order of its own. An option remembers its place in the stored question,
 * the order the crowd is counted in. It is kept among the option's texts because servers of the build before this one
 * refuse a pack with an unknown field, and they still finish matches while a new build is going out.
 */
const STORED_PLACE = '#';
export function withOptionOrder(q: ZoneMcq, order: readonly number[]): ZoneMcq {
  return { ...q, options: order.map((from) => ({ ...q.options[from], [STORED_PLACE]: String(from) })), correctIndex: order.indexOf(q.correctIndex) };
}
/** The stored place of every option on screen (the same place, in a match dealt before options were shuffled). */
export const optionOrder = (q: Pick<ZoneMcq, 'options'>): number[] => q.options.map((o, i) => (o[STORED_PLACE] === undefined ? i : Number(o[STORED_PLACE])));

/** One number question of the private pool (room_pool, game zone_match), as seeded and as dealt. */
export const zoneNumericItemSchema = z.object({
  id: z.string().min(1).max(64),
  prompt: i18n.refine((t) => typeof t.en === 'string' && t.en.length > 0, 'English text required'),
  unit: i18n,
  value: z.number().finite(),
  step: z.number().positive().optional(),
  precision: z.number().int().min(0).max(3),
}).strict();
/** As dealt: its category rides along (absent only in packs dealt before number questions had one). */
const numericSchema = zoneNumericItemSchema.extend({ step: z.number().positive(), categoryId: z.string().min(1).max(64).optional() });
/**
 * One stat question of the private pool (tag stat): a number question about its own category, the only kind dealt.
 * `kind` and `source` say what was counted and where, for HQ; neither goes into a match.
 */
export const zoneStatPoolItemSchema = zoneNumericItemSchema.extend({
  category: z.object({ id: z.string().min(1).max(64) }).strict(),
  kind: z.string().min(1).max(40),
  source: z.string().min(1).max(200),
});

const categorySchema = z.object({ id: z.string().min(1).max(64), name: i18n, imageUrl: z.string().nullable(), icon: z.string().nullable() }).strict();

/**
 * One MCQ of the private pool (room_pool, game zone_match, tag mcq), its category embedded. Ranked questions live
 * only here: anything in the public questions tables can be enumerated through the questions API, answers included.
 */
export const zoneMcqPoolItemSchema = z.object({
  id: z.string().min(1).max(64),
  category: categorySchema,
  prompt: i18n.refine((t) => typeof t.en === 'string' && t.en.length > 0, 'English text required'),
  options: z.array(i18n).length(4),
  correctIndex: z.number().int().min(0).max(3),
  source: z.string().min(1).max(200).optional(),
}).strict();
export type ZoneMcqPoolItem = z.infer<typeof zoneMcqPoolItemSchema>;

/**
 * Categories the draft is played from: every ban made (DRAFT_BANS each) and still CATEGORY_COUNT left to deal each
 * side. ZONE_DRAFT_POOL is dealt, and a pool cannot be smaller: fewer draftable categories and the match deals at random.
 */
export const ZONE_DRAFT_POOL = 2 * CATEGORY_COUNT + 2 * DRAFT_BANS;
export const ZONE_DRAFT_MIN = ZONE_DRAFT_POOL;
/** The smallest pool a stored pack can carry: matches dealt for the old turn-by-turn draft had as few as twelve. */
const ZONE_DRAFT_STORED_MIN = 12;
const statSchema = z.tuple([z.number().int().min(0), z.number().int().min(0)]).refine(([answered, correct]) => correct <= answered, 'more right than answered');
const seatStatsSchema = z.record(z.string().min(1).max(64), statSchema);
const draftSchema = z.object({
  pool: z.array(z.string().min(1).max(64)).min(ZONE_DRAFT_STORED_MIN).max(ZONE_DRAFT_POOL).refine((ids) => new Set(ids).size === ids.length, 'pool categories must differ'),
  /** Seat 0's and seat 1's records in the pool's categories, as they stood when the match was dealt. */
  stats: z.tuple([seatStatsSchema, seatStatsSchema]),
}).strict();

/** A cosmetic's web id (celebration, tifo): shown to both seats, never trusted as markup. */
const cosmeticId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
/** Season 3 (engine v7): what one seat shows — its equipped goal celebration and tifo. */
const seatLoadoutSchema = z.object({
  /** Packs stored before helplines were removed still carry the seat's picks: read, never played. */
  helplines: z.array(z.string().max(16)).max(3).optional(),
  celebration: cosmeticId,
  tifo: cosmeticId,
  /** What it plays at the other moments of a match (a penalty saved, the match won), when it owns something for them. */
  moments: z.object({ kickoffSave: z.array(cosmeticId).min(1).max(64), kickoffWon: z.array(cosmeticId).min(1).max(64) }).partial().strict().optional(),
}).strict();
export type ZoneSeatLoadout = { celebration: string; tifo: string; moments?: { kickoffSave?: string[]; kickoffWon?: string[] } };

const packObject = z.object({
  seed: z.number().int().min(0).max(0xffffffff),
  /** Season 3 items (engine v7): seat 0's and seat 1's celebration and tifo. */
  loadouts: z.tuple([seatLoadoutSchema, seatLoadoutSchema]).optional(),
  /** The category draft (version 3); absent → the engine deals the hands at random, as before. */
  draft: draftSchema.optional(),
  categories: z.array(categorySchema).min(10).max(24),
  mcqs: z.array(mcqSchema).min(20),
  fallback: z.array(z.string()).min(10),
  numerics: z.array(numericSchema).min(5),
  rules: z.object({
    counters: z.boolean(), downsides: z.boolean(), attackerWinsTies: z.boolean(), energy: z.boolean(), hiddenLoadouts: z.boolean(),
    bicycle: z.enum(['comeback', 'faster']),
  }).strict(),
}).strict();
const draftInPack = (pack: { draft?: { pool: string[] }; categories: Array<{ id: string }> }): boolean =>
  !pack.draft || pack.draft.pool.every((id) => pack.categories.some((c) => c.id === id));
const DRAFT_MISSING = 'a draft category is missing from the pack';
export const zoneMatchPackSchema = packObject.refine(draftInPack, DRAFT_MISSING);
export type ZoneMatchContent = z.infer<typeof zoneMatchPackSchema>;

/** The pack around its questions, which `parsePackInSlices` has checked one by one. */
const packAroundQuestions = packObject.extend({
  mcqs: z.array(z.custom<z.infer<typeof mcqSchema>>()).min(20),
  numerics: z.array(z.custom<z.infer<typeof numericSchema>>()).min(5),
}).refine(draftInPack, DRAFT_MISSING);

/**
 * What `zoneMatchPackSchema` makes of a pack; null when it refuses it. A pack is about 200 questions in twelve languages:
 * checked at once they hold every player on the server up for half a second.
 */
export async function parsePackInSlices(raw: unknown): Promise<ZoneMatchContent | null> {
  const pack = raw as { mcqs?: unknown; numerics?: unknown } | null;
  if (typeof pack !== 'object' || pack === null || !Array.isArray(pack.mcqs) || !Array.isArray(pack.numerics)) return null;
  const mcqs: unknown[] = [], numerics: unknown[] = [];
  let refused = false;
  const check = (schema: z.ZodTypeAny, into: unknown[]) => (item: unknown) => {
    const parsed = refused ? null : schema.safeParse(item);
    if (parsed?.success) into.push(parsed.data);
    else refused = true;
  };
  await inSlices(pack.mcqs, check(mcqSchema, mcqs));
  await inSlices(pack.numerics, check(numericSchema, numerics));
  if (refused) return null;
  const whole = packAroundQuestions.safeParse({ ...pack, mcqs, numerics });
  return whole.success ? whole.data : null;
}

/** Every command names the moment it was sent for (a late or repeated one never lands on the next). */
export const zoneMatchCommandSchema = z.discriminatedUnion('type', [
  /** Legacy (loadouts are gone): accepted only by a match stored mid-pick, whose cards are then ignored. */
  z.object({ type: z.literal('loadout'), cards: z.array(cardId).max(3) }).strict(),
  z.object({ type: z.literal('ban'), categoryId: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal('draftPick'), turn: z.number().int().min(0).max(20), categoryId: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal('category'), round: z.number().int().min(0).max(20), categoryId: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal('card'), duel: z.number().int().min(0).max(200), card: cardId.nullable() }).strict(),
  z.object({ type: z.literal('reaction'), duel: z.number().int().min(0).max(200), card: cardId }).strict(),
  /** A live card is for the question on screen (`key`): a Substitution in between must not catch it. */
  z.object({ type: z.literal('live'), duel: z.number().int().min(0).max(200), key: z.number().int().min(0), card: cardId }).strict(),
  z.object({ type: z.literal('home'), duel: z.number().int().min(0).max(200), categoryId: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal('answer'), key: z.number().int().min(0), index: z.number().int().min(0).max(3) }).strict(),
  z.object({ type: z.literal('guess'), key: z.number().int().min(0), value: z.number().finite().min(-1e9).max(1e9) }).strict(),
  /** Seen enough of what is being shown (`seq`: the state it was): it moves on once both players say so. */
  z.object({ type: z.literal('skip'), seq: z.number().int().min(0) }).strict(),
]);
export type ZoneMatchCommand = z.infer<typeof zoneMatchCommandSchema>;

/** How it ended: on the score, a seat that left (or never came back), or a seat that sat silent past the idle limit. */
export interface ZoneMatchEnd { reason: 'score' | 'left' | 'idle'; loser: number | null }

export interface ZoneMatchState {
  phase: 'loadout' | 'match' | 'over' | 'cancelled';
  deadline: number;
  status: RoomSeatStatus[];
  /** Each seat's loadout (null until picked). */
  loadouts: (CardId[] | null)[];
  match: MatchState;
  /** Engine steps taken (each draws its chance from seed + steps). */
  steps: number;
  /** When each seat last sent an accepted command (the idle-forfeit clock). */
  lastMoveAt: number[];
  end: ZoneMatchEnd | null;
  /** The open step ran out with nobody here: whoever comes back first gets its whole window again. */
  stopped?: true;
  /**
   * Per category of the questions settled so far (duels and penalties, never the number questions): seat 0 answered,
   * seat 0 right, seat 1 answered, seat 1 right. Absent on states from before it existed.
   */
  tally?: Record<string, CategoryTally>;
  /** Questions settled in the match so far (each one was put to both seats; never the number questions, as in `tally`). Counted only; no rule reads it. Absent on a match started before it existed. */
  faced?: number;
  /**
   * Badge evidence (Season 3 feats), kept by this server wrapper and never read by a rule. Absent on a match started
   * before it existed; a match stepped by a replica without it ends with `feats.steps !== steps` and earns nothing.
   */
  feats?: ZoneFeats;
  /**
   * Each seat's own first answer to every question settled: [question id, seat, option], and [question id, seat, how far
   * off as a share of the value] for a number. Kept by this wrapper for the crowd's record; no rule or view reads it.
   */
  answers?: { picks: Array<[string, number, number]>; guesses: Array<[string, number, number]> };
}

/**
 * Per seat: every MCQ window settled (duels and penalties) answered right first time; the largest regulation deficit;
 * per category the questions faced and answered right (unanswered = faced, not right).
 */
export interface ZoneFeats {
  v: 1;
  steps: number;
  windows: number;
  firstRight: [boolean, boolean];
  deficit: [number, number];
  cat: Record<string, [faced: number, right0: number, right1: number]>;
}

const NEW_FEATS: ZoneFeats = { v: 1, steps: 0, windows: 0, firstRight: [true, true], deficit: [0, 0], cat: {} };

type CategoryTally = [answered0: number, correct0: number, answered1: number, correct1: number];

const SIDES = ['player', 'opponent'] as const;
const sideOf = (seat: number) => SIDES[seat];
const other = (seat: number) => (seat === 0 ? 1 : 0);
const ended = (s: ZoneMatchState) => s.phase === 'over' || s.phase === 'cancelled';

/** The engine's content: questions by category with placeholder text (the view puts the seat's language in). */
export function engineContent(content: ZoneMatchContent): Content {
  const toQuestion = (q: ZoneMcq) => ({ id: q.id, prompt: '', options: ['', '', '', ''], correctIndex: q.correctIndex, categoryId: q.categoryId });
  const mcqByCategory: Content['mcqByCategory'] = {};
  for (const q of content.mcqs) (mcqByCategory[q.categoryId] ??= []).push(toQuestion(q));
  const byId = new Map(content.mcqs.map((q) => [q.id, q]));
  return {
    mcqByCategory,
    fallbackMcqs: content.fallback.flatMap((id) => (byId.has(id) ? [toQuestion(byId.get(id)!)] : [])),
    numerics: content.numerics as NumericItem[],
  };
}

const categoriesOf = (content: ZoneMatchContent, locale: RoomLocale): Category[] =>
  content.categories.map((c) => ({ id: c.id, name: c.name[locale] ?? c.name.en ?? Object.values(c.name)[0] ?? '', imageUrl: c.imageUrl, icon: c.icon }));

type Mark = 'correct' | 'wrong' | null;

/**
 * Each seat's mark on the question this step settled, if it settled one: a duel question logs both sides' marks in
 * answerLog at its reveal; a penalty question is settled when its kick is taken (it is never logged). A Second Ball
 * miss whose retry ran out is a wrong answer; no answer at all is no mark.
 */
function settledMarks(before: MatchState, after: MatchState): [Mark, Mark] | null {
  const mcq = before.mcq;
  if (!mcq) return null;
  if (after.answerLog.player.length > before.answerLog.player.length) {
    return [after.answerLog.player.at(-1) ?? null, after.answerLog.opponent.at(-1) ?? null];
  }
  if ((after.shootout?.kicks.length ?? 0) > (before.shootout?.kicks.length ?? 0)) {
    const mark = (side: 'player' | 'opponent'): Mark =>
      mcq.answers[side] !== null ? (mcq.answers[side] === mcq.question.correctIndex ? 'correct' : 'wrong') : mcq.firstMiss[side] !== null ? 'wrong' : null;
    return [mark('player'), mark('opponent')];
  }
  return null;
}

function withMarks(tally: ZoneMatchState['tally'], categoryId: string | undefined, marks: [Mark, Mark] | null): ZoneMatchState['tally'] {
  if (!marks || !categoryId || marks.every((m) => m === null)) return tally;
  const row: CategoryTally = [...(tally?.[categoryId] ?? [0, 0, 0, 0])];
  marks.forEach((mark, seat) => {
    if (mark === null) return;
    row[seat * 2] += 1;
    if (mark === 'correct') row[seat * 2 + 1] += 1;
  });
  return { ...tally, [categoryId]: row };
}

function tallied(s: ZoneMatchState, before: MatchState, after: MatchState): ZoneMatchState['tally'] {
  return withMarks(s.tally, before.mcq?.question.categoryId, settledMarks(before, after));
}

/**
 * The match ended by a forfeit with a question not yet settled: what was already answered counts, as its settling
 * would have counted it (on the open question only locked answers; at its reveal a spent Second Ball miss is wrong).
 * Runs once: the match is over afterwards, and an ended match takes no more steps.
 */
export function settleOpenQuestion(s: ZoneMatchState): ZoneMatchState {
  const m = s.match;
  const mcq = m.mcq;
  if (!mcq || (m.battleStep !== 'mcq' && m.battleStep !== 'mcqReveal')) return s;
  const revealed = m.battleStep === 'mcqReveal';
  const mark = (side: 'player' | 'opponent'): Mark =>
    mcq.answers[side] !== null ? (mcq.answers[side] === mcq.question.correctIndex ? 'correct' : 'wrong') : revealed && mcq.firstMiss[side] !== null ? 'wrong' : null;
  const tally = withMarks(s.tally, mcq.question.categoryId, [mark('player'), mark('opponent')]);
  // An answer counted on the open question makes it one of the questions faced, as its settling would have.
  return tally === s.tally ? s : { ...s, tally, ...(s.faced !== undefined ? { faced: s.faced + 1 } : {}) };
}

/** What each seat answered, per category, over the questions settled in the match. */
export function categoryTally(s: ZoneMatchState): Array<{ seat: number; categoryId: string; answered: number; correct: number }> {
  return Object.entries(s.tally ?? {}).flatMap(([categoryId, t]) =>
    [0, 1].flatMap((seat) => (t[seat * 2] > 0 ? [{ seat, categoryId, answered: t[seat * 2], correct: t[seat * 2 + 1] }] : [])));
}

function featsAfter(feats: ZoneFeats, before: MatchState, after: MatchState, marks: [Mark, Mark] | null): ZoneFeats {
  const next: ZoneFeats = { ...feats, steps: feats.steps + 1 };
  const mcq = before.mcq;
  if (marks && mcq) {
    const firstRight = (side: 'player' | 'opponent') => mcq.firstMiss[side] === null && mcq.answers[side] === mcq.question.correctIndex;
    next.windows = feats.windows + 1;
    next.firstRight = [feats.firstRight[0] && firstRight('player'), feats.firstRight[1] && firstRight('opponent')];
    const id = mcq.question.categoryId;
    if (id) {
      const [faced, r0, r1] = feats.cat[id] ?? [0, 0, 0];
      next.cat = { ...feats.cat, [id]: [faced + 1, r0 + (marks[0] === 'correct' ? 1 : 0), r1 + (marks[1] === 'correct' ? 1 : 0)] };
    }
  }
  if (!after.shootout) {
    const { player, opponent } = after.score;
    next.deficit = [Math.max(feats.deficit[0], opponent - player), Math.max(feats.deficit[1], player - opponent)];
  }
  return next;
}

/** The seats' own answers to the question this step settled. One picked with a 50/50 says nothing of the crowd. */
function answersAfter(answers: ZoneMatchState['answers'], before: MatchState, after: MatchState): ZoneMatchState['answers'] {
  const sides = ['player', 'opponent'] as const;
  const mcq = settledMarks(before, after) ? before.mcq : null;
  const picks = mcq ? sides.flatMap((side, seat): Array<[string, number, number]> => {
    const pick = mcq.firstMiss[side] ?? mcq.answers[side];
    return pick === null || mcq.hidden[side].length > 0 ? [] : [[mcq.question.id, seat, pick]];
  }) : [];
  const numeric = before.numeric && !before.numeric.result && after.numeric?.key === before.numeric.key && after.numeric.result ? after.numeric : null;
  const guesses = numeric && numeric.question.value !== 0 ? sides.flatMap((side, seat): Array<[string, number, number]> => {
    const { value } = numeric.guesses[side];
    return value === null ? [] : [[numeric.question.id, seat, Number((value / numeric.question.value - 1).toFixed(3))]];
  }) : [];
  if (picks.length + guesses.length === 0) return answers;
  return { picks: [...(answers?.picks ?? []), ...picks], guesses: [...(answers?.guesses ?? []), ...guesses] };
}

/** The answers for the crowd's record, each pick as its place in the stored question. */
export function itemAnswers(s: ZoneMatchState, content: Pick<ZoneMatchContent, 'mcqs'>): SeatItemAnswer[] {
  const orders = new Map(content.mcqs.map((q) => [q.id, optionOrder(q)]));
  return [
    ...(s.answers?.picks ?? []).map(([itemId, seat, pick]) => ({ itemId, seat, pick: orders.get(itemId)?.[pick] ?? pick })),
    ...(s.answers?.guesses ?? []).map(([itemId, seat, off]) => ({ itemId, seat, off })),
  ];
}

/** One engine step with this match's rules and chance. */
function step(s: ZoneMatchState, content: ZoneMatchContent, action: Action): ZoneMatchState {
  const saved = { ...RULES };
  setRules(content.rules);
  try {
    const match = withRandom((content.seed + s.steps * 0x9e3779b1) >>> 0, () => reducer(s.match, action));
    const tally = tallied(s, s.match, match);
    const answers = answersAfter(s.answers, s.match, match);
    const marks = settledMarks(s.match, match);
    // (A match started before the count existed never gets one: a count begun mid-match would be too small.)
    const faced = s.faced !== undefined && marks ? s.faced + 1 : s.faced;
    const feats = s.feats ? featsAfter(s.feats, s.match, match, marks) : undefined;
    return {
      ...s, match, steps: s.steps + 1, deadline: match.advanceAt ?? s.deadline,
      ...(tally ? { tally } : {}), ...(faced !== undefined ? { faced } : {}), ...(feats ? { feats } : {}),
      ...(answers ? { answers } : {}),
    };
  } finally {
    setRules(saved);
  }
}

function deadlineOf(s: ZoneMatchState, nowMs: number): number {
  return s.match.advanceAt ?? nowMs + IDLE_MS;
}

/**
 * How a match begins. 'match' (version 2 on): straight into the engine, no cards in either hand. 'loadout' (version 1,
 * matches begun before loadouts were removed): a loadout pick first, then the picked cards played a round's first
 * question only — a stored version-1 match finishes under the rules it began with.
 */
export type ZoneMatchStartRules = 'match' | 'loadout';

const loadoutGate = (nowMs: number): ZoneMatchState =>
  ({ phase: 'loadout', deadline: nowMs + LOADOUT_MS, status: ['in', 'in'], loadouts: [null, null], match: IDLE, steps: 0, lastMoveAt: [nowMs, nowMs], end: null, faced: 0, feats: NEW_FEATS });

export function startMatch(seats: number, content: ZoneMatchContent, nowMs: number, rules: ZoneMatchStartRules = 'match'): ZoneMatchState {
  if (seats !== 2) throw new Error('A zone match room needs exactly 2 admitted seats');
  return rules === 'loadout' ? loadoutGate(nowMs) : kickOff(loadoutGate(nowMs), content, nowMs, rules);
}

/**
 * The match proper starts. Under 'match' neither seat holds a card; under 'loadout' each seat plays its own picks (an
 * empty one is filled at random), on a round's first question only.
 */
function kickOff(s: ZoneMatchState, content: ZoneMatchContent, nowMs: number, rules: ZoneMatchStartRules): ZoneMatchState {
  const legacy = rules === 'loadout';
  const started = step({ ...s, phase: 'match' }, content, {
    type: 'RESTART',
    categoryPool: categoriesOf(content, 'en'),
    decks: legacy ? { player: s.loadouts[0] ?? [], opponent: s.loadouts[1] ?? [] } : null,
    windowMode: legacy ? 'round' : 'question',
    now: nowMs,
    draft: !legacy && content.draft ? { pool: content.draft.pool, stats: { player: content.draft.stats[0], opponent: content.draft.stats[1] } } : undefined,
  });
  // Fresh idle clocks: the showdown → coin-toss run-up asks for no input for over a minute, and must not count.
  return { ...started, lastMoveAt: s.status.map(() => nowMs), deadline: deadlineOf(started, nowMs) };
}

/** Before the draft ends nobody can be idle: a seat that bans nothing there simply bans nothing (the deal goes on). */
const preMatch = (m: MatchState) => m.stage === 'idle' || m.stage === 'showdown' || m.stage === 'draft';

/** The draft just ended: both idle clocks start again (the reveal → coin-toss run-up asks for no input). */
function afterDraft(before: ZoneMatchState, after: ZoneMatchState, nowMs: number): ZoneMatchState {
  return before.match.stage === 'draft' && after.match.stage !== 'draft' ? { ...after, lastMoveAt: after.status.map(() => nowMs) } : after;
}

function finishIfOver(s: ZoneMatchState): ZoneMatchState {
  if (s.phase === 'match' && s.match.stage === 'fulltime') return { ...s, phase: 'over', end: { reason: 'score', loser: null } };
  return s;
}

/** Seats connected but silent past the idle limit: one forfeits, both void the match ('away' seats are the room's absence timers' business). */
function idleForfeit(s: ZoneMatchState, nowMs: number): ZoneMatchState | null {
  if (s.phase !== 'match' || preMatch(s.match) || decided(s.match)) return null;
  const last = s.lastMoveAt ?? s.status.map(() => nowMs);
  const idle = s.status.flatMap((st, seat) => (st === 'in' && nowMs - (last[seat] ?? nowMs) > IDLE_FORFEIT_MS ? [seat] : []));
  if (idle.length === 0) return null;
  // Kept on the cancelled state (no loser): the screens say why the match was called off.
  if (idle.length >= 2) return { ...s, phase: 'cancelled', end: { reason: 'idle', loser: null } };
  return settleOpenQuestion({ ...s, phase: 'over', end: { reason: 'idle', loser: idle[0] } });
}

// Matches saved before retirement can contain card IDs missing from today's catalogue.
// Keep the question and clocks intact, and discard those hands before projecting or advancing them.
function withoutRetiredHands(s: ZoneMatchState): ZoneMatchState {
  const m = s.match;
  if (m.windowMode !== 'question' || (!m.deck.player.length && !m.deck.opponent.length)) return s;
  return { ...s, match: { ...m, deck: { player: [], opponent: [] }, played: { player: [], opponent: [] },
    used: { player: [], opponent: [] }, cardEvents: [] } };
}

/** Moves the clock one boundary: the loadout pick, or the engine's next scheduled step. */
export function tick(s: ZoneMatchState, content: ZoneMatchContent, nowMs: number, rules: ZoneMatchStartRules = 'match'): ZoneMatchState {
  s = withoutRetiredHands(s);
  if (ended(s) || nowMs < s.deadline) return s;
  // A state from before the idle clock existed starts one here — persisted, so it ages from this tick on.
  if (!s.lastMoveAt) s = { ...s, lastMoveAt: s.status.map(() => nowMs) };
  const idled = idleForfeit(s, nowMs);
  if (idled) return idled;
  if (s.phase === 'loadout') return kickOff(s, content, nowMs, rules);
  // Nobody here to play it: time stands still until someone is back, or the absences run out. It must not reach an end
  // that hands the match to a player who had left.
  if (!s.status.includes('in') && !decided(s.match)) return { ...afterOutage(s, nowMs), stopped: true };
  if (s.match.advanceAt === null) return { ...finishIfOver(s), deadline: nowMs + IDLE_MS };
  const next = afterDraft(s, step(s, content, { type: 'ADVANCE', content: engineContent(content), now: nowMs }), nowMs);
  return finishIfOver({ ...next, deadline: deadlineOf(next, nowMs) });
}

/**
 * The open step gets a fresh window: an open question or number question starts again from now (everything already
 * locked in keeps its time on that question, so no answer earns more for the outage); any other step moves on by the
 * time lost, plus a moment.
 */
export function afterOutage(s: ZoneMatchState, nowMs: number): ZoneMatchState {
  if (ended(s)) return s;
  if (s.phase === 'loadout') return { ...s, deadline: nowMs + LOADOUT_MS };
  const m = s.match;
  const openMcq = m.mcq && m.battleStep === 'mcq' ? m.mcq : null;
  const openNumeric = m.numeric && !m.numeric.result && m.battleStep === 'numeric' ? m.numeric : null;
  // The window is measured from the deadline, not startedAt: a Substitution keeps the first question's startedAt
  // (the scoring clock), and rebasing on it would hand the substitute an oversized window.
  // Any other question gets back the window it was asked with, which a deploy may have changed since.
  const swapped = m.played.player.includes('substitution') || m.played.opponent.includes('substitution');
  // The open draft bans get their whole window back (its lead-in included), like an open question.
  const openDraft = m.stage === 'draft' && m.draft?.step === 'ban' && m.advanceAt !== null ? m.advanceAt : null;
  const lost = openMcq
    ? nowMs - (openMcq.deadline - (swapped ? MCQ_MS : questionMs(openMcq)))
    : openNumeric
      ? nowMs - openNumeric.startedAt
      : openDraft !== null
        ? nowMs + DRAFT_LEAD_MS + DRAFT_BAN_MS - openDraft
        : Math.max(0, nowMs - s.deadline) + OUTAGE_MS;
  if (lost <= 0) return s;
  const by = (t: number | null) => (t === null ? null : t + lost);
  const perSide = <T extends Record<'player' | 'opponent', number | null>>(r: T): T => ({ ...r, player: by(r.player), opponent: by(r.opponent) });
  const match: MatchState = {
    ...m,
    advanceAt: by(m.advanceAt),
    mcq: m.mcq
      ? { ...m.mcq, startedAt: m.mcq.startedAt + lost, deadline: m.mcq.deadline + lost, answeredAt: perSide(m.mcq.answeredAt), hiddenAt: perSide(m.mcq.hiddenAt) }
      : null,
    numeric: m.numeric
      ? {
          ...m.numeric,
          startedAt: m.numeric.startedAt + lost,
          deadline: m.numeric.deadline + lost,
          guesses: {
            player: { ...m.numeric.guesses.player, lockedAtMs: by(m.numeric.guesses.player.lockedAtMs) },
            opponent: { ...m.numeric.guesses.opponent, lockedAtMs: by(m.numeric.guesses.opponent.lockedAtMs) },
          },
        }
      : null,
  };
  // The idle-forfeit clock never charges the outage itself.
  return { ...s, match, lastMoveAt: (s.lastMoveAt ?? s.status.map(() => nowMs)).map((t) => t + lost), deadline: match.advanceAt ?? nowMs + IDLE_MS };
}

const live = (s: ZoneMatchState) => s.status.flatMap((st, seat) => (st === 'withdrawn' ? [] : [seat]));

/** The last goal (or the last penalty) is in and only its celebration is left: nothing can change the result any more. */
function decided(m: MatchState): boolean {
  if (m.stage === 'shootout') return !!m.shootout?.winner;
  return m.stage === 'play' && m.battleStep === 'outcome' && m.outcome?.roundOver === true
    && m.round + 1 >= MATCH_ROUNDS && m.score.player !== m.score.opponent;
}

/**
 * A seat that leaves loses, if the other is here. If the other is away too, it has its own window to come back and
 * win; when that also runs out nobody is left and the match is cancelled. A decided match plays out to its score.
 */
export function seatsChanged(s: ZoneMatchState, changes: readonly RoomSeatChange[], nowMs?: number): ZoneMatchState {
  if (ended(s)) return s;
  const status = [...s.status];
  for (const { seat, change } of changes) {
    if (status[seat] === 'withdrawn') continue;
    status[seat] = change === 'leave' ? 'withdrawn' : change === 'away' ? 'away' : 'in';
  }
  const next = { ...s, status };
  const seats = live(next);
  if (s.phase === 'match' && decided(s.match)) {
    // Who leaves the celebration has played his match: a withdrawn seat would count as a loss on his profile.
    next.status = status.map((st) => (st === 'withdrawn' ? 'away' : st));
    if (next.status.includes('in')) return next;
    return { ...next, phase: 'over', end: { reason: 'score', loser: null },
      match: { ...s.match, stage: 'fulltime', mcq: null, numeric: null, round: MATCH_ROUNDS, advanceAt: null } };
  }
  if (seats.length === 0) return { ...next, phase: 'cancelled' };
  if (seats.length === 1 && status[seats[0]] === 'in') return settleOpenQuestion({ ...next, phase: 'over', end: { reason: 'left', loser: other(seats[0]) } });
  if (!s.stopped || !status.includes('in')) return next;
  const { stopped: _, ...resumed } = next;
  return nowMs === undefined ? resumed : afterOutage(resumed, nowMs);
}

/** Answers and guesses, unless the open question started (or started again, after an outage) while they waited. */
export function judgedByArrival(s: ZoneMatchState, cmd: ZoneMatchCommand, arrivedMs: number): boolean {
  const question = cmd.type === 'answer' ? s.match.mcq : cmd.type === 'guess' ? s.match.numeric : null;
  return !!question && arrivedMs >= question.startedAt;
}

/** The answer `seat` just gave, as the rival's screen may hear it ahead of the state. */
export function toldOf(s: ZoneMatchState, seat: number, cmd: ZoneMatchCommand): AnswerResult | null {
  return cmd.type === 'answer' && s.match.mcq?.key === cmd.key ? answerResult(s.match, sideOf(seat)) : null;
}

export function openToAnswers({ match: m }: ZoneMatchState): boolean {
  return m.battleStep === 'mcq' ? m.mcq !== null : m.battleStep === 'numeric' && m.numeric !== null && !m.numeric.result;
}

/**
 * An answer handled late is in, and its question is overdue: the rival's may be waiting behind it, so the question stays
 * open a moment longer (what arrived too late is still refused).
 */
function heldForRival(s: ZoneMatchState, nowMs: number): ZoneMatchState {
  const { advanceAt } = s.match;
  return advanceAt !== null && advanceAt <= nowMs ? { ...s, match: { ...s.match, advanceAt: nowMs + BOTH_IN_HOLD_MS } } : s;
}

export type ZoneMatchCommandError = 'not_open' | 'withdrawn' | 'stale' | 'rejected';

export function applyCommand(
  s: ZoneMatchState, content: ZoneMatchContent, seat: number, cmd: ZoneMatchCommand, nowMs: number, rules: ZoneMatchStartRules = 'match', arrivedMs = nowMs,
): { state: ZoneMatchState; error?: ZoneMatchCommandError } {
  s = withoutRetiredHands(s);
  if (ended(s)) return { state: s, error: 'not_open' };
  if (s.status[seat] === 'withdrawn') return { state: s, error: 'withdrawn' };
  const side = sideOf(seat);
  const moved = (state: ZoneMatchState): ZoneMatchState =>
    ({ ...state, lastMoveAt: (state.lastMoveAt ?? s.status.map(() => nowMs)).map((t, i) => (i === seat ? nowMs : t)) });
  if (cmd.type === 'loadout') {
    if (s.phase !== 'loadout' || s.loadouts[seat]) return { state: s, error: 'not_open' };
    const loadouts = s.loadouts.map((l, i) => (i === seat ? [...cmd.cards] : l));
    const next = moved({ ...s, loadouts });
    return { state: loadouts.every(Boolean) ? kickOff(next, content, nowMs, rules) : next };
  }
  if (s.phase !== 'match') return { state: s, error: 'not_open' };
  const m = s.match;
  let action: Action;
  switch (cmd.type) {
    case 'ban':
      if (m.stage !== 'draft' || m.draft?.step !== 'ban') return { state: s, error: 'stale' };
      action = { type: 'DRAFT_BAN', side, categoryId: cmd.categoryId, now: nowMs };
      break;
    case 'draftPick':
      // Nobody picks any more (the hands are dealt): only a tab from before the ban-only draft still sends one.
      return { state: s, error: 'stale' };
    case 'category':
      if (cmd.round !== m.round) return { state: s, error: 'stale' };
      action = { type: 'PICK_CATEGORY', side, categoryId: cmd.categoryId, content: engineContent(content), now: nowMs };
      break;
    case 'card':
      if (cmd.duel !== m.duelNo) return { state: s, error: 'stale' };
      action = { type: 'CHOOSE_CARD', side, card: cmd.card, now: nowMs };
      break;
    case 'reaction':
      if (cmd.duel !== m.duelNo) return { state: s, error: 'stale' };
      action = { type: 'PLAY_REACTION', side, card: cmd.card, now: nowMs };
      break;
    case 'live':
      if (cmd.duel !== m.duelNo || !m.mcq || cmd.key !== m.mcq.key) return { state: s, error: 'stale' };
      action = { type: 'PLAY_LIVE', side, card: cmd.card, content: engineContent(content), now: nowMs };
      break;
    case 'home':
      if (cmd.duel !== m.duelNo) return { state: s, error: 'stale' };
      action = { type: 'CHOOSE_HOME_CATEGORY', side, categoryId: cmd.categoryId };
      break;
    case 'answer':
      if (!m.mcq || cmd.key !== m.mcq.key) return { state: s, error: 'stale' };
      action = { type: 'ANSWER', side, index: cmd.index, questionId: m.mcq.question.id, now: nowMs, at: arrivedMs };
      break;
    case 'guess':
      if (!m.numeric || cmd.key !== m.numeric.key) return { state: s, error: 'stale' };
      // Open past its deadline: only for a guess that was in time (see heldForRival).
      if (arrivedMs > m.numeric.deadline) return { state: s, error: 'rejected' };
      action = { type: 'GUESS', side, value: cmd.value, now: nowMs, at: arrivedMs };
      break;
    case 'skip':
      // Too late is no mistake: the match has moved on, which is what was asked for.
      if (cmd.seq !== m.seq || !skippable(m)) return { state: s };
      action = { type: 'SKIP', side, seq: cmd.seq, content: engineContent(content), now: nowMs };
      break;
  }
  // Stored matches can still carry old hands. Only the original loadout mode plays cards.
  if (rules !== 'loadout' && (cmd.type === 'live' || cmd.type === 'reaction' || (cmd.type === 'card' && cmd.card !== null))) return { state: s, error: 'rejected' };
  const stepped = step(s, content, action);
  // The engine leaves a move it doesn't accept untouched (a second ask to move on is simply already in).
  if (stepped.match === m) return cmd.type === 'skip' ? { state: s } : { state: s, error: 'rejected' };
  const next = arrivedMs < nowMs ? heldForRival(stepped, nowMs) : stepped;
  return { state: finishIfOver(moved({ ...next, deadline: deadlineOf(next, nowMs) })) };
}

export function winnerOf(s: ZoneMatchState): number | null {
  if (s.phase !== 'over' || !s.end) return null;
  if (s.end.loser !== null) return other(s.end.loser);
  const pens = s.match.shootout?.winner;
  if (pens) return pens === 'player' ? 0 : 1;
  const { player, opponent } = s.match.score;
  return player === opponent ? null : player > opponent ? 0 : 1;
}

export interface ZoneSeatFacts {
  seat: number;
  /** Every scored MCQ window (≥ 3, shootout included) answered right first time. */
  perfect: boolean;
  /** Won after trailing by 2+ goals in regulation (the repeat-pair rule is applied by the caller). */
  comeback: boolean;
  specialist: Array<{ categoryId: string; faced: number; correct: number }>;
}

/** Badge evidence of a match that ended on the score with complete accounting; null otherwise (it then earns nothing). */
export function badgeFacts(s: ZoneMatchState): ZoneSeatFacts[] | null {
  const f = s.feats;
  if (!f || f.steps !== s.steps || s.phase !== 'over' || s.end?.reason !== 'score') return null;
  const winner = winnerOf(s);
  return [0, 1].map((seat) => ({
    seat,
    perfect: f.windows >= 3 && f.firstRight[seat as 0 | 1],
    comeback: winner === seat && f.deficit[seat as 0 | 1] >= 2,
    specialist: Object.entries(f.cat).map(([categoryId, t]) => ({ categoryId, faced: t[0], correct: t[seat + 1]! })),
  }));
}

/** Goals as points (penalties as round wins); a seat that left is second. */
export function standings(s: ZoneMatchState): RoomEngineStanding[] {
  const winner = winnerOf(s);
  const pens = s.match.shootout ? shootoutGoals(s.match.shootout.kicks) : null;
  return s.status.map((_, seat) => ({
    seat,
    points: s.match.score[sideOf(seat)],
    roundWins: pens ? pens[sideOf(seat)] : 0,
    place: winner === null || winner === seat ? 1 : 2,
  }));
}

export interface ZoneMatchView {
  phase: ZoneMatchState['phase'];
  deadline: number;
  you: number;
  rounds: number;
  /** Your loadout is in / theirs is in (the cards themselves show at the showdown). */
  loadoutIn: { you: boolean; them: boolean };
  match: MatchState;
  opponentAnswered: boolean;
  /** Right or wrong and how long it took, once they have answered the open question (never which option). */
  opponentResult: AnswerResult | null;
  opponentGuessed: boolean;
  /** The question and its options in your language (the engine works on ids). */
  question: { prompt: string; options: string[] } | null;
  categories: Category[];
  end: { winner: 'you' | 'them' | null; reason: ZoneMatchEnd['reason'] } | null;
  /**
   * A cancelled match: 'idle' when both seats stayed silent past the idle limit, 'players' otherwise (nobody left, and
   * every match cancelled before the reason was kept). Null while the match is not cancelled.
   */
  cancelReason: 'idle' | 'players' | null;
  /** When you forfeit if you send nothing before then (the idle limit), while the match is on; null otherwise. */
  idleForfeitAt: number | null;
  /** Season 3 (v7): both seats' goal celebration and tifo (the scene plays each for both viewers). Absent on every other match. */
  loadouts?: { you: ZoneSeatLoadout; them: ZoneSeatLoadout };
  /**
   * The open question's check for this seat's tap, until it has answered (see zone-match.answer-check). Not named
   * `answerCheck`: pages from before the reading time look for that, and would judge taps the server still refuses.
   */
  tapCheck?: AnswerCheck;
  /** What is on screen may be moved on from (`skip`), once both players ask. Absent when it may not. */
  canSkip?: true;
  /** The match is over: each side's best category in it (null: no right answer in any). */
  best?: { you: ZoneBestCategory | null; them: ZoneBestCategory | null };
}

export interface ZoneBestCategory { categoryId: string; answered: number; correct: number }

/** Most right answers; level on that, the one with fewer wrong. */
export function bestCategory(s: ZoneMatchState, seat: number): ZoneBestCategory | null {
  const rows = categoryTally(s).filter((row) => row.seat === seat && row.correct > 0);
  rows.sort((a, b) => b.correct - a.correct || a.answered - b.answered);
  return rows[0] ? { categoryId: rows[0].categoryId, answered: rows[0].answered, correct: rows[0].correct } : null;
}

const text = (field: Record<string, string>, locale: RoomLocale) => field[locale] ?? field.en ?? Object.values(field)[0] ?? '';

const shown = (l: ZoneSeatLoadout): ZoneSeatLoadout => ({ celebration: l.celebration, tifo: l.tifo, ...(l.moments ? { moments: l.moments } : {}) });

export function viewOf(s: ZoneMatchState, content: ZoneMatchContent, seat: number, locale: RoomLocale): ZoneMatchView {
  s = withoutRetiredHands(s);
  const seen = seatView(s.match, sideOf(seat), content.rules.hiddenLoadouts);
  const names = new Map(categoriesOf(content, locale).map((c) => [c.id, c]));
  const named = (c: Category) => names.get(c.id) ?? c;
  const m = seen.state;
  const match: MatchState = {
    ...m,
    categoryPool: [],
    categories: { player: m.categories.player.map(named), opponent: m.categories.opponent.map(named) },
    roundCategory: m.roundCategory ? named(m.roundCategory) : null,
    // Question ids stay on the server: the questions API answers by id.
    usedQuestionIds: [],
    usedNumericIds: [],
  };
  if (match.numeric) match.numeric = { ...match.numeric, question: { ...match.numeric.question, id: `n${match.numeric.key}` } };
  const mcq = m.mcq ? content.mcqs.find((q) => q.id === m.mcq!.question.id) : undefined;
  if (match.mcq && mcq) {
    match.mcq = {
      ...match.mcq,
      categoryName: names.get(mcq.categoryId)?.name ?? match.mcq.categoryName,
      question: { ...match.mcq.question, id: `q${match.mcq.key}`, prompt: text(mcq.prompt, locale), options: mcq.options.map((o) => text(o, locale)) },
    };
  }
  const winner = winnerOf(s);
  return {
    phase: s.phase,
    deadline: s.deadline,
    you: seat,
    rounds: MATCH_ROUNDS,
    loadoutIn: { you: !!s.loadouts[seat], them: !!s.loadouts[other(seat)] },
    match,
    opponentAnswered: seen.opponentAnswered,
    opponentResult: seen.opponentResult,
    opponentGuessed: seen.opponentGuessed,
    question: match.mcq ? { prompt: match.mcq.question.prompt, options: match.mcq.question.options } : null,
    ...(mcq && m.mcq && s.match.battleStep === 'mcq' && m.mcq.answers.player === null ? { tapCheck: answerCheck(mcq.id, m.mcq.key, mcq.correctIndex) } : {}),
    ...(s.phase === 'match' && skippable(s.match) ? { canSkip: true as const } : {}),
    ...(s.phase === 'over' ? { best: { you: bestCategory(s, seat), them: bestCategory(s, other(seat)) } } : {}),
    categories: categoriesOf(content, locale),
    end: s.phase === 'over' ? { winner: winner === null ? null : winner === seat ? 'you' : 'them', reason: s.end?.reason ?? 'score' } : null,
    cancelReason: s.phase !== 'cancelled' ? null : s.end?.reason === 'idle' ? 'idle' : 'players',
    idleForfeitAt: s.phase === 'match' && !preMatch(s.match) && !decided(s.match) && s.status[seat] === 'in' && s.lastMoveAt?.[seat] !== undefined ? s.lastMoveAt[seat] + IDLE_FORFEIT_MS : null,
    ...(content.loadouts ? { loadouts: { you: shown(content.loadouts[seat]), them: shown(content.loadouts[other(seat)]) } } : {}),
  };
}

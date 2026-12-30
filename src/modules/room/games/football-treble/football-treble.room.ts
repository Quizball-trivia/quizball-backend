import { randomInt } from 'node:crypto';
import { z } from 'zod';
import type { RoomEngine, RoomEngineStanding, RoomSeatChange, RoomSeatStatus } from '../../room.engine.js';
import type { RoomPoolItem } from '../../room.repo.js';
import { ROOM_LOCALES, type RoomLocale } from '../../room.types.js';
import { humanAccuracyPrior } from '../../../bots/calibration/human-accuracy-priors.js';
import { revisionOf } from '../../../content-gaps/content-gaps.context.js';
import { currentFootballerNames, namesPending } from '../../../footballers/footballers.names.js';
import { nameList, readName, readPartOfOne, type NameList } from '../../../name-reader/name-reader.js';
import { currentTeamNames } from '../../../name-reader/name-teams.js';
import {
  act, BoardError, BOARD, createGame, GAME_LENGTHS, indexPack, lengthConfig, leave, PARTY_RULES, rankSeats, rebase, STANDARD_RULES, tick,
  type Action, type BoardPack, type BoardState, type Challenge, type GameLength, type ListReader, type PackIndex,
} from './engine/board.rules.js';
import { buildView } from './engine/board.view.js';

/**
 * Football Treble on the room runtime. The rules are the web's (engine/, byte-identical copies): this file only deals a
 * table, keeps the board in the runtime's shape and turns seat presence into board moves.
 */

export interface TrebleOptions { length: GameLength; extras: boolean }
export const TREBLE_DEFAULT_OPTIONS: TrebleOptions = { length: 'normal', extras: false };

/**
 * One language per table: its questions are in it, with English ones only for slots it cannot fill (see cardsFrom);
 * league names carry every language. `odds`: how
 * often people get each card right (by the card's id here), for the computer seats only; never in a view.
 */
export interface TrebleContent { pack: BoardPack; lang: RoomLocale; seed: number; options: TrebleOptions; odds?: Record<string, number> }

export interface TrebleState { game: BoardState; status: RoomSeatStatus[]; deadline: number }

/** A seat that is away gets this long for its own decision before the board decides for it (3 missed turns = out). */
export const AWAY_DECIDE_MS = 4_000;

/**
 * Cards per table. Simulated (300 games per lobby size and length, both rule sets): at most 34 challenge cards and 27
 * scouting questions in any game, so a dealt card is practically never asked twice (the deck only cycles past that).
 */
export const TREBLE_QUESTIONS = { easy: 20, medium: 20, hard: 8 } as const;
export const TREBLE_SCOUTING = { easy: 32 } as const;
/** The pool's one roster item (footballers and leagues) carries this tag. */
export const ROSTER_TAG = 'roster';

const answerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('index'), value: z.number().int().min(0).max(9) }),
  z.object({ kind: z.literal('year'), value: z.number().int().min(1800).max(2200) }),
]);
const window = z.number().int().min(0);
export const trebleCommandSchema = z.discriminatedUnion('k', [
  z.object({ k: z.literal('roll'), window }).strict(),
  z.object({ k: z.literal('buy'), playerId: z.string().min(1).max(80).nullable(), window }).strict(),
  z.object({ k: z.literal('answer'), answer: answerSchema, window }).strict(),
  z.object({ k: z.literal('guess'), text: z.string().min(1).max(80), window }).strict(),
  z.object({ k: z.literal('jail'), choice: z.enum(['pay', 'challenge', 'wait']), window }).strict(),
  z.object({ k: z.literal('pick'), seat: z.number().int().min(0).max(7), window }).strict(),
  z.object({ k: z.literal('stake'), double: z.boolean(), window }).strict(),
]);
export type TrebleCommand = z.infer<typeof trebleCommandSchema>;

const optionsSchema = z.object({ length: z.enum(GAME_LENGTHS as unknown as [GameLength, ...GameLength[]]), extras: z.boolean() }).strict();

const l10n = z.record(z.string(), z.string());
export const rosterSchema = z.object({
  leagues: z.array(z.object({ id: z.string().min(1), name: l10n, short: z.string().min(1) })).min(1),
  players: z.array(z.object({ id: z.string().min(1).max(80), name: z.string().min(1), club: z.string(), clubId: z.string().min(1).max(80).optional(), league: z.string().min(1), points: z.number().int().min(1).max(40) })).min(1),
});
const cardSchema = z.object({ id: z.string().min(1), kind: z.literal('choice'), prompt: l10n, options: z.array(l10n).length(4), answer: z.number().int().min(0).max(3) });
const contentSchema = z.object({
  pack: rosterSchema.extend({ challenges: z.array(cardSchema).min(1), scouting: z.array(cardSchema).min(1) }),
  lang: z.enum(ROOM_LOCALES),
  seed: z.number().int().min(0),
  options: optionsSchema,
  odds: z.record(z.string(), z.number().min(0).max(1)).optional(),
});

/** Every league square of the board needs footballers on sale, and every footballer a league of the board. */
export function rosterFits(roster: z.infer<typeof rosterSchema>): boolean {
  const ids = new Set(roster.leagues.map((l) => l.id));
  const needed = [...new Set(BOARD.flatMap((s) => (s.league ? [s.league] : [])))];
  return ids.size === roster.leagues.length && needed.every((id) => ids.has(id) && roster.players.some((p) => p.league === id)) && roster.players.every((p) => ids.has(p.league))
    && new Set(roster.players.map((p) => p.id)).size === roster.players.length;
}

const parse = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};
const textIn = (value: unknown, lang: string): string | null => {
  const text = (parse(value) as Record<string, unknown> | null)?.[lang];
  return typeof text === 'string' && text.trim() ? text.trim().slice(0, 400) : null;
};

/**
 * A bank question as a board card, wholly in one language (prompt and all four different options), options shuffled;
 * null when it is not. The pool row's payload holds the bank's `prompt` beside its options (see poolOf).
 */
export function toCard(item: RoomPoolItem, lang: string, random: (n: number) => number = randomInt): Challenge | null {
  const payload = parse(item.payload) as { prompt?: unknown; options?: unknown; image?: unknown } | null;
  if (!payload || payload.image != null || !Array.isArray(payload.options) || payload.options.length !== 4) return null;
  const prompt = textIn(payload.prompt, lang);
  if (!prompt) return null;
  const options = payload.options.map((o: { text?: unknown; is_correct?: unknown } | null) => ({ text: textIn(o?.text, lang), ok: o?.is_correct === true }));
  if (options.some((o) => o.text === null) || options.filter((o) => o.ok).length !== 1) return null;
  if (new Set(options.map((o) => o.text!.toLocaleLowerCase())).size !== 4) return null;
  for (let i = options.length - 1; i > 0; i -= 1) {
    const j = random(i + 1);
    [options[i], options[j]] = [options[j], options[i]];
  }
  return { id: item.item_id, kind: 'choice', prompt: { en: prompt }, options: options.map((o) => ({ en: o.text! })), answer: options.findIndex((o) => o.ok) };
}

/**
 * Cards in the table's language (each question and each prompt once): every card the table's language can give first,
 * English only for what is still missing (an English-only question never takes a place a translated one could fill).
 */
function cardsFrom(items: RoomPoolItem[], lang: string, wanted: Record<string, number>, used: Set<string>): Challenge[] | null {
  const out: Challenge[] = [];
  for (const [difficulty, n] of Object.entries(wanted)) {
    let left = n;
    for (const tryLang of lang === 'en' ? ['en'] : [lang, 'en']) {
      for (const item of items) {
        if (left === 0) break;
        if (item.difficulty !== difficulty || used.has(item.item_id)) continue;
        const card = toCard(item, tryLang);
        if (!card || used.has(`p:${card.prompt.en}`)) continue;
        used.add(item.item_id);
        used.add(`p:${card.prompt.en}`);
        out.push(card);
        left -= 1;
      }
    }
    if (left > 0) return null;
  }
  return out;
}

/** The table's language: everyone's, when the seats share one; otherwise English (no seat gets a language it did not pick). */
export function tableLang(locales: readonly string[], unknownLocale: boolean): RoomLocale {
  const known = [...new Set(locales)];
  return !unknownLocale && known.length === 1 && (ROOM_LOCALES as readonly string[]).includes(known[0]) ? (known[0] as RoomLocale) : 'en';
}

const nameLists = new WeakMap<Challenge, NameList>();
/** A typed name on a list card, read like in every other game; the reader finds out whether the list is of people. */
const readTyped: ListReader = (card, text) => {
  let list = nameLists.get(card);
  if (!list) nameLists.set(card, (list = nameList(card.accepted.map(([name, ...aliases]) => ({ names: [name], aliases })))));
  const names = currentFootballerNames();
  const read = readName(list, text, names, { whole: true });
  if (read.kind === 'one') return read.index;
  return read.kind === 'several' ? 'several' : namesPending(names, text) ? null : readPartOfOne(list, text, () => true, currentTeamNames());
};

const indexCache = new WeakMap<BoardPack, PackIndex>();
export const idxOf = (pack: BoardPack): PackIndex => {
  let idx = indexCache.get(pack);
  if (!idx) { idx = indexPack(pack, readTyped); indexCache.set(pack, idx); }
  return idx;
};

/** The seats that must decide now (the roller, a duel's rival, or everyone on a card everyone answers). */
function deciders(g: BoardState): number[] {
  const p = g.phase;
  if (p.k === 'over' || p.k === 'show') return [];
  if (p.k === 'challenge') return g.seats.flatMap((s, i) => (!s.left && p.answers[i] === null && (p.all || i === g.turn || i === p.rival) ? [i] : []));
  return g.seats[g.turn]?.left ? [] : [g.turn];
}

/**
 * The board's clock with presence: when every seat that must decide is away, the board decides for them
 * AWAY_DECIDE_MS after the window opens, or after they went away if that is later (a seat dropping mid-turn is not
 * timed out on the spot), instead of at its full length; the others are not kept waiting. Once running, that short
 * clock stays for the window. The board's own deadline is left as it is (a seat that comes back has its whole window);
 * only the runtime's deadline moves.
 */
function awayDeadline(game: BoardState, status: readonly RoomSeatStatus[], nowMs: number, prev?: TrebleState): number {
  const waiting = deciders(game);
  if (waiting.length === 0 || !waiting.every((i) => status[i] !== 'in')) return game.deadline;
  if (prev && prev.game.window === game.window && prev.deadline < prev.game.deadline) return Math.min(game.deadline, prev.deadline);
  return Math.min(game.deadline, Math.max(nowMs, game.opensAt) + AWAY_DECIDE_MS);
}

const wrap = (game: BoardState, status: RoomSeatStatus[], nowMs: number, prev?: TrebleState): TrebleState => {
  const deadline = awayDeadline(game, status, nowMs, prev);
  if (prev && prev.game === game && prev.status === status && prev.deadline === deadline) return prev;
  return { game, status, deadline };
};

/**
 * Where a card a player saw stands in the `itemIds` of its deal (the list of footballers is first), or null when it was
 * never drawn in this game. A drawn card goes to the back of its deck, so the deck is the first one turned on by as many.
 */
export function drawnCard(board: unknown, raw: unknown, card: string): number | null {
  const content = trebleRoomEngine.parseContent(raw);
  const game = board as BoardState | null;
  if (!content || !Array.isArray(game?.seats) || !Array.isArray(game.deck) || !Array.isArray(game.scoutDeck)) return null;
  const { challenges, scouting } = content.pack;
  const first = trebleRoomEngine.start(game.seats.length, content, 0).game;
  for (const [now, then, cards, before] of [[game.deck, first.deck, challenges, 1], [game.scoutDeck, first.scoutDeck, scouting, 1 + challenges.length]] as const) {
    const at = then.indexOf(card);
    if (at >= 0) return at < then.indexOf(now[0]!) ? before + cards.findIndex((c) => c.id === card) : null;
  }
  return null;
}

/** Ties (same trophies, points and money among seats still playing) share a place; seats that left come after. */
export function trebleStandings(g: BoardState): RoomEngineStanding[] {
  const order = rankSeats(g);
  const same = (a: number, b: number) => {
    const x = g.seats[a];
    const y = g.seats[b];
    return x.left === y.left && x.trophies === y.trophies && x.points === y.points && x.money === y.money;
  };
  const out: RoomEngineStanding[] = [];
  order.forEach((seat, i) => {
    const place = i > 0 && same(order[i - 1], seat) ? out[i - 1].place : i + 1;
    out.push({ seat, points: g.seats[seat].points, roundWins: g.seats[seat].trophies, place });
  });
  return out;
}

export const trebleRoomEngine: RoomEngine<TrebleContent, TrebleState, TrebleCommand, TrebleOptions> = {
  game: 'football_treble',
  version: 1,
  commandSchema: trebleCommandSchema,

  parseContent(raw) {
    const parsed = contentSchema.safeParse(raw);
    if (!parsed.success || !rosterFits(parsed.data.pack)) return null;
    return parsed.data as TrebleContent;
  },

  parseOptions(raw) {
    if (raw === null || raw === undefined) return TREBLE_DEFAULT_OPTIONS;
    const parsed = optionsSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  },

  /**
   * The newest roster from the pool, and questions from the published bank (never the quarter the practice game shows
   * with its answers), unseen by these players first, in the table's language.
   */
  async deal(pick, options, _seats, ctx) {
    const [roster] = await pick({ easy: 1 }, ROSTER_TAG);
    const parsedRoster = roster ? rosterSchema.safeParse(roster.payload) : null;
    if (!parsedRoster?.success || !rosterFits(parsedRoster.data)) return null;
    const lang = tableLang(ctx?.locales ?? [], ctx?.unknownLocale ?? false);
    const spare = (mix: Record<string, number>) => Object.fromEntries(Object.entries(mix).map(([d, n]) => [d, n * 2 + 8]));
    const rows = await pick(spare({ easy: TREBLE_QUESTIONS.easy + TREBLE_SCOUTING.easy, medium: TREBLE_QUESTIONS.medium, hard: TREBLE_QUESTIONS.hard }), undefined, { source: 'questions' });
    const used = new Set<string>();
    const challenges = cardsFrom(rows, lang, TREBLE_QUESTIONS, used);
    const scouting = challenges && cardsFrom(rows, lang, TREBLE_SCOUTING, used);
    if (!challenges || !scouting) return null;
    // Cards go by ids of this match only: a revealed answer cannot be matched to the same bank question elsewhere.
    const opaque = (cards: Challenge[], prefix: string) => cards.map((c, i) => ({ ...c, id: `${prefix}${i + 1}` }));
    const pack: BoardPack = { leagues: parsedRoster.data.leagues, players: parsedRoster.data.players, challenges: opaque(challenges, 'c'), scouting: opaque(scouting, 's') };
    const content: TrebleContent = { pack, lang, seed: randomInt(0, 0x7fffffff), options };
    const bankIds = [...challenges, ...scouting].map((c) => c.id);
    // Only a table with computer seats needs to know how hard each card is: the bank's rate, else its difficulty's.
    if (ctx?.accuracy) {
      const measured = await ctx.accuracy(bankIds).catch(() => ({} as Record<string, number>));
      const difficulty = new Map(rows.map((r) => [r.item_id, r.difficulty]));
      const odds: Record<string, number> = {};
      [...pack.challenges, ...pack.scouting].forEach((c, i) => {
        const rate = measured[bankIds[i]] ?? humanAccuracyPrior(difficulty.get(bankIds[i]));
        odds[c.id] = Math.round(Math.min(1, Math.max(0, rate)) * 1000) / 1000;
      });
      content.odds = odds;
    }
    return { itemIds: [roster!.item_id, ...bankIds], content };
  },

  start(seats, content, nowMs) {
    const rules = content.options.extras ? PARTY_RULES : STANDARD_RULES;
    const game = createGame(content.pack, Array.from({ length: seats }, () => ''), content.seed, nowMs, { ...rules, ...lengthConfig(seats, content.options.length) });
    return wrap(game, Array.from({ length: seats }, (): RoomSeatStatus => 'in'), nowMs);
  },

  tick(state, content, nowMs) {
    // Every seat that must decide is away and its short clock ran: the board's default now, as at its own deadline.
    const due = nowMs >= state.deadline && state.deadline < state.game.deadline ? { ...state.game, deadline: nowMs } : state.game;
    const game = tick(due, idxOf(content.pack), nowMs);
    return game === due ? state : wrap(game, state.status, nowMs, state);
  },

  afterOutage(state, _content, nowMs) {
    return wrap(rebase(state.game, nowMs), state.status, nowMs);
  },

  seatsChanged(state, changes: readonly RoomSeatChange[], nowMs) {
    let game = state.game;
    const status = state.status.slice();
    for (const c of changes) {
      if (status[c.seat] === 'withdrawn') continue;
      if (c.change === 'leave') {
        status[c.seat] = 'withdrawn';
        if (!game.seats[c.seat]?.left && game.phase.k !== 'over') game = leave(game, c.seat, nowMs);
      } else status[c.seat] = c.change === 'away' ? 'away' : 'in';
    }
    // A card everyone else has already answered settles now, not at the end of the leaver's clock.
    if (game !== state.game && game.phase.k === 'challenge' && deciders(game).length === 0 && game.deadline > nowMs) game = { ...game, deadline: nowMs };
    return wrap(game, status, nowMs, state);
  },

  apply(state, content, seat, command, nowMs) {
    if (state.status[seat] === 'withdrawn') return { state, error: 'not_your_move' };
    try {
      const game = act(state.game, idxOf(content.pack), seat, command as Action, nowMs);
      return { state: wrap(game, state.status, nowMs, state) };
    } catch (error) {
      if (error instanceof BoardError) return { state, error: error.message };
      throw error;
    }
  },

  /** The guess `seat` just made on a list card, as a content gap. Card ids are this match's own: the board is the card itself. */
  gaps(before, _after, content, _seat, command) {
    const phase = before.game.phase;
    if (command.k !== 'guess' || (phase.k !== 'challenge' && phase.k !== 'scout')) return [];
    const card = idxOf(content.pack).cards.get(phase.card);
    if (card?.kind !== 'list') return [];
    const revision = revisionOf(card, ({ id: _id, ...rest }: typeof card) => rest);
    return [{ game: 'football_treble', boardKey: revision, context: revision, verdict: readTyped(card, command.text) === null ? 'miss' : 'accepted', text: command.text }];
  },

  // A turn game: a phone switching apps for a minute keeps its seat (the board plays its turns meanwhile, 3 missed = out).
  absence: { awayMs: 90_000, budgetMs: 180_000 },
  terminal: (state) => (state.game.phase.k === 'over' ? 'completed' : null),
  standings: (state) => trebleStandings(state.game),
  forfeited: (state) => state.game.seats.map((s) => s.left),
  // A game that ended because everyone else walked out was not played out: no coins (people searching together could
  // otherwise leave at once and hand one of them the first place).
  rewarded: (state) => !(state.game.phase.k === 'over' && state.game.phase.reason === 'alone'),
  takenOut: (state) => state.game.seats.map((s, i) => s.left && state.status[i] !== 'withdrawn'),
  // The shown clock is the board's (a computer seat's planned move never shows).
  publicDeadline: (state) => state.deadline,
  view: (state, content, seat, locale) => buildView(state.game, content.pack, idxOf(content.pack), seat, locale, state.deadline),
};

import { randomInt } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { cardDetectiveCalendar, cardDetectiveToday } from '../daily-challenges/card-detective.days.js';
import { normalizeAnswerString } from '../daily-challenges/answer-normalize.js';
import { prepareCardName, preparedNamesSlipClash, type PreparedCardName } from '../daily-challenges/verified/answer-matching.js';
import { cardWords, CARD_LOCALES, nameIn, type CardWords } from '../daily-challenges/card-detective.words.js';
import { contentHash } from '../wordgame-daily/wordgame-daily.seed.js';
import { daysApart, foldText, pacer, seeded, type DayMaker, type JudgedItem, type Kept, type MadeDay } from './harness.days.facts.js';

// Card Detective days, dealt by HQ. A day is ten cards of the stored pool, which does not grow. So what counts here is that
// it lasts, and that every day is a fair mix:
//
//   - every day has an easy, a medium and a hard card, in the share each of them has among the cards that are left, so that
//     all three run out together. How hard a card is, the players say: how many of them solved it
//   - no card comes a second time before every card of its level has been played; after that the one played longest ago comes first
//   - never two cards of one footballer in a day, and he rests in between as long as the cards that are left allow
//
// The game itself reads its day from daily_card_detective_sets, as ever, and still deals one when HQ stored none.

type Db = typeof sql;
export type CardLevel = 'easy' | 'medium' | 'hard';
export const CARD_LEVELS: readonly CardLevel[] = ['easy', 'medium', 'hard'];

export interface PoolCard { id: string; edition: string; level: CardLevel; /** One footballer has one key on all his cards. */ man: string; /** Everything a player may type for it, in every alphabet: two cards of a day share none of it. */ answers: ReadonlySet<string> }
/** Cards that were or will be played on a day. */
export interface CardUse { day: string; ids: readonly string[] }

export const CARDS_A_DAY = 10;
/** From this many plays on, what players did says how hard a card is; before, its old label. */
export const ENOUGH_PLAYS = 50;
/** Once every card was played, a day is dealt from this many of those that rested longest: never more than a third of them all. */
const RESTED = 200;
const restedOf = (cards: number): number => Math.min(RESTED, Math.max(3 * CARDS_A_DAY, Math.floor(cards / 3)));
const MAN_RESTS = 14;
const PER_EDITION = 2;
/** Other orders tried before a card comes back although a day of new ones may be there. */
const TRIES = 8;
/** Steps of the search for one card of each level that go together. */
const STEPS = 300;
/** With no more new cards than this it is worked out which of them go together, when dealing one by one did not find ten. */
const LAST_ONES = 60;
/** Pure: the other days that have a card, oldest first. */
function otherDays(uses: readonly CardUse[], day: string): (id: string) => string[] {
  const out = new Map<string, string[]>();
  for (const u of uses) if (u.day !== day) for (const id of u.ids) out.set(id, [...(out.get(id) ?? []), u.day]);
  return (id) => (out.get(id) ?? []).sort();
}

/** Pure: the largest part of these cards that all go together, with a card of as many of the `levels` as can be: `room` is how many a day takes. */
export function together(cards: readonly PoolCard[], levels: readonly CardLevel[], room: number, apart: (a: PoolCard, b: PoolCard) => boolean, steps = 1_000): PoolCard[] {
  const against = new Map(cards.map((c) => [c.id, new Set(cards.filter((x) => x !== c && apart(c, x)).map((x) => x.id))]));
  // A level that none of them has needs a place for a card that was played.
  const worth = (of: readonly PoolCard[]) => Math.min(of.length, room - levels.filter((l) => !of.some((c) => c.level === l)).length);
  let best: readonly PoolCard[] = [];
  const look = (left: readonly PoolCard[]): void => {
    if (steps <= 0 || worth(best) >= worth(cards) || (best.length > 0 && worth(left) <= worth(best))) return;
    steps -= 1;
    const rivals = (c: PoolCard) => left.reduce((n, x) => n + (against.get(c.id)!.has(x.id) ? 1 : 0), 0);
    const [most] = left.map((c) => ({ c, n: rivals(c) })).sort((a, b) => b.n - a.n);
    if (!most || most.n === 0) { best = left; return; }
    look(left.filter((x) => x !== most.c));
    look(left.filter((x) => !against.get(most.c.id)!.has(x.id)));
  };
  look(cards);
  return [...best];
}

/** Pure: how hard a card is. */
export function levelOf(label: string, plays: number, solved: number): CardLevel {
  if (plays >= ENOUGH_PLAYS) return solved / plays >= 0.85 ? 'easy' : solved / plays >= 0.7 ? 'medium' : 'hard';
  return label === 'easy' || label === 'medium' ? label : 'hard';
}

/** Pure: how many of each level a day gets: their share of the cards that are left, and one of each at least. */
export function shares(left: Readonly<Record<CardLevel, number>>, count: number): Record<CardLevel, number> {
  const all = CARD_LEVELS.reduce((n, l) => n + left[l], 0);
  const exact = (l: CardLevel) => (all ? (count * left[l]) / all : 0);
  const out = Object.fromEntries(CARD_LEVELS.map((l) => [l, Math.min(left[l], Math.max(1, Math.floor(exact(l))))])) as Record<CardLevel, number>;
  const sum = () => CARD_LEVELS.reduce((n, l) => n + out[l], 0);
  while (sum() < Math.min(count, all)) out[CARD_LEVELS.filter((l) => out[l] < left[l]).sort((a, b) => exact(b) - out[b] - (exact(a) - out[a]))[0]!] += 1;
  while (sum() > count) out[CARD_LEVELS.filter((l) => out[l] > 1).sort((a, b) => exact(a) - out[a] - (exact(b) - out[b]))[0]!] -= 1;
  return out;
}

export interface Dealing {
  day: string;
  cards: readonly PoolCard[];
  uses: readonly CardUse[];
  random: () => number;
  /** Cards that stay in the day, for a day of which only some are replaced. */
  keep?: readonly string[];
  /** Cards that may not come: turned down, or dealt to another day in the same round. */
  not?: ReadonlySet<string>;
  /** What the players of another card game are asked that day. */
  answered?: ReadonlySet<string>;
  /** Whether the game takes a name of one card for the other. */
  mixed?: (a: string, b: string) => boolean;
  lowered?: () => void;
}

/** Pure: the ten cards of one day, in the order they are played; null when the pool has not ten different footballers for it. */
export function dealCards(d: Dealing): string[] | null {
  let ids: string[] | null = null;
  for (const best of tries(d)) ids = best;
  return ids;
}
/** The best deal so far, after each try. The first cards of a deal can shut out others by a shared name: another order can still find every level, or ten new ones. */
/** `d.lowered` is told when no try came as near to what the pool allows as it should have. */
export function* tries(d: Dealing): Generator<string[] | null> {
  let best: Dealt | null = null;
  for (let n = 0; n < TRIES && !(best && best.lacks <= best.least.lacks && best.back <= best.least.back); n += 1) {
    // The second time over the largest part of the last new cards that goes together, then in other orders.
    const now = dealOnce(d, n, n === 1);
    if (now && (!best || now.lacks < best.lacks || (now.lacks === best.lacks && now.back < best.back))) best = now;
    yield best?.ids ?? null;
  }
  if (best && (best.lacks > best.least.lacks || best.back > best.least.back)) d.lowered?.();
}
/** Pure: the cards that may still come on the day. */
const openCards = ({ day, cards, uses, keep = [], not = new Set(), answered = new Set() }: Dealing): PoolCard[] => {
  const today = new Set(uses.flatMap((u) => (u.day === day ? u.ids : [])));
  return cards.filter((c) => !not.has(c.id) && !keep.includes(c.id) && ![...c.answers].some((a) => answered.has(a)) && !today.has(c.id));
};
/** `lacks`: levels no card of the day has. `back`: cards that were played before. `least`: what no other order can better. */
interface Dealt { ids: string[]; lacks: number; back: number; least: { lacks: number; back: number } }
function dealOnce(d: Dealing, again: number, chosen = false): Dealt | null {
  const { day, cards, uses, random, keep = [], mixed = () => false } = d;
  const byId = new Map(cards.map((c) => [c.id, c]));
  const near = <K>(keyOf: (id: string) => K | undefined) => {
    const out = new Map<K, number>();
    for (const u of uses) for (const id of u.ids) {
      const key = keyOf(id);
      if (key !== undefined) out.set(key, Math.min(out.get(key) ?? Infinity, Math.abs(daysApart(u.day, day))));
    }
    return out;
  };
  const rested = near((id) => id);
  const seen = near((id) => byId.get(id)?.man);
  const picked: PoolCard[] = keep.flatMap((id) => byId.get(id) ?? []);
  const fits = (c: PoolCard) => !picked.some((p) => p.man === c.man || [...c.answers].some((a) => p.answers.has(a)));
  const clash = (c: PoolCard) => picked.some((p) => mixed(p.id, c.id));
  const open = openCards(d);

  const unplayed = open.filter((c) => !rested.has(c.id));
  const levels = CARD_LEVELS.filter((l) => !picked.some((p) => p.level === l));
  const fresh = chosen && unplayed.length <= LAST_ONES
    ? together(unplayed.filter((c) => fits(c) && !clash(c)), levels, CARDS_A_DAY - picked.length, (a, b) => a.man === b.man || [...a.answers].some((x) => b.answers.has(x)) || mixed(a.id, b.id))
    : unplayed;
  const oldest = open.filter((c) => rested.has(c.id)).sort((a, b) => rested.get(b.id)! - rested.get(a.id)!);
  const rests = oldest.slice(0, restedOf(cards.length));
  const place = new Map(oldest.map((c, i) => [c.id, i]));
  const cardsOf = new Map<string, number>();
  for (const c of [...fresh, ...rests]) cardsOf.set(c.man, (cardsOf.get(c.man) ?? 0) + 1);

  // Played once already: never before one that was not.
  const comesBack = (at: number) => 1000 + (at < rests.length ? (20 * at) / rests.length : 1000 + at);
  const cost = new Map(open.map((c) => [c.id,
    (place.has(c.id) ? comesBack(place.get(c.id)!) : 0)
    + 10 * Math.max(0, MAN_RESTS - (seen.get(c.man) ?? MAN_RESTS))
    // A man on many cards has to start early, or his last ones come one after another.
    - 3 * (cardsOf.get(c.man) ?? 0)
    + random() * (again ? 100 : 1)] as const));
  // A third card of one edition only when nothing else is left, but still before a card that was played.
  const byPrice = (pool: readonly PoolCard[]): PoolCard[] => {
    const price = new Map(pool.map((c) => [c.id, cost.get(c.id)! + (picked.filter((p) => p.edition === c.edition).length < PER_EDITION ? 0 : 500)]));
    return [...pool].sort((a, b) => price.get(a.id)! - price.get(b.id)!);
  };
  const of = (pool: readonly PoolCard[], level: CardLevel) => pool.filter((c) => c.level === level);
  const has = (level: CardLevel) => picked.some((p) => p.level === level);
  const take = (pool: readonly PoolCard[], want: number) => {
    for (let got = 0; got < want && picked.length < CARDS_A_DAY; got += 1) {
      const next = byPrice(pool.filter((c) => !picked.includes(c) && fits(c))).find((c) => !clash(c));
      if (!next) return;
      picked.push(next);
    }
  };
  /** One card of each of these levels, all of which go together: the level with the fewest to choose from first. */
  const oneOfEach = (levels: readonly CardLevel[], pool: readonly PoolCard[], steps = { left: STEPS }): boolean => {
    if (levels.length === 0) return true;
    if (picked.length >= CARDS_A_DAY) return false;
    const [first] = levels.map((level) => ({ level, can: of(pool, level).filter(fits) })).sort((a, b) => a.can.length - b.can.length);
    for (const c of byPrice(first!.can)) {
      if (steps.left <= 0) return false;
      steps.left -= 1;
      if (clash(c)) continue;
      picked.push(c);
      if (oneOfEach(levels.filter((l) => l !== first!.level), pool, steps)) return true;
      picked.pop();
    }
    return false;
  };
  const fill = (pool: readonly PoolCard[]) => {
    const want = shares(Object.fromEntries(CARD_LEVELS.map((l) => [l, of(pool, l).filter((c) => !picked.includes(c)).length + of(picked, l).length])) as Record<CardLevel, number>, CARDS_A_DAY);
    for (const l of ['hard', 'medium', 'easy'] as const) take(of(pool, l), want[l] - of(picked, l).length);
    take(pool, CARDS_A_DAY);
  };
  const missing = CARD_LEVELS.filter((l) => !has(l));
  const any = fresh === unplayed ? open : [...fresh, ...oldest];
  if (!oneOfEach(missing, fresh) && !oneOfEach(missing, any)) for (const l of missing) take(of(any, l), 1);
  fill(fresh);
  fill(rests);
  // The last footballers of a small pool can all be in the day already: then whoever rested longest.
  take(oldest, CARDS_A_DAY);
  if (picked.length < CARDS_A_DAY) return null;
  const dealt = picked.slice(keep.length).map((c) => c.id);
  const order = new Map(dealt.map((id) => [id, random()]));
  return {
    // What stays keeps its place.
    ids: [...keep, ...(keep.length ? dealt : dealt.sort((a, b) => order.get(a)! - order.get(b)!))],
    lacks: CARD_LEVELS.filter((l) => !has(l)).length,
    back: dealt.filter((id) => rested.has(id)).length,
    least: { lacks: missing.filter((l) => of(open, l).length === 0).length, back: Math.max(CARDS_A_DAY - keep.length - unplayed.length, missing.filter((l) => of(unplayed, l).length === 0 && of(open, l).length > 0).length) },
  };
}

/** Pure: on how many days from today on players still meet only cards they never had, and after how many days a card comes back once all were played. */
export function daysWithoutRepeat(cards: ReadonlyArray<Pick<PoolCard, 'id'>>, uses: readonly CardUse[], today: string): { days: number; unused: number; comesBack: number } {
  const seen = new Set<string>();
  let [days, repeats] = [0, false];
  for (const u of [...uses].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    if (u.day > today && !repeats) { if (u.ids.some((id) => seen.has(id))) repeats = true; else days += 1; }
    for (const id of u.ids) seen.add(id);
  }
  const unused = cards.filter((c) => !seen.has(c.id)).length;
  return { days: repeats ? days : days + Math.floor(unused / CARDS_A_DAY), unused, comesBack: Math.floor(cards.length / CARDS_A_DAY) };
}

interface CardRow {
  id: string; source_key: string; edition: string; edition_label: string; name: string; name_ka: string | null; accepted: string[]; overall: number; position: string;
  nation: string; nation_code: string; league: string; club: string; photo_id: number | null; difficulty: string; pac: number; sho: number; pas: number; dri: number; def: number; phy: number;
}
type Shown = { id: string; name: string; edition: string; position: string; overall: number; nation: string; league: string; club: string; stats: Record<string, number>; level: CardLevel; /** The languages it can be shown in. */ languages: readonly string[]; /** The other days that had this card when the day was dealt. */ on?: readonly string[] };

/** Pure: which cards are of one footballer: the same photograph, the same number in the source, or the same name. */
export function menOf(rows: ReadonlyArray<Pick<CardRow, 'id' | 'source_key' | 'name' | 'photo_id'>>): Map<string, string> {
  const up = new Map<string, string>();
  const root = (k: string): string => { const p = up.get(k); if (p === undefined || p === k) return k; const r = root(p); up.set(k, r); return r; };
  for (const r of rows) {
    // Some cards have no number of their own: their key ends in the name.
    const number = r.source_key.split(':')[2];
    for (const k of [`name:${foldText(r.name)}`, ...(r.photo_id ? [`man:${r.photo_id}`] : []), ...(number && /^\d+$/.test(number) ? [`man:${number}`] : [])]) up.set(root(k), root(`card:${r.id}`));
  }
  return new Map(rows.map((r) => [r.id, root(`card:${r.id}`)]));
}

/** Pure: what the game takes for a card: each name in each alphabet, and its last word alone. */
export const answersOf = (r: Pick<CardRow, 'name' | 'name_ka' | 'accepted'>): Set<string> => new Set([r.name, r.name_ka, ...r.accepted].flatMap((name) => {
  const whole = normalizeAnswerString(name);
  return whole ? [whole, whole.split(' ').at(-1)!].filter((x) => x.length > 2) : [];
}));

type Named = Pick<CardRow, 'id' | 'name' | 'name_ka' | 'accepted'>;
const cardAccepted = (c: Named): string[] => [c.name, c.name_ka ?? '', ...c.accepted].filter(Boolean);

/**
 * Precomputes all conflicting card pairs in `pacer()` slices BEFORE dealing so that NO search step ever compares names.
 * Returns an O(1) lookup function `(a, b) => boolean`.
 */
export async function precomputeMixing(
  cards: ReadonlyMap<string, Named>,
  ids: readonly string[] = [...cards.keys()],
  pace: () => Promise<void> = pacer(5),
): Promise<(a: string, b: string) => boolean> {
  const uniqueIds = [...new Set(ids)].filter((id) => cards.has(id));
  const prepared: Array<{ id: string; info: PreparedCardName }> = [];
  const exactIndex = new Map<string, string[]>();
  const phraseIndex = new Map<string, string[]>();
  const addIndex = (map: Map<string, string[]>, key: string, id: string) => {
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(id);
  };
  for (let i = 0; i < uniqueIds.length; i += 1) {
    const id = uniqueIds[i]!;
    const info = prepareCardName(cardAccepted(cards.get(id)!));
    prepared.push({ id, info });
    for (const t of info.exact) addIndex(exactIndex, t, id);
    for (const p of info.phrases) addIndex(phraseIndex, p, id);
    if ((i & 7) === 7) await pace();
  }
  const conflicts = new Map<string, Set<string>>();
  const mark = (a: string, b: string) => {
    let sa = conflicts.get(a);
    if (!sa) { sa = new Set(); conflicts.set(a, sa); }
    sa.add(b);
    let sb = conflicts.get(b);
    if (!sb) { sb = new Set(); conflicts.set(b, sb); }
    sb.add(a);
  };
  let seenKeys = 0;
  for (const map of [exactIndex, phraseIndex]) {
    for (const list of map.values()) {
      if (list.length > 1) {
        for (let i = 0; i < list.length; i += 1) {
          for (let j = i + 1; j < list.length; j += 1) mark(list[i]!, list[j]!);
        }
      }
      seenKeys += 1;
      if ((seenKeys & 255) === 255) await pace();
    }
  }
  for (let i = 0; i < prepared.length; i += 1) {
    const x = prepared[i]!;
    const xSet = conflicts.get(x.id);
    for (let j = i + 1; j < prepared.length; j += 1) {
      const y = prepared[j]!;
      if (!xSet?.has(y.id) && preparedNamesSlipClash(x.info, y.info)) mark(x.id, y.id);
      if ((j & 15) === 15) await pace();
    }
    await pace();
  }
  return (a, b) => conflicts.get(a)?.has(b) ?? false;
}

/** The languages a card can be shown in: his name in their letters, and his country, league and club. */
export const languagesOf = (r: Pick<CardRow, 'name' | 'name_ka' | 'accepted' | 'nation' | 'league' | 'club'>, words: CardWords): string[] =>
  CARD_LOCALES.filter((l) => nameIn(r, l) !== null && words.has('nation', r.nation, l) && words.has('league', r.league, l) && words.has('club', r.club, l));

/**
 * Prepares playable PoolCards from raw card rows in cooperative `pacer()` slices so normalizing hundreds of multilingual
 * cards never blocks the game server (used during both dealing and publication spoilt checks).
 */
export async function preparePoolCards<R extends Pick<CardRow, 'id' | 'source_key' | 'edition' | 'name' | 'name_ka' | 'accepted' | 'difficulty' | 'nation' | 'league' | 'club' | 'photo_id'>>(
  rows: readonly R[],
  played: ReadonlyMap<string, { plays: number; solved: number }>,
  words: CardWords | null,
  pace: () => Promise<void> = pacer(5),
): Promise<{ cards: PoolCard[]; levels: Map<string, CardLevel>; rows: Map<string, R> }> {
  const up = new Map<string, string>();
  const root = (k: string): string => { const p = up.get(k); if (p === undefined || p === k) return k; const r = root(p); up.set(k, r); return r; };
  const rowMap = new Map<string, R>();
  const levels = new Map<string, CardLevel>();
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    rowMap.set(r.id, r);
    const stat = played.get(r.id);
    levels.set(r.id, levelOf(r.difficulty, stat?.plays ?? 0, stat?.solved ?? 0));
    const number = r.source_key.split(':')[2];
    for (const k of [`name:${foldText(r.name)}`, ...(r.photo_id ? [`man:${r.photo_id}`] : []), ...(number && /^\d+$/.test(number) ? [`man:${number}`] : [])]) {
      up.set(root(k), root(`card:${r.id}`));
    }
    if ((i & 7) === 7) await pace();
  }
  const cards: PoolCard[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    if (!words || languagesOf(r, words).length === CARD_LOCALES.length) {
      cards.push({ id: r.id, edition: r.edition, level: levels.get(r.id)!, man: root(`card:${r.id}`), answers: answersOf(r) });
    }
    if ((i & 3) === 3) await pace();
  }
  return { cards, levels, rows: rowMap };
}

interface Facts { cards: PoolCard[]; rows: Map<string, CardRow>; levels: Map<string, CardLevel>; uses: CardUse[]; words: CardWords; sibling: Map<string, Set<string>> }
async function cardFacts(tx: Db, days: readonly string[], pace: () => Promise<void> = pacer(5)): Promise<Facts> {
  const rows = await tx<CardRow[]>`SELECT id::text AS id, source_key, edition, edition_label, name, name_ka, accepted, overall, position, nation, nation_code, league, club, photo_id, difficulty, pac, sho, pas, dri, def, phy FROM fifa_cards WHERE is_active`;
  const played = new Map((await tx<Array<{ id: string; plays: number; solved: number }>>`
    SELECT card_id::text AS id, count(*)::int AS plays, (count(*) FILTER (WHERE solved))::int AS solved FROM daily_challenge_card_outcomes WHERE coins_left IS NOT NULL GROUP BY 1`).map((r) => [r.id, r]));
  const uses = await tx<CardUse[]>`SELECT challenge_day::text AS day, card_ids::text[] AS ids FROM daily_card_detective_sets ORDER BY 1`;
  const others = await tx<Array<{ day: string; name: string; name_ka: string | null; accepted: string[] }>>`
    SELECT s.challenge_day::text AS day, c.name, c.name_ka, c.accepted FROM daily_fifa_card_sets s JOIN fifa_cards c ON c.id = ANY(s.card_ids) WHERE s.challenge_day = ANY(${[...days]}::date[])`;
  const words = await cardWords(tx);
  const { cards, levels, rows: rowMap } = await preparePoolCards(rows, played, words, pace);
  const sibling = new Map<string, Set<string>>();
  for (let i = 0; i < others.length; i += 1) {
    const o = others[i]!;
    sibling.set(o.day, new Set([...(sibling.get(o.day) ?? []), ...answersOf(o)]));
    if ((i & 3) === 3) await pace();
  }
  return { rows: rowMap, levels, uses: [...uses], words, sibling, cards };
}

const shown = (r: CardRow, f: Pick<Facts, 'levels' | 'words'>): Shown => ({
  id: r.id, name: r.name, edition: r.edition_label, position: r.position, overall: r.overall,
  nation: f.words.say('nation', r.nation, 'en'), league: f.words.say('league', r.league, 'en'), club: f.words.say('club', r.club, 'en'),
  stats: { pace: r.pac, shooting: r.sho, passing: r.pas, dribbling: r.dri, defending: r.def, physical: r.phy }, level: f.levels.get(r.id)!, languages: languagesOf(r, f.words),
});

const cardsIn = (content: object): Shown[] => (content as { cards?: Shown[] }).cards ?? [];
export const idsOf = (content: object): string[] => cardsIn(content).map((c) => c.id);

/** Pure: a card as the Day Judge reads it. */
export const cardText = (c: Shown): string =>
  `${c.name} (${c.edition}): ${c.position}, ${c.nation}, ${c.club}${c.league ? `, ${c.league}` : ''}; rating ${c.overall}; ${Object.entries(c.stats).map(([k, v]) => `${k} ${v}`).join(', ')}; dealt as ${c.level === 'easy' ? 'an easy' : `a ${c.level}`} card`;

const rowOf = (day: string, cards: Shown[]): MadeDay => {
  const content = { cards };
  return { day, number: cardDetectiveCalendar.dayNumber(day), contentVersion: contentHash(content), content };
};

/** The days, nearest first. A day that is stored already keeps the cards nobody turned down, when somebody turned one down; otherwise all ten are new. */
async function cardRows(tx: Db, days: readonly string[], _today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), kept: Kept = new Map()): Promise<MadeDay[]> {
  const breathe = pacer(5);
  const f = await cardFacts(tx, days, breathe);
  const playable = new Set(f.cards.map((c) => c.id));
  const uses = [...f.uses];
  // Precompute all name-clash pairs in <= 10 ms slices BEFORE dealing so no search step compares names.
  const mixed = await precomputeMixing(f.rows, f.cards.map((c) => c.id), breathe);
  const keeps = new Map<string, string[]>();
  for (const day of days) {
    await breathe();
    const now = f.uses.find((u) => u.day === day)?.ids ?? [];
    const fine = (id: string) => playable.has(id) && !avoid.has(id);
    const good = now.filter(fine);
    const stays = kept.get(day);
    const there = stays && givenSince(stays.row, f.uses);
    const ids = stays ? idsOf(stays.row.content).filter((id) => stays.keys.has(id) && fine(id) && !there!.has(id)) : good.length < now.length ? good : [];
    // Two cards the game takes for one another are not asked on one day: the second one waits for another.
    keeps.set(day, ids.reduce<string[]>((all, id) => (all.some((x) => mixed(x, id)) ? all : [...all, id]), []));
  }
  const dealt: CardUse[] = [];
  const weak = new Set<string>();
  for (const day of days) {
    await breathe();
    // What stays in another day of the round is taken before that day's turn comes.
    const not = new Set([...avoid, ...[...keeps].flatMap(([other, ids]) => (other === day ? [] : ids))]);
    let ids: string[] | null = null;
    for (const best of tries({ day, cards: f.cards, uses, random: seeded(seedOf()), keep: keeps.get(day)!, not, answered: f.sibling.get(day), mixed, lowered: () => weak.add(day) })) { ids = best; await breathe(); }
    if (!ids) break;
    uses.push({ day, ids });
    dealt.push({ day, ids });
  }
  const out: MadeDay[] = [];
  for (const { day, ids } of dealt) {
    await breathe();
    const others = otherDays(uses, day);
    out.push({ ...rowOf(day, ids.map((id) => ({ ...shown(f.rows.get(id)!, f), on: others(id) }))), ...(weak.has(day) && { weak: 'levels are missing or cards came back though others could have been dealt' }) });
  }
  return out;
}

/** Pure: the cards of a dealt day that another day got since. */
function givenSince({ day, content }: Pick<MadeDay, 'day' | 'content'>, uses: readonly CardUse[]): Set<string> {
  const others = otherDays(uses, day);
  return new Set(cardsIn(content).filter((c) => others(c.id).some((d) => !c.on?.includes(d))).map((c) => c.id));
}

export const CARD_DETECTIVE: DayMaker = {
  label: 'Card Detective',
  table: 'card_detective_days',
  column: 'cards',
  ahead: 30,
  calendar: cardDetectiveCalendar,
  today: cardDetectiveToday,
  // The lock the game takes when it deals a day itself.
  lock: 'daily_fifa_card_sets:allocate',
  rooms: { table: 'room_pool', game: 'card_detective' },
  rows: cardRows,
  items: async (_tx, rows) => rows.map((r) => cardsIn(r.content).map((c): JudgedItem => ({ key: c.id, text: cardText(c) }))),

  /** Days the game dealt itself, while HQ was off or had none, are written down as they were played. */
  async before(tx) {
    const own = await tx<Array<{ day: string; ids: string[] }>>`
      SELECT s.challenge_day::text AS day, s.card_ids::text[] AS ids FROM daily_card_detective_sets s
       WHERE s.challenge_day >= ${cardDetectiveCalendar.START} AND NOT EXISTS (SELECT 1 FROM card_detective_days d WHERE d.day = s.challenge_day) ORDER BY 1`;
    if (own.length === 0) return;
    const f = await storedCards(tx, own.flatMap((o) => o.ids));
    const rows = own.map((o) => rowOf(o.day, o.ids.flatMap((id) => f.get(id) ?? [])));
    await tx`INSERT INTO card_detective_days (day, number, content_version, cards)
      SELECT (r->>'day')::date, (r->>'number')::int, (r->>'contentVersion')::bigint, r->'content' FROM jsonb_array_elements(${tx.json(rows as never)}) AS r ON CONFLICT (day) DO NOTHING`;
  },

  /** A card that was switched off, that a language lost, or that another day got, while the day was read. */
  async spoilt(tx, rows) {
    const breathe = pacer(5);
    const { cards, uses } = await cardFacts(tx, rows.map((r) => r.day), breathe);
    const playable = new Set(cards.map((c) => c.id));
    const dealt = uses.filter((u) => !rows.some((r) => r.day === u.day));
    const out = new Set<string>();
    for (const row of rows) {
      await breathe();
      const ids = idsOf(row.content);
      if (ids.some((id) => !playable.has(id)) || givenSince(row, dealt).size) out.add(row.day);
      else dealt.push({ day: row.day, ids });
    }
    return out;
  },

  /** The day the game plays. One that is there already is never written over: players may have it. */
  async stored(tx, row) {
    await tx`INSERT INTO daily_card_detective_sets (challenge_day, card_ids) VALUES (${row.day}::date, ${tx.array(idsOf(row.content))}::uuid[])`;
  },
  async strays(tx, day) {
    const [r] = await tx<Array<{ here: { cards?: Shown[] }; there: string[] | null }>>`
      SELECT d.cards AS here, (SELECT card_ids::text[] FROM daily_card_detective_sets s WHERE s.challenge_day = d.day FOR UPDATE) AS there FROM card_detective_days d WHERE d.day = ${day}::date`;
    return !!r && idsOf(r.here).join() !== (r.there ?? []).join();
  },
};

/** Whether another day got one of these cards since the day was replaced (`replaced`: its row in harness.replaced_days). */
export async function givenAway(tx: Db, replaced: string, day: string, content: object): Promise<boolean> {
  const [row] = await tx<Array<{ yes: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM daily_card_detective_sets s JOIN harness.replaced_days r ON r.id = ${replaced}::bigint
                    WHERE s.challenge_day <> ${day}::date AND s.created_at > r.replaced_at AND s.card_ids && ${tx.array(idsOf(content))}::uuid[]) AS yes`;
  return row!.yes;
}

/** Cards as a day shows them, by id: also those that are switched off since. */
async function storedCards(tx: Db, ids: readonly string[]): Promise<Map<string, Shown>> {
  const rows = await tx<CardRow[]>`SELECT id::text AS id, source_key, edition, edition_label, name, name_ka, accepted, overall, position, nation, nation_code, league, club, photo_id, difficulty, pac, sho, pas, dri, def, phy FROM fifa_cards WHERE id = ANY(${[...new Set(ids)]}::uuid[])`;
  const words = await cardWords(tx);
  const levels = new Map(rows.map((r) => [r.id, levelOf(r.difficulty, 0, 0)]));
  return new Map(rows.map((r) => [r.id, shown(r, { levels, words })]));
}

/** What HQ says of the pool: it does not fill itself, so how long it lasts is a person's business. */
export async function cardPool(tx: Db, today: string): Promise<CardPool> {
  const rows = await tx<Array<Pick<CardRow, 'id' | 'name' | 'name_ka' | 'accepted' | 'nation' | 'league' | 'club'>>>`SELECT id::text AS id, name, name_ka, accepted, nation, league, club FROM fifa_cards WHERE is_active`;
  const words = await cardWords(tx);
  const cards = rows.filter((r) => languagesOf(r, words).length === CARD_LOCALES.length);
  const uses = await tx<CardUse[]>`SELECT challenge_day::text AS day, card_ids::text[] AS ids FROM daily_card_detective_sets`;
  return { ...daysWithoutRepeat(cards, uses, today), cards: cards.length, unwritten: rows.length - cards.length };
}
/** `cards`: those that can be dealt. `unwritten`: those that cannot, because a language has no name or word for them. */
export interface CardPool { days: number; unused: number; comesBack: number; cards: number; unwritten: number }
/** From here on somebody has to decide where new cards come from. */
export const CARDS_LOW_DAYS = 30;
/** Pure: the same in one sentence. */
export const poolSays = (p: CardPool): string => {
  if (p.cards === 0) return `No card can be dealt yet: ${p.unwritten} cards wait for a name or word in some language`;
  const left = p.days > 0 ? `${p.days} day${p.days === 1 ? '' : 's'} left without a repeat` : p.unused > 0 ? `The ${p.unused} cards nobody had yet do not fill a day` : 'Every card has been played';
  const waits = p.unwritten > 0 ? `. ${p.unwritten} more cards wait for a name or word in some language` : '';
  return `No new cards come in. ${left}; after that a card comes back after about ${p.comesBack} days${waits}`;
};

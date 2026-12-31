import { newGameKeys, type NewGameKey } from '../games/new-games.js';
import { sql } from '../../db/index.js';
import { clubPairKey } from '../wordgame-daily/wordgame-daily.seed.js';
import { answerSet, daysApart, footballers, newestRelease } from './harness.days.facts.js';
import { kindOf } from './harness.days.mines.js';
import { pairsNow } from './harness.days.pairs.js';
import { BIG_NATIONS } from './harness.days.race.js';
import { listsAround, movedLists, unrest, type NearList } from './harness.days.top10.js';
import type { OwnKey } from './harness.days.own.js';
import type { Plan, RemadeGame } from './harness.days.remake.js';

// What a plan to make stored days again changes, in numbers: the same ones for the days as they are and as they would be.

type Row = { day: string; content: object };
type Numbers = Record<string, number>;
const isNewGame = (game: RemadeGame): game is NewGameKey => (newGameKeys as readonly string[]).includes(game);
const share = (n: number, of: number): number => (of ? Math.round((1000 * n) / of) / 10 : 0);
const mean = (xs: readonly number[]): number => (xs.length ? Math.round((10 * xs.reduce((a, b) => a + b, 0)) / xs.length) / 10 : 0);
type Count = (rows: readonly Row[]) => Numbers;

/** Pure: how often a text comes back sooner than `days` days after the last time. */
export function backWithin(days: number, shown: ReadonlyArray<{ day: string; key: string }>): number {
  const last = new Map<string, string>();
  let soon = 0;
  for (const s of [...shown].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    const before = last.get(s.key);
    if (before && daysApart(before, s.day) < days) soon += 1;
    last.set(s.key, s.day);
  }
  return soon;
}

const DULL = new Set(['year', 'born', 'body', 'nation']);
const mines: Count = (rows) => {
  const rounds = rows.flatMap((r) => (r.content as { rounds: Array<{ prompt: { en: string } }> }).rounds.map((x, i) => ({ day: r.day, at: i, key: x.prompt.en, dull: DULL.has(kindOf(x.prompt.en) ?? '') })));
  const ranked = rounds.filter((r) => r.at < 5);
  return {
    'filler claims (birth, height, year, country), % of all': share(rounds.filter((r) => r.dull).length, rounds.length),
    'filler claims, % of the five that count for the rank': share(ranked.filter((r) => r.dull).length, ranked.length),
    'claims back within 8 days': backWithin(8, rounds), 'different claims': new Set(rounds.map((r) => r.key)).size,
  };
};

const race: Count = (rows) => {
  const big = rows.map((r) => (r.content as { racers: string[] }).racers.filter((x) => BIG_NATIONS.has(x)).length);
  return { 'days without a big nation': big.filter((n) => n === 0).length, 'days with one': big.filter((n) => n === 1).length, 'days with two or more': big.filter((n) => n >= 2).length };
};

async function pairs(today: string): Promise<Count> {
  const { options, chance } = await pairsNow(sql, today);
  const asked = new Set(options.map((o) => o.key));
  return (rows) => {
    const days = rows.map((r) => (r.content as { pairs: Array<{ a: { key: string }; b: { key: string } }> }).pairs);
    const known = (at: number, to: number) => mean(days.flatMap((d) => d.slice(at, to)).flatMap((p) => { const e = chance(p.a.key, p.b.key); return e === undefined ? [] : [100 * e]; }));
    return {
      'chance to solve pair 1, %': known(0, 1), 'pairs 2 and 3, %': known(1, 3), 'pairs 4 to 10, %': known(3, 10),
      'pairs the maker would not ask any more': days.flat().filter((p) => !asked.has(clubPairKey(p.a.key, p.b.key))).length,
    };
  };
}

async function boards(): Promise<Count> {
  const people = await footballers(sql, await answerSet(sql), await newestRelease(sql), 1);
  const fame = new Map(people.map((p) => [p.id, p.fame]));
  return (rows) => {
    const all = rows.map((r) => (r.content as { board: { groups: Array<{ key: string; members: string[] }>; tiles: Array<{ id: string; player: string; name: Record<string, string> }> } }).board);
    const groups = all.flatMap((b) => b.groups.map((g) => ({ kind: g.key.split(':')[0]!, known: g.members.filter((m) => (fame.get(b.tiles.find((t) => t.id === m)!.player) ?? 0) >= 40).length })));
    return {
      ...Object.fromEntries(['nation', 'club', 'trophy', 'manager', 'born'].map((k) => [`${k} groups`, groups.filter((g) => g.kind === k).length])),
      'well-known men in a group of four': mean(groups.map((g) => g.known)), 'mean fame of the sixteen': mean(all.flatMap((b) => b.tiles.map((t) => fame.get(t.player) ?? 0))),
      'boards with every name in Greek': all.filter((b) => b.tiles.every((t) => t.name.el)).length,
    };
  };
}

/** Pure: how a run of lists reads. */
export function orderNumbers(lists: readonly NearList[], days: readonly string[]): Numbers {
  const mine = lists.filter((l) => days.includes(l.day)).sort((a, b) => (a.day < b.day ? -1 : 1));
  const next = mine.map((l) => [lists.find((x) => daysApart(x.day, l.day) === 1), l] as const).flatMap(([a, b]) => (a ? [[a, b] as const] : []));
  return {
    'country lists the day after another': next.filter(([a, b]) => a.kind === 'nation' && b.kind === 'nation').length,
    'a series of country lists back within 14 days': mine.filter((l) => l.kind === 'nation' && lists.some((x) => { const gap = daysApart(x.day, l.day); return gap > 0 && gap < 14 && x.family !== null && x.family === l.family; })).length,
    'any series back within 14 days': mine.filter((l) => lists.some((x) => { const gap = daysApart(x.day, l.day); return gap > 0 && gap < 14 && x.family !== null && x.family === l.family; })).length,
    'two hard days in a row': next.filter(([a, b]) => a.tier === 'hard' && b.tier === 'hard').length,
    'how badly the days sit beside each other': Math.round(unrest(days, lists)),
  };
}

/** How a run of card days is mixed, and how soon a footballer is back. */
const cards: Count = (rows) => {
  const days = rows.map((r) => ({ day: r.day, cards: (r.content as { cards: Array<{ id: string; name: string; level: string }> }).cards }));
  const least = (level: string) => (days.length ? Math.min(...days.map((d) => d.cards.filter((c) => c.level === level).length)) : 0);
  const shown = days.flatMap((d) => d.cards.map((c) => ({ day: d.day, id: c.id, name: c.name })));
  return {
    'fewest easy cards in a day': least('easy'), 'fewest medium cards in a day': least('medium'), 'fewest hard cards in a day': least('hard'),
    'cards twice in these days': shown.length - new Set(shown.map((s) => s.id)).size, 'footballers back within 7 days': backWithin(7, shown.map((s) => ({ day: s.day, key: s.name }))),
  };
};

const COUNTS: Record<Exclude<RemadeGame, 'tenable' | 'codenames' | 'draft' | OwnKey | NewGameKey>, (today: string) => Promise<Count>> = {
  'shared-player': pairs, conexiones: boards, buscaminas: () => Promise.resolve(mines), 'dato-falso': () => Promise.resolve(() => ({})), 'football-race': () => Promise.resolve(race), 'card-detective': () => Promise.resolve(cards),
};

export async function numbersOf(plan: Plan): Promise<{ before: Numbers; after: Numbers }> {
  const days = plan.days.map((d) => d.day);
  if (plan.game === 'tenable') {
    if (days.length === 0) return { before: {}, after: {} };
    const lists = await listsAround(sql, days[0]!, days.at(-1)!);
    return { before: orderNumbers(lists, days), after: orderNumbers(movedLists(lists, new Map(plan.days.map((d) => [d.day, d.from!]))), days) };
  }
  if (plan.game === 'codenames' || plan.game === 'draft' || plan.game === 'pistas' || plan.game === 'darts501' || isNewGame(plan.game)) return { before: {}, after: {} };
  const count = await COUNTS[plan.game](plan.madeAt.slice(0, 10));
  return { before: count(plan.days.map((d) => ({ day: d.day, content: d.before.content }))), after: count(plan.days.map((d) => ({ day: d.day, content: d.after.content }))) };
}

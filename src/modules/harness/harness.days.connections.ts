import { createHash, randomInt } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { conexionesCalendar } from '../conexiones/conexiones.days.js';
import { dayBoardSchema, type DayBoard } from '../conexiones/conexiones.rules.js';
import { foldName, writeLedger as writeConexionesLedger } from '../conexiones/conexiones.seed.js';
import { CONEXIONES_CONTENT_LOCK, countPartitions, CX_LIMITS, type CxDifficulty, type CxTier } from '../room/games/conexiones/conexiones.rules.js';
import { careerOver, careers, FINALS, managerSpells, mayChange, mayMove, mentions, portraitUrl, rulesOut, seasonsAt, withoutNamesakes, wonThere, type Career, type Spell } from './harness.days.careers.js';
import { clubCore, clubNames, countryOf, refName } from './harness.days.places.js';
import {
  answerSet, clues, daysApart, footballers, foldText, isPlayerId, LANGS, mergeClubs, newestRelease, pacer, restClash, seeded, standing, text12, type Clue, type DayMaker, type Held, type Footballer, type JudgedItem, type Lang, type MadeDay, type Text12,
} from './harness.days.facts.js';
import type { Unfit } from './harness.wishes.days.js';
import { TROPHIES } from './harness.days.oddone.js';

// Connections days, made by HQ. A board is sixteen footballers in four groups: national teams, clubs, a trophy or a
// manager. Years of birth stay in the rooms: nobody finds them.
//
// Each of the sixteen is looked at against all four links:
//   yes    the answer set lists him and his career page agrees;
//   no     his career rules it out and his page agrees: for good;
//   open   the same, but a transfer or a final may change it before the day is played;
//   maybe  anything else. A footballer who is a "maybe" for any link of a board is not on it.
//
// The sixteen must split into the four groups in one way only, and still do after any single "open" has come true. A
// few footballers who fit two groups are put in on purpose: that is the fun of the game.
//
// Link texts are those of the stored boards, in twelve languages. A manager's line is his stored name in a sentence
// that never bends it.

type Db = typeof sql;
export type LinkKind = 'club' | 'nation' | 'trophy' | 'manager' | 'born';
export type Cell = 'yes' | 'no' | 'open' | 'maybe';
export interface Link {
  key: string;
  kind: LinkKind;
  text: Text12;
  /** What its wrong options are taken from first: links with the same mark. */
  near: string | null;
  /** How well known it is, 0 to 100. */
  known: number;
  cell(id: string, career: Career, made: string, day: string): Cell;
}
export interface Shown { day: string | null; board: string; group: string; link: string; pid: string; name: string }
export interface Person { p: Footballer; career: Career; name: string }

const MIN_FAME = 25;
/** `links`: how much of its own rest a link gets. */
interface Rests { player: number; sameLink: number; links?: number }
/** Days before a footballer comes back, and before he is under the same link again. The later ones are for a day the first leaves empty. */
const RESTS: readonly Rests[] = [{ player: 14, sameLink: 240 }, { player: 10, sameLink: 120 }, { player: 7, sameLink: 60 }, { player: 5, sameLink: 45, links: 0.5 }];
/** Days before a link comes back. */
const LINK_REST_DAYS: Record<LinkKind, number> = { club: 7, nation: 5, trophy: 4, manager: 20, born: 7 };
/**
 * What a board is made of, and how often. Measured on 3,594 finished runs (26 October to 25 December 2026): a national team
 * was found by 63 of 100, a club by 27, a trophy by 18, a year of birth by 11, and four groups by 10. No board had a manager.
 */
const MIXES: ReadonlyArray<readonly [number, readonly LinkKind[]]> = [
  [6, ['nation', 'nation', 'club', 'club']], [2, ['nation', 'nation', 'club', 'trophy']], [2, ['nation', 'club', 'club', 'trophy']], [1, ['nation', 'club', 'club', 'manager']],
];
/** Combinations of four links tried for each rest. Most fail: one of the four has too few rested, well-known footballers left. A day for which all of them fail takes about two seconds of slices. */
const TRIES = 300;
const TRAPS = [0, 0, 1, 1, 1, 2] as const;
/** How much sooner a famous footballer is drawn than a lesser one. */
const FAME_PULL = 2;
/** From this fame up most fans know a footballer, and so many of a group have to be. */
const WELL_KNOWN = 40;
const KNOWN_OF_FOUR = 3;

const MANAGER_LINES: Record<Lang, (x: string) => string> = {
  en: (x) => `Played under ${x}`, es: (x) => `Entrenados por ${x}`, ka: (x) => `მათი მწვრთნელი: ${x}`, tr: (x) => `Teknik direktörleri: ${x}`, ru: (x) => `Их тренер: ${x}`, pt: (x) => `Treinados por ${x}`,
  de: (x) => `Spielten unter ${x}`, fr: (x) => `Entraînés par ${x}`, el: (x) => `Προπονητής τους: ${x}`, it: (x) => `Allenati da ${x}`, id: (x) => `Pernah dilatih ${x}`, ar: (x) => `مدربهم: ${x}`,
};
const inAll = (make: (lang: Lang) => string): Text12 => Object.fromEntries(LANGS.map((l) => [l, make(l)])) as Text12;

const settled = (safe: boolean): Cell => (safe ? 'no' : 'open');

export function clubLink(key: string, text: Text12, same: readonly Clue[], fame: ReadonlyMap<string, number>): Link {
  const refs = same.map((c) => c.ref);
  const names = clubNames(same.flatMap((c) => [refName(c.ref).replaceAll('-', ' '), ...(c.label ? [c.label.en] : [])]));
  const players = new Set(same.flatMap((c) => [...c.players]));
  const country = countryOf(refs[0]!);
  return {
    key, kind: 'club', text, near: country, known: standing(players, fame),
    cell: (id, career, made, day) => {
      if (players.has(id)) return mentions(career, names, true) ? 'yes' : 'maybe';
      return career.whole && rulesOut(career, refs) && !mentions(career, names) ? settled(!mayMove(career, made, day, country)) : 'maybe';
    },
  };
}

export function trophyLink(key: string, text: Text12, won: Clue, squads: ReadonlySet<string>): Link {
  const { page, country } = TROPHIES[won.ref]!;
  return {
    key, kind: 'trophy', text, near: country === null ? 'europe' : 'country', known: 60,
    cell: (id, career, made, day) => {
      const onPage = career.honours.some((h) => page.test(h));
      if (won.players.has(id)) return wonThere(career, page, country) ? 'yes' : 'maybe';
      return rulesOut(career, [won.ref]) && !onPage && !squads.has(id) && career.honours.length > 0 ? settled(careerOver(career, made) || !mayChange(made, day, FINALS)) : 'maybe';
    },
  };
}

/** What the career pages call a country the stored boards name otherwise. */
const PAGE_NAMES: Record<string, string[]> = { turkiye: ['turkey', 'turkiye'] };
export function nationLink(key: string, text: Text12, countries: readonly Clue[]): Link | null {
  const slug = key.slice('nation:'.length);
  const names = PAGE_NAMES[slug] ?? [slug.replaceAll('-', ' ')];
  const same = countries.filter((c) => c.label && names.includes(foldText(c.label.en)));
  if (same.length === 0) return null;
  const refs = same.map((c) => c.ref);
  const players = new Set(same.flatMap((c) => [...c.players]));
  return {
    key, kind: 'nation', text, near: 'nation', known: 60,
    cell: (id, career, made) => {
      if (players.has(id)) return career.nations.some((n) => n.caps > 0 && names.includes(foldText(n.name))) ? 'yes' : 'maybe';
      if (!career.whole || !rulesOut(career, refs) || career.nations.some((n) => names.some((x) => foldText(n.name).includes(x)))) return 'maybe';
      // More than three caps for a country tie him to it.
      return careerOver(career, made) || career.nations.some((n) => n.caps > 3) ? 'no' : 'open';
    },
  };
}

export const bornLink = (year: number, text: Text12): Link => ({
  key: `born:${year}`, kind: 'born', text, near: 'born', known: 60,
  cell: (_, career) => (career.born === null ? 'maybe' : career.born.startsWith(`${year}-`) ? 'yes' : 'no'),
});

/** `spells`: the teams on the manager's own page. He counts as "played under" when both pages have the two there in the same season, which he did not spend on loan. */
export function managerLink(clue: Clue, spells: readonly Spell[]): Link | null {
  if (!clue.label || spells.length === 0) return null;
  const label = clue.label;
  const teams = spells.map((s) => ({ ...s, names: clubNames(s.name.split(' | ')) }));
  const years = (a: { from: number; to: number }, b: { from: number; to: number }) => Math.min(a.to, b.to) - Math.max(a.from, b.from);
  return {
    key: clue.ref, kind: 'manager', text: inAll((l) => MANAGER_LINES[l](label[l])), near: 'manager', known: 60,
    cell: (id, career, made) => {
      const together = () => teams.some((t) => career.spells.some((s) => s.games > 0 && s.name.split(' | ').some((n) => t.names.includes(n)) && seasonsAt(s, career.spells).some((y) => t.from <= y && y < t.to)));
      const met = () => teams.some((t) => career.spells.some((s) => years(t, s) >= 0 && s.name.split(' | ').some((n) => t.names.some((x) => ` ${n} `.includes(` ${x} `)))));
      if (clue.players.has(id)) return together() ? 'yes' : 'maybe';
      const national = teams.some((t) => career.nations.some((n) => t.names.includes(clubCore(n.name))));
      return rulesOut(career, [clue.ref]) && !met() && !national ? settled(careerOver(career, made)) : 'maybe';
    },
  };
}

const EASE: Record<LinkKind, number> = { club: 0, nation: 0.4, trophy: 1, manager: 1.2, born: 2.2 };

interface Seat { person: Person; group: number }
type CellOf = (link: Link, person: Person) => Cell;
/** Pure: whether a board keeps its one solution when any one of its footballers comes to fit one more group (`open`). `fits`: those that are certain. */
export function standsAnyMove(seats: ReadonlyArray<{ group: number; fits: readonly number[]; open: readonly number[] }>): boolean {
  const reach = [0, 1, 2, 3].map((a) => [0, 1, 2, 3].map((b) => seats.some((s) => s.group === a && b !== a && s.fits.includes(b))));
  for (const k of [0, 1, 2, 3]) for (const a of [0, 1, 2, 3]) for (const b of [0, 1, 2, 3]) if (reach[a]![k] && reach[k]![b]) reach[a]![b] = true;
  return seats.every((s) => !reach[s.group]![s.group] && s.open.every((to) => !reach[to]![s.group]));
}

/** Pure: sixteen footballers for four links, or null when this four does not work out. */
async function seatAll(links: readonly Link[], people: readonly Person[], cellOf: CellOf, excluded: (person: Person, link: Link) => boolean, random: () => number): Promise<Seat[] | null> {
  const turn = pacer();
  const could: Array<{ person: Person; fits: number[]; open: number[] }> = [];
  for (const person of people) {
    await turn();
    const cells = links.map((l) => cellOf(l, person));
    const at = (cell: Cell) => cells.flatMap((c, i) => (c === cell ? [i] : []));
    const fits = at('yes');
    if (!cells.includes('maybe') && (fits.length === 1 || fits.length === 2)) could.push({ person, fits, open: at('open') });
  }
  if (links.some((_, g) => could.filter((c) => c.fits.includes(g)).length < 4)) return null;
  const draw = <T extends { person: Person }>(from: readonly T[], n: number) => from.map((x) => ({ x, at: x.person.p.fame ** FAME_PULL * random() })).sort((a, b) => b.at - a.at).slice(0, n).map((o) => o.x);
  for (let round = 0; round < 12; round += 1) {
    await turn();
    const seats: Array<Seat & { fits: number[]; open: number[] }> = [];
    const taken = new Set<string>();
    let wanted = TRAPS[Math.floor(random() * TRAPS.length)]!;
    for (const group of [0, 1, 2, 3].map((g) => ({ g, at: random() })).sort((a, b) => a.at - b.at).map((x) => x.g)) {
      const free = could.filter((c) => c.fits.includes(group) && !taken.has(c.person.p.id) && !taken.has(c.person.name) && !excluded(c.person, links[group]!));
      const traps = wanted > 0 ? draw(free.filter((c) => c.fits.length === 2), 1 + Math.floor(random() * Math.min(2, wanted))) : [];
      wanted -= traps.length;
      let sat = 0;
      for (const c of [...traps, ...draw(free.filter((x) => x.fits.length === 1), 8)]) {
        if (sat === 4 || taken.has(c.person.name)) continue;
        seats.push({ ...c, group });
        taken.add(c.person.p.id).add(c.person.name);
        sat += 1;
      }
    }
    if (seats.length !== 16 || !standsAnyMove(seats)) continue;
    // Four names nobody knows are a guess, not a group.
    if ([0, 1, 2, 3].some((g) => seats.filter((s) => s.group === g && s.person.p.fame >= WELL_KNOWN).length < KNOWN_OF_FOUR)) continue;
    if (countPartitions(seats.map((s) => s.person.p.id), ['0', '1', '2', '3'], Object.fromEntries(seats.map((s) => [s.person.p.id, s.fits.map(String)]))) === 1) return seats;
  }
  return null;
}

/** Pure: whether two rows are about one man: by id, or by name (he can come from two sources). */
const whos = (person: Person): string[] => [`id:${person.p.id}`, `id:${person.p.pid}`, `name:${person.name}`];

/** A footballer under a link. */
const seatKey = (link: string, player: string) => `${link}|${player}`;

/** Pure: the board of a day, or null when no good one is left. `avoid`: footballers under a link that were turned down. */
export async function connectionsBoard(made: string, day: string, links: readonly Link[], people: readonly Person[], shown: readonly Shown[], rooms: readonly Shown[], seed: number, avoid: ReadonlySet<string> = new Set(), lowered: () => void = () => {}): Promise<DayBoard | null> {
  const cells = new Map<Link, Map<Person, Cell>>(links.map((l) => [l, new Map()]));
  const cellOf: CellOf = (link, person) => {
    const known = cells.get(link)!;
    let cell = known.get(person);
    if (!cell) known.set(person, (cell = avoid.has(seatKey(link.key, person.p.id)) ? 'maybe' : link.cell(person.p.id, person.career, made, day)));
    return cell;
  };
  for (const [level, rests] of RESTS.entries()) {
    const board = await boardWith(rests, day, links, people, cellOf, shown, rooms, seed);
    if (board) { if (level > 0) lowered(); return board; }
  }
  return null;
}

async function boardWith(rests: Rests, day: string, links: readonly Link[], people: readonly Person[], cellOf: CellOf, shown: readonly Shown[], rooms: readonly Shown[], seed: number): Promise<DayBoard | null> {
  const random = seeded(seed);
  const turn = pacer();
  const nearest = new Map<string, number>();
  const seen = (key: string, gap: number) => nearest.set(key, Math.min(nearest.get(key) ?? Infinity, gap));
  for (const s of shown) {
    if (s.day === null) continue;
    const gap = Math.abs(daysApart(s.day, day));
    seen(s.link, gap);
    for (const who of [`id:${s.pid}`, `name:${s.name}`]) { seen(who, gap); seen(`${who}|${s.link}`, gap); }
  }
  // Whoever the rooms have under a link is never under it here: the other side's reveal would give the group away.
  const inRooms = new Set(rooms.flatMap((r) => [`id:${r.pid}|${r.link}`, `name:${r.name}|${r.link}`]));
  const roomGroups = new Map<string, Set<string>>();
  for (const r of rooms) roomGroups.set(`${r.board}|${r.group}`, (roomGroups.get(`${r.board}|${r.group}`) ?? new Set()).add(`id:${r.pid}`).add(`name:${r.name}`));
  const rested = (key: string, days: number) => (nearest.get(key) ?? Infinity) >= days;
  const free = people.filter((x) => whos(x).every((w) => rested(w, rests.player)));
  const excluded = (x: Person, link: Link) => whos(x).some((w) => inRooms.has(`${w}|${link.key}`) || !rested(`${w}|${link.key}`, rests.sameLink));
  const open = links.filter((l) => rested(l.key, LINK_REST_DAYS[l.kind] * (rests.links ?? 1)));
  // A link that has rested long comes before one just off its rest, a famous one well before a small one: how known a club
  // is says most about whether it is found (correlation 0.58).
  const chance = (l: Link) => l.known ** 3 * Math.min(60, nearest.get(l.key) ?? 60);
  const oneOf = <T>(from: readonly T[], weight: (x: T) => number): T | undefined => {
    let left = random() * from.reduce((s, x) => s + weight(x), 0);
    return from.find((x) => (left -= weight(x)) <= 0) ?? from.at(-1);
  };
  for (let i = 0; i < TRIES; i += 1) {
    await turn();
    const mix = oneOf(MIXES, (m) => m[0])![1];
    const four: Link[] = [];
    for (const kind of mix) { const l = oneOf(open.filter((x) => x.kind === kind && !four.includes(x)), chance); if (l) four.push(l); }
    if (four.length < 4) continue;
    const seats = await seatAll(four, free, cellOf, excluded, random);
    if (!seats) continue;
    if ([0, 1, 2, 3].some((g) => [...roomGroups.values()].some((room) => seats.filter((s) => s.group === g && whos(s.person).some((w) => room.has(w))).length >= 3))) continue;
    const board = asBoard(day, four, seats, links, cellOf, random);
    if (board) return board;
  }
  return null;
}

function asBoard(day: string, four: readonly Link[], seats: readonly Seat[], links: readonly Link[], cellOf: CellOf, random: () => number): DayBoard | null {
  const shuffled = <T>(list: readonly T[]) => list.map((x) => ({ x, at: random() })).sort((a, b) => a.at - b.at).map((o) => o.x);
  const id = `cx-${createHash('sha256').update([day, ...seats.map((s) => s.person.p.id).sort()].join('|')).digest('hex').slice(0, 12)}`;
  const tileOf = (person: Person) => createHash('sha256').update(`${id}|${person.p.id}`).digest('hex').slice(0, 8);
  const members = (g: number) => seats.filter((s) => s.group === g).map((s) => s.person);
  const tiers = four.map((l, g) => ({ g, at: EASE[l.kind] - members(g).reduce((s, x) => s + x.p.fame, 0) / 240 - (l.kind === 'club' ? l.known / 100 : 0) })).sort((a, b) => a.at - b.at).map((x) => x.g);
  const groups = tiers.map((g, i) => {
    const link = four[g]!;
    // A wrong option stays wrong: for good for two of the four, or three would all have to move there until then.
    const wrong = shuffled(links.filter((l) => {
      if (l.kind !== link.kind || four.includes(l)) return false;
      const cells = members(g).map((x) => cellOf(l, x));
      return cells.filter((c) => c === 'no').length >= 2 || cells.filter((c) => c === 'no' || c === 'open').length >= 3;
    }));
    const close = (l: Link) => (l.kind === 'born' ? Math.abs(Number(l.key.slice(5)) - Number(link.key.slice(5))) > 5 : l.near !== link.near);
    const decoys = [...wrong.filter((l) => !close(l)), ...wrong.filter(close)].slice(0, 3);
    return { id: `${id}-g${i + 1}`, tier: (i + 1) as CxTier, key: link.key, link: link.text, decoys: decoys.map((d) => d.text), members: shuffled(members(g).map(tileOf)) };
  });
  const parsed = dayBoardSchema.safeParse({ board: {
    id, difficulty: 'medium',
    tiles: shuffled(seats.map((s) => s.person)).map((x) => ({ id: tileOf(x), player: x.p.id, name: { en: x.career.name!.en, ka: x.career.name!.ka, ru: x.career.name!.ru, ar: x.career.name!.ar, el: x.career.name!.el }, portrait: portraitUrl(x.p.id) })),
    groups,
  } });
  return parsed.success ? parsed.data : null;
}

/** Pure: every link that has a text in twelve languages, the most used wording of each. */
export function linksOf(texts: ReadonlyArray<{ key: string; text: unknown }>, lists: readonly Clue[], managers: ReadonlyMap<string, readonly Spell[]>, fame: ReadonlyMap<string, number>): Link[] {
  const byKey = new Map<string, Text12>();
  for (const t of texts) { const text = text12(t.text); if (text && !byKey.has(t.key)) byKey.set(t.key, text); }
  const out: Link[] = [];
  for (const same of mergeClubs(lists.filter((c) => c.family === 'club'))) {
    const key = same.map((c) => `club:${refName(c.ref)}`).find((k) => byKey.has(k));
    if (key) out.push(clubLink(key, byKey.get(key)!, same, fame));
  }
  const trophies = lists.filter((c) => c.family === 'trophy_award');
  for (const won of trophies.filter((c) => c.how === 'winning-campaign-appearance' && TROPHIES[c.ref])) {
    const key = won.ref.replace(':uefa-', ':').replace(/-title$/, '');
    if (byKey.has(key)) out.push(trophyLink(key, byKey.get(key)!, won, new Set(trophies.filter((c) => c.ref === won.ref && c !== won).flatMap((c) => [...c.players]))));
  }
  for (const [key, text] of byKey) {
    const link = key.startsWith('nation:') ? nationLink(key, text, lists.filter((c) => c.family === 'country')) : null;
    if (link) out.push(link);
  }
  // A year without a stored line takes the line of the nearest year that has one: only the number differs.
  const years = [...byKey.keys()].filter((k) => /^born:\d{4}$/.test(k)).map((k) => Number(k.slice(5))).filter((y) => LANGS.every((l) => byKey.get(`born:${y}`)![l].includes(String(y))));
  for (let year = 1970; years.length > 0 && year <= 2010; year += 1) {
    const from = years.reduce((a, b) => (Math.abs(b - year) < Math.abs(a - year) ? b : a));
    out.push(bornLink(year, inAll((l) => byKey.get(`born:${from}`)![l].replaceAll(String(from), String(year)))));
  }
  for (const clue of lists.filter((c) => c.family === 'manager')) {
    const link = managerLink(clue, managers.get(clue.ref) ?? []);
    if (link) out.push(link);
  }
  return out.filter((l) => LANGS.every((lang) => l.text[lang].length <= CX_LIMITS.link)).sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** Every link the boards have a text for, its most used wording first. */
export const storedTexts = (tx: Db): Promise<Array<{ key: string; text: unknown }>> => tx<Array<{ key: string; text: unknown }>>`
    SELECT g->>'key' AS key, g->'link' AS text FROM (
      SELECT jsonb_array_elements(board->'board'->'groups') AS g FROM conexiones_days
      UNION ALL SELECT jsonb_array_elements(content->'board'->'groups') FROM harness.replaced_days WHERE game = 'conexiones'
      UNION ALL SELECT jsonb_array_elements(payload->'groups') FROM room_pool WHERE game = 'conexiones') AS stored
     GROUP BY 1, 2 ORDER BY 1, count(*) DESC, g->'link'->>'en', (g->'link')::text`;

/** Footballers read for one day, and for each further one. Of 900 drawn by lot a day found a board in one try of ten; of 2,000, with more combinations, in three of four (2 January 2027). */
const READ_FIRST = 2000;
const READ_MORE = 60;

/** Every link as the facts are today. `also`: footballers to know about whatever their fame. */
async function linksNow(tx: Db, also: readonly Footballer[] = []) {
  const texts = await storedTexts(tx);
  const version = await answerSet(tx);
  const known = await footballers(tx, version, await newestRelease(tx), MIN_FAME);
  const have = new Set(known.map((p) => p.id));
  const everyone = [...known, ...also.filter((p) => !have.has(p.id))];
  const lists = await clues(tx, version, ['club', 'country', 'trophy_award', 'manager'], everyone);
  const managers = await managerSpells(tx, lists.filter((c) => c.family === 'manager').map((c) => c.ref));
  return { version, everyone, lists, links: linksOf(texts, lists, managers, new Map(everyone.map((p) => [p.id, p.fame]))) };
}

export async function conexionesRows(tx: Db, days: readonly string[], today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), room?: CxDifficulty): Promise<MadeDay[]> {
  const ledger = await tx<Array<{ side: string; day: string | null; board: string; group: string; link: string; pid: string; name: string }>>`
    SELECT side, day::text AS day, board_id AS board, group_id AS group, link_key AS link, player_id AS pid, player_name AS name FROM conexiones_ledger`;
  // What a day holds now does not stand in its own way when it is made again.
  const shown: Shown[] = room ? [] : ledger.filter((r) => r.side === 'daily' && !days.includes(r.day!));
  const rooms: Shown[] = room ? ledger : ledger.filter((r) => r.side === 'room');
  const { version, everyone, lists, links } = await linksNow(tx);
  // A day between full ones finds many of the famous resting, so it needs more to choose from.
  const beside = new Set(shown.flatMap((r) => (r.day && days.some((d) => Math.abs(daysApart(r.day!, d)) < RESTS[0]!.player) ? [r.day] : []))).size;
  const random = seeded(seedOf());
  // For rooms, exclude every previous seating under the same link on either side.
  // Bias the sample towards more or less familiar names. Both readers still check the level.
  const bias = room === 'easy' ? -1 : room === 'hard' ? 1 : 0;
  const some = everyone.map((p) => ({ p, at: random() * Math.max(1, p.fame) ** bias })).sort((a, b) => a.at - b.at).slice(0, READ_FIRST + READ_MORE * (days.length - 1 + beside)).map((x) => x.p);
  const careerOf = withoutNamesakes(await careers(tx, version, some.map((p) => p.id)), everyone, lists);
  const people = some.flatMap((p): Person[] => {
    const career = careerOf.get(p.id);
    const name = career?.name;
    return career && name && career.portrait && [name.en, name.ka, name.ru, name.ar, name.el].every((n) => n.length <= CX_LIMITS.name) ? [{ p, career, name: foldName(name.en) }] : [];
  });
  const out: MadeDay[] = [];
  const never = new Set([...avoid].flatMap((key) => key.split('\n')));
  for (const day of days) {
    let weak: string | undefined;
    const made = await connectionsBoard(today, day, links, people, shown, rooms, seedOf(), never, () => { weak = 'footballers or links came back sooner than they should'; });
    if (!made) continue;
    const { board } = made;
    const tiles = new Map(board.tiles.map((t) => [t.id, t]));
    for (const g of board.groups) for (const m of g.members) shown.push({ day, board: board.id, group: g.id, link: g.key, pid: tiles.get(m)!.player, name: foldName(tiles.get(m)!.name.en) });
    const contentVersion = (parseInt(createHash('sha256').update(JSON.stringify(made)).digest('hex').slice(0, 8), 16) % 0xfffffffe) + 1;
    out.push({ day, number: conexionesCalendar.dayNumber(day), contentVersion, content: made, ...(weak && { weak }) });
  }
  return out;
}

/** A board is one puzzle: its groups are only good or bad together. Turned down, none of its sixteen comes back under the same link. */
const boardItems = async (_tx: Db, rows: ReadonlyArray<{ content: object }>): Promise<JudgedItem[][]> => rows.map((r) => {
  const { board } = dayBoardSchema.parse(r.content);
  const names = new Map(board.tiles.map((t) => [t.id, t.name.en]));
  const player = new Map(board.tiles.map((t) => [t.id, t.player]));
  return [{ key: board.groups.flatMap((g) => g.members.map((m) => seatKey(g.key, player.get(m)!))).join('\n'), text: board.groups.map((g) => `${g.link.en}: ${g.members.map((m) => names.get(m)).join(', ')}`).join(' || ') }];
});

/** Whoever is under a link his career rules out today, and boards that can now be split in a second way. */
async function wrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>, today: string): Promise<Held> {
  const boards = rows.map((r) => ({ day: r.day, board: dayBoardSchema.parse(r.content).board }));
  const seated = new Map(boards.flatMap((b) => b.board.tiles.map((t) => [t.player, t.name.en] as const)).filter(([id]) => isPlayerId(id)));
  const { version, everyone, lists, links } = await linksNow(tx, [...seated].map(([id, name]) => ({ id, pid: id, name, fame: 0 })));
  const careerOf = withoutNamesakes(await careers(tx, version, [...seated.keys()]), everyone, lists);
  const linkOf = new Map(links.map((l) => [l.key, l]));
  const factKeys = new Map<string, string>();
  const out = new Map<string, string[]>();
  let unseen = 0;
  const turn = pacer();
  for (const { day, board } of boards) {
    await turn();
    const tiles = new Map(board.tiles.map((t) => [t.id, t]));
    const cell = (key: string, tile: string): Cell => {
      const player = tiles.get(tile)!.player;
      const career = careerOf.get(player);
      return career ? linkOf.get(key)?.cell(player, career, today, day) ?? 'maybe' : 'maybe';
    };
    // "open" is a no as well, one that a transfer could still turn: under his own link it is wrong today.
    const wrong = board.groups.flatMap((g) => g.members.filter((m) => ['no', 'open'].includes(cell(g.key, m))).map((m) => {
      factKeys.set(day, JSON.stringify([tiles.get(m)!.player, g.key]));
      return `${tiles.get(m)!.name.en} is under “${g.link.en}”, which the career page rules out`;
    }));
    if (board.groups.some((g) => board.tiles.some((t) => cell(g.key, t.id) === 'maybe'))) unseen += 1;
    const fits = Object.fromEntries(board.groups.flatMap((g) => g.members.map((m) => [m, [g.id, ...board.groups.filter((o) => o !== g && cell(o.key, m) === 'yes').map((o) => o.id)]] as const)));
    if (countPartitions(Object.keys(fits), board.groups.map((g) => g.id), fits) !== 1) wrong.push('The sixteen can be split into the four groups in a second way too');
    if (wrong.length) out.set(day, wrong);
  }
  return { wrong: out, factKeys, unseen };
}

/** The footballers of the stored boards, by id and by name, and each under his link, as the maker looks at them. */
async function unfit(tx: Db): Promise<Unfit> {
  const rows = await tx<Array<{ day: string; pid: string; name: string; link: string }>>`SELECT DISTINCT day::text AS day, player_id AS pid, player_name AS name, link_key AS link FROM conexiones_ledger WHERE side = 'daily' AND day IS NOT NULL`;
  const [least, best] = [RESTS.at(-1)!, RESTS[0]!];
  // Under the same link only the least rest is asked for: the best of it, 240 days, would outweigh everything else.
  return restClash(rows.flatMap((r) => [`id:${r.pid}`, `name:${r.name}`].flatMap((who) => [{ day: r.day, key: who, never: least.player, rest: best.player }, { day: r.day, key: `${who}|${r.link}`, never: least.sameLink, rest: least.sameLink }])));
}

export const CONEXIONES: DayMaker = {
  label: 'Connections', table: 'conexiones_days', column: 'board', ahead: 30, calendar: conexionesCalendar, lock: CONEXIONES_CONTENT_LOCK, rooms: { table: 'room_pool', game: 'conexiones' }, rows: (tx, days, today, seed, avoid) => conexionesRows(tx, days, today, seed, avoid), items: boardItems, wrongNow, unfit,
  stored: (tx, row) => writeConexionesLedger(tx as never, 'daily', [{ board: (row.content as DayBoard).board, day: row.day }]),
  moved: async (tx, from, to) => {
    await tx`UPDATE conexiones_ledger SET day = CASE WHEN day = ${from}::date THEN ${to}::date ELSE ${from}::date END WHERE side = 'daily' AND day IN (${from}::date, ${to}::date)`;
  },
};

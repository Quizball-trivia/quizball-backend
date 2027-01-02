import { randomInt } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { CARDS_PER_ROUND, DAILY_ROUNDS, ROUNDS_PER_DAY, TARGETS_PER_ROUND } from '../buscaminas/buscaminas.constants.js';
import { addDays, dayNumber, LAST_DAY } from '../buscaminas/buscaminas.days.js';
import { answerHash, BUSCAMINAS_CONTENT_LOCK, parseDayFile, roundKey, toDayRow, type SeedDay } from '../buscaminas/buscaminas.seed.js';
import type { BuscaminasDifficulty } from '../buscaminas/buscaminas.types.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import { careerOver, careers, FINALS, LATE_TRANSFERS, managerSpells, mayChange, mayMove, mentions, rulesOut, seasonsAt, TRANSFERS, withoutNamesakes, type Career } from './harness.days.careers.js';
import { clubNames, countryOf, countryOfName, LEAGUES, refName } from './harness.days.places.js';
import { clubLink, linksOf, storedTexts, type Link } from './harness.days.connections.js';
import { answerSet, clues, daysApart, foldText, mergeClubs, newestRelease, pacer, restClash, seeded, text12, type Clue, type DayMaker, type Footballer, type Held, type JudgedItem, type Kept, type MadeDay, type Text12 } from './harness.days.facts.js';
import type { Unfit } from './harness.wishes.days.js';

// Minesweeper days, made by HQ. A round is a claim and sixteen cards: twelve footballers it is true of, four it is not.
//
// Two sources of facts:
//   - the rounds of the days a person loaded: every card in them was checked against its claim. What they say about
//     something that is over (a season, a final, a World Cup, a birthday, a height) stays true and is dealt again;
//   - the checked Tic Tac Toe answers and the career pages, exactly as Connections reads them, for what can still
//     change (a club, team-mates) and for new claims (trophies, national teams, managers). A mine is a footballer
//     both of them rule out, also on the day the round is played.
//
// A mine has to tempt: it is picked for what it has in common with the twelve (clubs, leagues, country, age), so that
// nobody finds it by looking for the odd one out.
//
// The footballers are those the web has a picture card of. The first five rounds are the ranked run.

type Db = typeof sql;
export type Kind = 'club' | 'season' | 'league' | 'cup' | 'final' | 'mates' | 'year' | 'born' | 'body' | 'nation' | 'trophy' | 'manager';
export interface Card {
  id: string; name: string; img: string; fame: number; pid: string | null; career: Career | null; countries: ReadonlySet<string>;
  /** His career is over. */
  over: boolean;
}
/** A claim as the loaded days asked it: whom it was true of and whom it was not. */
export interface Asked { text: Text12; yes: readonly string[]; no: readonly string[] }
export interface Claim {
  key: string;
  kind: Kind;
  text: Text12;
  /** What it is about: two rounds of a day never share one of these. */
  about: readonly string[];
  /** Card ids. `near`: mines that look right. */
  yes: ReadonlySet<string>;
  no: ReadonlySet<string>;
  near: ReadonlySet<string>;
  /** Loaded as true of them, though their career rules it out: never dealt. */
  against?: ReadonlySet<string>;
  /** The cards something besides the list it was loaded with speaks about; without it nothing does. */
  told?: ReadonlySet<string>;
}
export interface ShownRound { day: string; key: string; cards: readonly string[] }

/** What a claim is, from its English text. One we do not know is never dealt: it may have stopped being true. */
export function kindOf(en: string): Kind | null {
  if (/^Were .+ teammates at a club$/.test(en)) return 'mates';
  if (/^Were in .+ \d{4} .+ final$/.test(en)) return 'final';
  if (/^Played for .+ in \d{4}\/\d\d$/.test(en)) return 'season';
  if (/^Played in the \d{4}\/\d\d /.test(en)) return 'league';
  if (/^(Played (for|in)|Scored (at|in)) .*\b\d{4}\b.*\b(World Cup|Copa América|Apertura)\b/.test(en)) return 'cup';
  if (/^Played for \D+$/.test(en)) return 'club';
  if (/^Born (before \d{4}|in \d{4} or later|in the \d{4}s)$/.test(en)) return 'year';
  if (/^Born in \D+$/.test(en)) return 'born';
  if (/^Are (goalkeepers|\d\.\d\d m or (taller|shorter))$/.test(en)) return 'body';
  return null;
}

/**
 * Days before a claim comes back. A day takes about six seasons and there are some 130 of them: with a longer rest they run
 * out after three weeks, and the days after that are filled with the dull kinds.
 */
const REST_DAYS: Record<Kind, number> = { club: 8, season: 20, league: 14, cup: 14, final: 18, mates: 9, year: 8, born: 10, body: 12, nation: 10, trophy: 8, manager: 20 };
/** Rather than ask something dull, a claim comes back after this part of its rest. */
const EARLY = 0.6;
/** Below this mean fame of the twelve best known it is true of, hardly anybody could tell who fits. */
const MIN_KNOWN = 32;
/** "Born in" is worth asking where at least this many who play for the country were born elsewhere: else it asks who is from there. */
const BORN_ELSEWHERE = 2;
const LONGEST_REST = 60;
type Slot = readonly Kind[];
const RANKED: readonly Slot[] = [['club'], ['club'], ['trophy'], ['season'], ['season', 'cup']];
const EASY: readonly Slot[] = [['club'], ['club', 'trophy'], ['season'], ['cup', 'season'], ['season', 'league']];
const MEDIUM: readonly Slot[] = [['season'], ['season', 'final'], ['league'], ['league', 'season'], ['final'], ['cup'], ['mates'], ['manager'], ['mates', 'born', 'trophy'], ['club', 'manager']];
/** Only when nothing else is left: everybody knows who plays for which country, and nobody enjoys birth years and heights. */
const DULL: ReadonlySet<Kind> = new Set(['nation', 'year', 'body']);
const SLOTS: ReadonlyArray<{ difficulty: BuscaminasDifficulty; slots: readonly Slot[] }> = [{ difficulty: 'easy', slots: RANKED }, { difficulty: 'easy', slots: EASY }, { difficulty: 'medium', slots: MEDIUM }];
/** How often one footballer may be dealt in a day; in the ranked run once. */
const DEALS_A_DAY = 3;
/** The fame of a footballer the release does not know. */
const UNKNOWN_FAME = 15;
/** Mines are drawn from this many of the most tempting ones. */
const TEMPTING = 24;

/** Countries whose footballers a fan takes for one another. */
const NEIGHBOURS = [
  'Croatia, Serbia, Bosnia and Herzegovina, Slovenia, Montenegro, North Macedonia, Kosovo, Albania, Yugoslavia, Serbia and Montenegro', 'Spain, Catalonia, Basque Country, Galicia, Andorra', 'Portugal, Brazil, Angola, Cape Verde',
  'Argentina, Uruguay, Paraguay, Chile', 'Colombia, Ecuador, Venezuela, Peru, Bolivia', 'Mexico, United States, Costa Rica, Honduras, Panama, Canada', 'France, Senegal, Ivory Coast, Mali, Cameroon, Guinea, DR Congo, Burkina Faso, Gabon, Togo, Benin',
  'Morocco, Algeria, Tunisia, Egypt', 'Nigeria, Ghana, Cameroon, Ivory Coast, Senegal, Togo', 'England, Scotland, Wales, Republic of Ireland, Northern Ireland, Jamaica', 'Germany, Austria, Switzerland, Turkey, West Germany', 'Netherlands, Belgium, Suriname, Curacao, Luxembourg',
  'Denmark, Sweden, Norway, Iceland, Finland', 'Russia, Ukraine, Belarus, Georgia, Armenia, Soviet Union, Kazakhstan', 'Poland, Czech Republic, Slovakia, Hungary, Romania, Bulgaria', 'Japan, South Korea, China, Australia', 'Italy, Argentina, Albania', 'Greece, Cyprus, Turkey, Albania',
].map((names) => new Set(names.split(', ')));

/** Pure: what a fan sees a footballer has in common with others. */
export function traitsOf(career: Pick<Career, 'spells' | 'nations' | 'born'>): string[] {
  const out = new Set<string>();
  for (const s of career.spells) {
    if (s.games === 0) continue;
    const club = s.name.split(' | ')[0]!;
    const country = countryOfName(s.name);
    out.add(`club ${club}`);
    if (country) out.add(`league ${country}`);
    for (let at = Math.floor(s.from / 4); at <= Math.floor(Math.min(s.to, s.from + 20) / 4); at += 1) { out.add(`club ${club} ${at}`); if (country) out.add(`league ${country} ${at}`); }
  }
  for (const n of career.nations) {
    if (n.caps === 0) continue;
    out.add(`nation ${n.name}`);
    NEIGHBOURS.forEach((g, i) => { if (g.has(n.name)) out.add(`region ${i}`); });
  }
  // Two rows of four-year steps: men born a year apart always share one.
  if (career.born) { const year = Number(career.born.slice(0, 4)); out.add(`born ${Math.floor(year / 4)}`); out.add(`born+ ${Math.floor((year + 2) / 4)}`); }
  return [...out];
}

/** Pure: how much a footballer looks like the others of a round. `common`: how many have a trait at all; a rare one that many here share says most. */
export function likeness(right: ReadonlyArray<readonly string[]>, common: ReadonlyMap<string, number>, everyone: number): (traits: readonly string[]) => number {
  const share = new Map<string, number>();
  for (const traits of right) for (const t of traits) share.set(t, (share.get(t) ?? 0) + 1 / right.length);
  const weight = new Map([...share].filter(([, s]) => s >= 0.25).map(([t, s]) => [t, s * Math.log(everyone / Math.max(1, common.get(t) ?? 1))]));
  return (traits) => traits.reduce((sum, t) => sum + (weight.get(t) ?? 0), 0);
}

/** The last word of a name: what a player types and remembers a footballer by. */
const surname = (name: string): string => foldText(name).split(' ').at(-1)!;
const listed = (cards: readonly Card[], test: (c: Card) => boolean): string[] => cards.filter(test).map((c) => c.id);

/** Nobody takes a boy of twelve for one of that squad. */
const GROWN = 17;
const grown = (c: Card, year: number): boolean => !c.career?.born || year - Number(c.career.born.slice(0, 4)) >= GROWN;

/** Pure: whether a club stay on a career page touches the season that began in `year`. The page has whole years, so the years next to it count as well. */
const inSeason = (s: { from: number; to: number }, year: number): boolean => s.from <= year + 1 && s.to >= year;

/** Pure: whether what a claim is about is over. While a season or a tournament runs, someone can still come to fit it. */
export function isOver(text: string, made: string): boolean {
  if (!['season', 'league', 'final', 'cup'].includes(kindOf(text) ?? '')) return true;
  const [, year, season] = /(\d{4})(\/\d\d)?/.exec(text)!;
  return made >= `${Number(year) + 1}-${season ? '07' : '01'}-01`;
}

/** Pure: the years a claim about a year of birth is true of. */
function yearsOf(en: string): [number, number] | null {
  const [, before, later, decade] = /^Born (?:before (\d{4})|in (\d{4}) or later|in the (\d{4})s)$/.exec(en) ?? [];
  return before ? [0, Number(before) - 1] : later ? [Number(later), 9999] : decade ? [Number(decade), Number(decade) + 9] : null;
}

/** Pure: the claims that can be dealt on a day, each with the cards that fit it and those it is false of. `every`: also those with too few cards for a round. `filterDenied`: skip career-denied cards (only when hurt.auto is ON or hurt-checking). */
export async function claimsOf(made: string, day: string, cards: readonly Card[], asked: readonly Asked[], lists: readonly Clue[], links: readonly Link[], every = false, filterDenied = every): Promise<Claim[]> {
  const turn = pacer();
  const byPid = new Map(cards.flatMap((c) => (c.pid ? [[c.pid, c] as const] : [])));
  const byId = new Map(cards.map((c) => [c.id, c]));
  const fame = new Map([...byPid].map(([pid, c]) => [pid, c.fame]));
  const out: Claim[] = [];
  const add = (kind: Kind, text: Text12, about: readonly string[], yes: Iterable<string>, no: Iterable<string>, near: Iterable<string> = [], denied: Iterable<string> = [], told?: Iterable<string>) => {
    const all = new Set(yes);
    // Preserve exact origin/main generator eligibility when hurt.auto is OFF (filterDenied=false).
    const against = filterDenied ? new Set([...denied].filter((id) => all.has(id))) : new Set<string>();
    const right = against.size ? new Set([...all].filter((id) => !against.has(id))) : all;
    const wrong = new Set([...no].filter((id) => !all.has(id)));
    if (every || (right.size >= TARGETS_PER_ROUND && wrong.size >= CARDS_PER_ROUND - TARGETS_PER_ROUND)) out.push({ key: text.en, kind, text, about, yes: right, no: wrong, near: new Set([...near].filter((id) => wrong.has(id))), ...(filterDenied && { against }), ...(told && { told: new Set(told) }) });
  };
  const cellsOf = (link: Link) => {
    const at: Record<string, string[]> = { yes: [], no: [], open: [], maybe: [] };
    for (const c of cards) if (c.pid && c.career) at[link.cell(c.pid, c.career, made, day)]!.push(c.id);
    return at as Record<'yes' | 'no' | 'open' | 'maybe', string[]>;
  };
  const of = (kind: Kind) => asked.filter((a) => kindOf(a.text.en) === kind && isOver(a.text.en, made));
  /** The list that holds most of a claim's cards is the list of that claim. */
  const listOf = <T extends { players: ReadonlySet<string> }>(a: Asked, from: readonly T[]): T | null => {
    const pids = cards.flatMap((c) => (c.pid && a.yes.includes(c.id) ? [c.pid] : []));
    const best = from.map((x) => ({ x, share: pids.filter((p) => x.players.has(p)).length / Math.max(1, pids.length) })).sort((x, y) => y.share - x.share)[0];
    return best && pids.length >= 6 && best.share >= 0.75 ? best.x : null;
  };

  const clubs = mergeClubs(lists.filter((c) => c.family === 'club')).map((same) => ({ same, players: new Set(same.flatMap((c) => [...c.players])) }));
  const left = new Set(clubs);
  const clubAt = new Map<string, { names: string[]; yes: string[]; never: string[]; land: string[] }>();
  const dealClub = (text: Text12, club: (typeof clubs)[number], known: readonly string[]) => {
    const link = clubLink(`club:${refName(club.same[0]!.ref)}`, text, club.same, fame);
    const { yes, no, open } = cellsOf(link);
    const names = clubNames(club.same.flatMap((c) => [refName(c.ref).replaceAll('-', ' '), ...(c.label ? [c.label.en] : [])]));
    const country = countryOf(club.same[0]!.ref);
    const land = country ? listed(cards, (c) => c.countries.has(country)) : [];
    const name = foldText(text.en.replace(/^Played for /, ''));
    clubAt.set(name, { names, yes: [...new Set([...yes, ...known])], never: [...no, ...open], land });
    add('club', text, [name], [...known, ...yes], no, land, no, [...yes, ...no]);
  };
  for (const a of of('club')) {
    await turn();
    const club = listOf(a, [...left]);
    if (!club) continue;
    left.delete(club);
    dealClub(a.text, club, a.yes);
  }
  for (const link of links.filter((l) => l.kind === 'club')) {
    await turn();
    const club = [...left].find((c) => c.same.some((x) => link.key === `club:${refName(x.ref)}`));
    if (club) dealClub(link.text, club, []);
  }

  // A season of a club that is over: whoever never was there, or was there only in other years, is a mine.
  const seasonal = (kind: 'season' | 'final', a: Asked, clubName: string, year: number, about: readonly string[]) => {
    const club = clubAt.get(foldText(clubName));
    if (!club) { add(kind, a.text, about, a.yes, a.no); return; }
    const others = listed(cards, (c) => club.yes.includes(c.id) && !!c.career?.whole && mentions(c.career, club.names)
      && !c.career.spells.some((s) => inSeason(s, year) && mentions({ spells: [s] }, club.names)));
    const near = kind === 'final' ? others : [...others, ...club.land.filter((id) => club.never.includes(id))];
    add(kind, a.text, about, a.yes, [...a.no, ...club.never, ...others], near.filter((id) => grown(byId.get(id)!, year)), club.never);
  };
  for (const a of of('season')) {
    await turn();
    const [, club, year] = /^Played for (.+) in (\d{4})/.exec(a.text.en)!;
    seasonal('season', a, club!, Number(year), [foldText(club!)]);
  }
  /** Footballers of a country whose years with its national team end before that summer or begin after it, `apart` years at least; `near`: by one tournament at most. */
  const otherYears = (team: string, year: number, apart: number) => {
    const of = cards.flatMap((c) => { const his = c.career?.whole ? c.career.nations.filter((n) => n.name === team) : []; return his.some((n) => n.caps > 0) && his.every((n) => year - n.to >= apart || n.from - year >= apart) ? [{ id: c.id, his }] : []; });
    return { all: of.map((c) => c.id), near: of.filter((c) => c.his.some((n) => n.to >= year - 4 && n.from <= year + 4) && grown(byId.get(c.id)!, year)).map((c) => c.id) };
  };
  for (const a of of('final')) {
    const [, team, year] = /^Were in (.+?)'s? matchday squad .*?(\d{4})/.exec(a.text.en) ?? [];
    if (!team || !year) continue;
    // Two national teams: only the opponents were loaded as mines. A year more on each side: a man on the bench may have no cap from that year.
    const others = otherYears(team, Number(year), 2);
    if (others.all.length > 0) add('final', a.text, [foldText(team), 'final'], a.yes, [...a.no, ...others.all], others.near);
    else seasonal('final', a, team, Number(year) - 1, [foldText(team), 'final']);
  }
  for (const a of of('league')) {
    await turn();
    const [, year, league] = /^Played in the (\d{4})\/\d\d (.+)$/.exec(a.text.en)!;
    const name = foldText(league!).replaceAll(' ', '');
    const country = [...LEAGUES].find(([ref]) => ref.replace(/^league:|-/g, '') === name)?.[1];
    const elsewhere = country ? cards.filter((c) => c.career?.spells.length && c.career.whole && c.career.spells.every((s) => { const at = countryOfName(s.name); return at !== null && (at !== country || !inSeason(s, Number(year))); })) : [];
    add('league', a.text, [name], a.yes, [...a.no, ...elsewhere.map((c) => c.id)], elsewhere.filter((c) => c.countries.has(country!)).map((c) => c.id));
  }
  for (const a of of('cup')) {
    const [, team, year] = /^Played for (.+?) (?:at|in) the (\d{4})/.exec(a.text.en) ?? [];
    const others = team && year ? otherYears(team, Number(year), 1) : { all: [], near: [] };
    add('cup', a.text, [foldText(team ?? a.text.en)], a.yes, [...a.no, ...others.all], others.near);
  }
  for (const a of of('body')) add('body', a.text, ['body'], a.yes, a.no);
  for (const a of of('born')) {
    const country = a.text.en.replace(/^Born in /, '');
    const elsewhere = listed(cards, (c) => a.no.includes(c.id) && !!c.career?.nations.some((n) => n.caps > 0 && n.name === country));
    if (elsewhere.length >= BORN_ELSEWHERE) add('born', a.text, [foldText(country)], a.yes, a.no, elsewhere);
  }
  for (const a of of('year')) {
    const [from, to] = yearsOf(a.text.en)!;
    const dated = cards.flatMap((c) => (c.career?.born ? [{ id: c.id, year: Number(c.career.born.slice(0, 4)) }] : []));
    const off = (y: number) => Math.max(from - y, y - to, 0);
    const yes = dated.filter((c) => off(c.year) === 0).map((c) => c.id);
    const no = dated.filter((c) => off(c.year) > 0);
    // The year as it is known now, also against the one a card was loaded with.
    add('year', a.text, ['year'], [...yes, ...a.yes], [...a.no, ...no.map((c) => c.id)], no.filter((c) => off(c.year) <= 3).map((c) => c.id), no.map((c) => c.id));
  }

  const stars = lists.filter((c) => c.family === 'teammate');
  for (const a of of('mates')) {
    const list = listOf(a, stars);
    const star = list && byPid.get(list.ref.slice('teammate:'.length));
    if (!list || !star?.career) continue;
    await turn();
    const his = star.career.spells.map((s) => ({ ...s, names: s.name.split(' | '), seasons: seasonsAt(s, star.career!.spells) }));
    const met = (c: Career) => c.spells.some((s) => his.some((h) => Math.min(h.to, s.to) >= Math.max(h.from, s.from) && mentions({ spells: [s] }, h.names)));
    // A season both were there, neither of them out on loan.
    const played = (c: Career) => c.spells.some((s) => s.games > 0 && his.some((h) => h.games > 0 && mentions({ spells: [s] }, h.names) && seasonsAt(s, c.spells).some((y) => h.seasons.includes(y))));
    // The window of any country counts: he may join him anywhere.
    const fixed = !mayMove(star.career, made, day, null);
    const others = cards.filter((c) => c.id !== star.id && c.career);
    const no = others.filter((c) => !list.players.has(c.pid!) && rulesOut(c.career!, [list.ref]) && !met(c.career!) && (careerOver(c.career!, made) || (fixed && !mayMove(c.career!, made, day, null))));
    const sure = others.filter((c) => list.players.has(c.pid!) && played(c.career!)).map((c) => c.id);
    add('mates', a.text, [star.id], [...a.yes, ...sure].filter((id) => id !== star.id), no.map((c) => c.id),
      no.filter((c) => his.some((h) => mentions(c.career!, h.names))).map((c) => c.id), no.map((c) => c.id), [...sure, ...no.map((c) => c.id)]);
  }

  const leagueOf = new Map([...LEAGUES].map(([ref, code]) => [ref.replace('league:', ''), code]));
  for (const link of links) {
    await turn();
    const name = link.key.slice(link.key.indexOf(':') + 1);
    if (link.kind === 'trophy') {
      const { yes, no } = cellsOf(link);
      const country = leagueOf.get(name);
      add('trophy', link.text, [name.replaceAll('-', ''), ...(name === 'champions-league' ? ['final'] : [])], yes, no, country ? listed(cards, (c) => c.countries.has(country)) : [], [], [...yes, ...no]);
    } else if (link.kind === 'nation' || link.kind === 'manager') {
      const { yes, no } = cellsOf(link);
      add(link.kind, link.text, [link.kind === 'nation' ? foldText(name) : link.key], yes, no, [], [], [...yes, ...no]);
    }
  }
  return out;
}

type Traits = ReadonlyMap<string, readonly string[]>;
const traitTable = (cards: readonly Card[]): { traits: Traits; common: ReadonlyMap<string, number> } => {
  const traits = new Map(cards.map((c) => [c.id, c.career ? traitsOf(c.career) : []]));
  const common = new Map<string, number>();
  for (const list of traits.values()) for (const t of list) common.set(t, (common.get(t) ?? 0) + 1);
  return { traits, common };
};

/** Pure: how tempting each footballer a claim is false of would be as a mine: the more like the twelve and the better known, the more. */
function temptation(claim: Claim, right: readonly Card[], wrong: readonly Card[], traits: Traits, common: ReadonlyMap<string, number>): Map<Card, number> {
  const like = likeness(right.map((c) => traits.get(c.id)!), common, traits.size);
  const fame = right.map((c) => c.fame).sort((a, b) => a - b)[TARGETS_PER_ROUND / 2]!;
  const all = wrong.map((c) => ({ c, like: like(traits.get(c.id)!) }));
  const most = Math.max(...all.map((w) => w.like), 1);
  return new Map(all.map((w) => [w.c, (w.like / most + (claim.near.has(w.c.id) ? 0.5 : 0)) * Math.min(1, w.c.fame / fame) ** 0.5]));
}

/** Pure: four who all stopped playing among twelve who still play would be easy to tell, and the other way round. */
const allAlike = (mines: readonly Card[], right: readonly Card[], over?: boolean): boolean =>
  (over === undefined ? [true, false] : [over]).some((o) => mines.every((c) => c.over === o) && right.filter((c) => c.over === o).length < 3);

/** Rounds a day has already, by their place in it. */
export type KeptRounds = ReadonlyMap<number, SeedDay['rounds'][number]>;
/** Pure: the twenty rounds of a day, or null when the claims do not reach. */
export async function minesweeperDay(day: string, claims: readonly Claim[], cards: readonly Card[], shown: readonly ShownRound[], seed: number, kept: KeptRounds = new Map(), lowered: () => void = () => {}): Promise<SeedDay | null> {
  const random = seeded(seed);
  const turn = pacer();
  const card = new Map(cards.map((c) => [c.id, c]));
  const { traits, common } = traitTable(cards);
  const shuffled = <T>(list: readonly T[]) => list.map((x) => ({ x, at: random() })).sort((a, b) => a.at - b.at).map((o) => o.x);
  const last = new Map<string, { gap: number; cards: ReadonlySet<string> }>();
  for (const s of shown) {
    const gap = Math.abs(daysApart(s.day, day));
    if (gap < (last.get(s.key)?.gap ?? Infinity)) last.set(s.key, { gap, cards: new Set(s.cards) });
  }
  // Whoever was dealt in the days around this one gives way to the others.
  const lately = new Map<string, number>();
  for (const s of shown) if (Math.abs(daysApart(s.day, day)) <= 3) for (const id of s.cards) lately.set(id, (lately.get(id) ?? 0) + 1);
  const best = (c: Claim, n: number) => [...c.yes].map((id) => card.get(id)!.fame).sort((a, b) => b - a).slice(0, n).reduce((s, f) => s + f, 0) / n;
  const known = new Map(claims.filter((c) => best(c, TARGETS_PER_ROUND) >= MIN_KNOWN).map((c) => [c, best(c, 16)]));
  const gapOf = (c: Claim) => last.get(c.key)?.gap ?? LONGEST_REST;
  const about = new Set<string>();
  const dealt = new Map<string, number>();
  const rounds: SeedDay['rounds'] = [];

  const deal = (claim: Claim, difficulty: BuscaminasDifficulty): SeedDay['rounds'][number] | null => {
    const ranked = rounds.length < DAILY_ROUNDS;
    const before = last.get(claim.key)?.cards;
    const names = new Set<string>();
    const pull = difficulty === 'easy' ? 1.4 : 0.6;
    const free = (from: Iterable<string>) => [...from].map((id) => card.get(id)!).filter((c) => (dealt.get(c.id) ?? 0) < (ranked ? 1 : DEALS_A_DAY));
    const draw = (from: readonly Card[], n: number, weight: (c: Card) => number = (c) => c.fame ** pull): Card[] => {
      const picked: Card[] = [];
      const drawn = from.map((c) => ({ c, at: weight(c) * random() ** 1.5 * (before?.has(c.id) ? 0.4 : 1) * 0.4 ** (dealt.get(c.id) ?? 0) * 0.85 ** (lately.get(c.id) ?? 0) })).sort((a, b) => b.at - a.at);
      for (const { c } of drawn) {
        if (picked.length === n) break;
        const name = foldText(c.name);
        if (names.has(name)) continue;
        names.add(name);
        picked.push(c);
      }
      return picked;
    };
    const right = draw(free(claim.yes), TARGETS_PER_ROUND);
    if (right.length < TARGETS_PER_ROUND) return null;
    const tempting = temptation(claim, right, free(claim.no), traits, common);
    const pool = [...tempting].sort((a, b) => b[1] - a[1]).slice(0, TEMPTING).map(([c]) => c);
    const count = CARDS_PER_ROUND - TARGETS_PER_ROUND;
    const mines = draw(pool, count, (c) => tempting.get(c)! ** 2);
    for (const over of [true, false]) if (allAlike(mines, right, over)) { const other = draw(pool.filter((c) => c.over !== over), 1, (c) => tempting.get(c)! ** 2); if (other.length === 0) return null; mines.splice(-1, 1, ...other); }
    if (mines.length < count) return null;
    return {
      id: `${day}-${String(rounds.length + 1).padStart(2, '0')}`, difficulty, prompt: claim.text,
      cards: shuffled([...right.map((c) => ({ c, ok: true })), ...mines.map((c) => ({ c, ok: false }))]).map(({ c, ok }) => ({ id: c.id, name: c.name, img: c.img, ok })),
    };
  };

  const spent = (r: SeedDay['rounds'][number]) => { for (const c of r.cards) dealt.set(c.id, (dealt.get(c.id) ?? 0) + 1); };
  for (const r of kept.values()) { spent(r); for (const x of claims.find((c) => c.text.en === r.prompt.en)?.about ?? []) about.add(x); }
  for (const { difficulty, slots } of SLOTS) {
    // Each kept round takes the place of one of its kind.
    const open = shuffled(slots);
    for (let at = rounds.length; at < rounds.length + slots.length; at += 1) {
      const kind = kept.has(at) ? kindOf(kept.get(at)!.prompt.en) : null;
      if (kept.has(at)) open.splice(Math.max(0, open.findIndex((s) => kind !== null && s.includes(kind))), 1);
    }
    for (const end = rounds.length + slots.length; rounds.length < end;) {
      if (kept.has(rounds.length)) { rounds.push(kept.get(rounds.length)!); continue; }
      const kind = shuffled(open.shift()!);
      let made: SeedDay['rounds'][number] | null = null;
      // The kind drawn first, then the slot's others, then any that is not dull, also a little early, then any at all.
      for (const among of [kind.slice(0, 1), kind, 'any', 'early', 'dull'] as const) {
        const wanted = (c: Claim) => (typeof among !== 'string' ? among.includes(c.kind) : among === 'dull' || !DULL.has(c.kind));
        const free = [...known.keys()].filter((c) => wanted(c) && gapOf(c) >= REST_DAYS[c.kind] * (among === 'early' ? EARLY : 1) && !c.about.some((x) => about.has(x)));
        const order = free.map((c) => ({ c, at: (known.get(c)! / 100) ** (difficulty === 'easy' ? 2 : 0.5) * Math.min(gapOf(c), LONGEST_REST) * random() })).sort((a, b) => b.at - a.at).map((o) => o.c);
        for (const claim of order) {
          await turn();
          made = deal(claim, difficulty);
          if (made) { for (const x of claim.about) about.add(x); if (among === 'early' || among === 'dull') lowered(); break; }
        }
        if (made) break;
      }
      if (!made) return null;
      spent(made);
      rounds.push(made);
    }
  }
  const row: SeedDay = { day, number: dayNumber(day), contentVersion: answerHash(rounds), rounds };
  if (rounds.length < ROUNDS_PER_DAY) return null;
  return temptingMines(parseDayFile(day, row), claims, cards, seed, { leave: new Set(kept.keys()), often: lately, last: new Map([...last].map(([key, l]) => [key, l.cards])) }).row;
}

/**
 * How many of the four mines have to look right (`near`), by kind of claim. Below it the board plays itself: a World Cup squad among
 * men of other countries, a final among the men of the other club. The other kinds hold up without.
 */
const LOOK_RIGHT: Partial<Record<Kind, number>> = { cup: 2, born: 2, final: 2, season: 2, year: 1 };
/** A board that is mended gets this many; the fourth mine stays another kind of trap. */
const MENDED = 3;
export interface MineSwap { at: number; key: string; out: readonly string[]; in: readonly string[] }

/**
 * Pure: a day whose mines tempt. Where too few mines look right, the weakest are swapped for footballers who do; the claim, its twelve,
 * the other mines and every place on the board stay. A round whose claim is not among the certain ones, or that has nobody better,
 * stays as it is. `leave`: rounds that are not touched, by their place. `often`: how many times the days around deal a footballer.
 * `last`: whom each claim showed the time before; they are never put in again, or a player who comes every day learns the mines.
 */
export function temptingMines(
  stored: SeedDay, claims: readonly Claim[], cards: readonly Card[], seed: number,
  { leave = new Set(), often = new Map(), last = new Map() }: { leave?: ReadonlySet<number>; often?: ReadonlyMap<string, number>; last?: ReadonlyMap<string, ReadonlySet<string>> } = {},
): { row: SeedDay; swaps: MineSwap[] } {
  const random = seeded(seed);
  const card = new Map(cards.map((c) => [c.id, c]));
  const claimOf = new Map(claims.map((c) => [c.text.en, c]));
  const { traits, common } = traitTable(cards);
  const dealt = new Map<string, number>();
  for (const r of stored.rounds) for (const c of r.cards) dealt.set(c.id, (dealt.get(c.id) ?? 0) + 1);
  const ranked = new Set(stored.rounds.slice(0, DAILY_ROUNDS).flatMap((r) => r.cards.map((c) => c.id)));
  const swaps: MineSwap[] = [];
  const mended = (round: SeedDay['rounds'][number], at: number): SeedDay['rounds'][number] => {
    const claim = leave.has(at) ? undefined : claimOf.get(round.prompt.en);
    const right = round.cards.flatMap((c) => (c.ok && card.has(c.id) ? [card.get(c.id)!] : []));
    const mines = round.cards.flatMap((c) => (!c.ok && card.has(c.id) ? [card.get(c.id)!] : []));
    if (!claim || right.length < TARGETS_PER_ROUND || mines.length < CARDS_PER_ROUND - TARGETS_PER_ROUND || right.some((c) => claim.no.has(c.id))) return round;
    const have = mines.filter((c) => claim.near.has(c.id)).length;
    if (have >= (LOOK_RIGHT[claim.kind] ?? 0)) return round;
    // Not Bramo where Bramo-Lind fits: whoever opens him feels cheated.
    const names = new Set([...claim.yes].flatMap((id) => foldText(card.get(id)?.name ?? '').split(' ')));
    for (const c of round.cards) names.add(surname(c.name));
    const look = [...claim.near].map((id) => card.get(id)!).filter((c) => !names.has(surname(c.name)));
    const free = look.filter((c) => !last.get(claim.key)?.has(c.id) && (dealt.get(c.id) ?? 0) < DEALS_A_DAY && !(at < DAILY_ROUNDS && ranked.has(c.id)));
    // Where few look right, some are left for the next time the claim is asked.
    const want = Math.min(MENDED - have, Math.ceil(look.length / 2));
    const tempts = temptation(claim, right, [...free, ...mines], traits, common);
    const pool = [...free].sort((a, b) => tempts.get(b)! - tempts.get(a)!).slice(0, TEMPTING);
    const far = mines.filter((c) => !claim.near.has(c.id)).sort((a, b) => tempts.get(a)! - tempts.get(b)!);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const picked: Card[] = [];
      for (const { c } of pool.map((x) => ({ c: x, at: tempts.get(x)! ** 2 * random() ** 1.5 * 0.4 ** (dealt.get(x.id) ?? 0) * 0.7 ** (often.get(x.id) ?? 0) })).sort((a, b) => b.at - a.at)) {
        if (picked.length < want && !picked.some((x) => surname(x.name) === surname(c.name))) picked.push(c);
      }
      if (picked.length === 0) return round;
      const out = far.slice(0, picked.length);
      if (allAlike([...mines.filter((c) => !out.includes(c)), ...picked], right)) continue;
      const next = new Map(out.map((c, i) => [c.id, picked[i]!]));
      for (const c of picked) { dealt.set(c.id, (dealt.get(c.id) ?? 0) + 1); if (at < DAILY_ROUNDS) ranked.add(c.id); }
      swaps.push({ at, key: round.prompt.en, out: out.map((c) => c.name), in: picked.map((c) => c.name) });
      return { ...round, cards: round.cards.map((c) => { const by = next.get(c.id); return by ? { id: by.id, name: by.name, img: by.img, ok: false } : c; }) };
    }
    return round;
  };
  const rounds = stored.rounds.map(mended);
  return { row: swaps.length > 0 ? parseDayFile(stored.day, { ...stored, contentVersion: answerHash(rounds), rounds }) : stored, swaps };
}

/** The last day a person loaded: claims and cards are taken from the days up to it, never from the days made here. */
const LAST_LOADED = '2027-02-22';

/** The days a person loaded, as they were loaded: of one that was made again since, the first one that was there. */
const loadedDays = (tx: Db) => tx`
  SELECT DISTINCT ON (day) day, board, answers FROM (
    SELECT day, content AS board, apart->'answers' AS answers, id FROM harness.replaced_days WHERE game = 'buscaminas'
    UNION ALL SELECT day, board, answers, NULL FROM buscaminas_days) l
   WHERE day <= ${LAST_LOADED}::date ORDER BY day, id NULLS LAST`;

/** What days are made of: the claims asked before, the rounds shown around these days, and every footballer with a picture card. */
async function facts(tx: Db, days: readonly string[], today: string, again: ReadonlySet<string> = new Set()) {
  const rounds = await tx<Array<{ prompt: unknown; yes: string[] | null; no: string[] | null }>>`
    WITH loaded AS MATERIALIZED (
      SELECT x.r->'prompt' AS prompt, x.r->'cards' AS cards, d.answers->(x.r->>'id') AS answers
        FROM (${loadedDays(tx)}) d, jsonb_array_elements(d.board->'rounds') AS x(r)),
    texts AS (
      SELECT DISTINCT ON (prompt->>'en') prompt->>'en' AS key, prompt FROM loaded
       ORDER BY prompt->>'en', (SELECT count(*) FROM jsonb_object_keys(prompt)) DESC),
    dealt AS (SELECT prompt->>'en' AS key, c->>'id' AS id, bool_or(answers ? (c->>'id')) AS fits FROM loaded, jsonb_array_elements(cards) AS c GROUP BY 1, 2),
    sides AS (SELECT key, array_agg(id) FILTER (WHERE fits) AS yes, array_agg(id) FILTER (WHERE NOT fits) AS no FROM dealt GROUP BY key)
    SELECT texts.prompt, sides.yes, sides.no FROM sides JOIN texts USING (key) ORDER BY key`;
  const asked = rounds.flatMap((r): Asked[] => { const text = text12(r.prompt); return text ? [{ text, yes: r.yes ?? [], no: r.no ?? [] }] : []; });
  const shown: ShownRound[] = (await tx<Array<{ day: string; key: string; cards: string[] }>>`
    SELECT d.day::text AS day, x.r->'prompt'->>'en' AS key, ARRAY(SELECT c->>'id' FROM jsonb_array_elements(x.r->'cards') c) AS cards
      FROM buscaminas_days d, jsonb_array_elements(d.board->'rounds') AS x(r)
     WHERE d.day BETWEEN ${addDays(days[0]!, -LONGEST_REST)}::date AND ${addDays(days.at(-1)!, LONGEST_REST)}::date`).filter((r) => !again.has(r.day));
  const duels = new Set((await tx<Array<{ es: string | null }>>`SELECT payload->'prompt'->>'es' AS es FROM duel_pool WHERE game = 'buscaminas' AND day_part IS NULL`).map((r) => normalizeAnswer(r.es ?? '')));

  const release = await newestRelease(tx);
  const known = await tx<Array<{ id: string; name: string; img: string; pid: string | null; fame: number | null }>>`
    WITH dealt AS (
      SELECT DISTINCT ON (c->>'id') c->>'id' AS id, c->>'name' AS name, c->>'img' AS img
        FROM (${loadedDays(tx)}) d, jsonb_array_elements(d.board->'rounds') r, jsonb_array_elements(r->'cards') c
       ORDER BY c->>'id', d.day DESC)
    SELECT dealt.id, dealt.name, dealt.img, p.id::text AS pid, w.fame FROM dealt
      LEFT JOIN football_players p ON p.transfermarkt_id::text = dealt.id
      LEFT JOIN wordgame_players w ON w.release_id = ${release} AND w.pid = p.id::text
     ORDER BY dealt.id`;
  const version = await answerSet(tx);
  const people = known.flatMap((c): Footballer[] => (c.pid ? [{ id: c.pid, pid: c.pid, name: c.name, fame: c.fame ?? UNKNOWN_FAME }] : []));
  const lists = await clues(tx, version, ['club', 'country', 'trophy_award', 'manager', 'teammate'], people);
  const managers = await managerSpells(tx, lists.filter((c) => c.family === 'manager').map((c) => c.ref));
  const links = linksOf(await storedTexts(tx), lists, managers, new Map(people.map((p) => [p.id, p.fame])));
  const careerOf = withoutNamesakes(await careers(tx, version, people.map((p) => p.id)), people, lists);
  const cards = known.map((c): Card => {
    const career = (c.pid && careerOf.get(c.pid)) || null;
    return { id: c.id, name: c.name, img: c.img, fame: c.fame ?? UNKNOWN_FAME, pid: c.pid, career, over: !!career && careerOver(career, today), countries: new Set((career?.spells ?? []).flatMap((s) => { const at = s.games > 0 ? countryOfName(s.name) : null; return at ? [at] : []; })) };
  });
  return { asked, shown, duels, cards, lists, links };
}

/** Which transfer windows and finals lie between two days: days that share them share their certain claims. */
const windowOf = (today: string, day: string): string => [TRANSFERS, LATE_TRANSFERS, FINALS].map((times) => mayChange(today, day, times)).join('|');

export async function buscaminasRows(tx: Db, days: readonly string[], today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), kept: Kept = new Map()): Promise<MadeDay[]> {
  const [hurtOn] = await tx<Array<{ on: boolean }>>`SELECT value = 'true'::jsonb AS on FROM harness.policies WHERE key = 'hurt.auto'`;
  const filterDenied = hurtOn?.on === true;
  const { asked, shown, duels, cards, lists, links } = await facts(tx, days, today, new Set(days));

  // Rounds that stay in their day. Known before any day is made: another day must not ask them.
  const before = [...shown];
  const stay = new Map(days.map((day) => {
    const k = kept.get(day);
    const near = new Set(before.filter((s) => Math.abs(daysApart(s.day, day)) < REST_DAYS[kindOf(s.key) ?? 'club'] * EARLY).map((s) => s.key));
    return [day, new Map(k ? [...roundsOf(k.row).entries()].filter(([, r]) => k.keys.has(r.prompt.en) && !duels.has(roundKey(r.prompt)) && !near.has(r.prompt.en)) : [])] as const;
  }));
  const show = (day: string, r: SeedDay['rounds'][number]) => shown.push({ day, key: r.prompt.en, cards: r.cards.map((c) => c.id) });
  for (const [day, all] of stay) for (const r of all.values()) show(day, r);

  const certain = new Map<string, Claim[]>();
  const out: MadeDay[] = [];
  for (const day of days) {
    // What can change until the day decides which claims are certain; most days share the answer.
    const window = windowOf(today, day);
    const claims = certain.get(window) ?? (await claimsOf(today, day, cards, asked, lists, links, false, filterDenied)).filter((c) => !duels.has(roundKey(c.text)) && !avoid.has(c.text.en));
    certain.set(window, claims);
    let weak: string | undefined;
    const made = await minesweeperDay(day, claims, cards, shown, seedOf(), stay.get(day), () => { weak = 'a claim came back early or a dull one was asked'; });
    if (!made) continue;
    for (const [at, r] of made.rounds.entries()) if (!stay.get(day)!.has(at)) show(day, r);
    const { number, contentVersion, board, answers } = toDayRow(made);
    out.push({ day, number, contentVersion, content: board, apart: { answers }, ...(weak && { weak }) });
  }
  return out;
}

/** Stored days between two dates, with their answers. */
export async function storedDays(tx: Db, from: string, to: string): Promise<SeedDay[]> {
  const rows = await tx<Array<{ day: string; number: number; version: string; content: object; answers: object }>>`
    SELECT day::text AS day, number, content_version::text AS version, board AS content, answers FROM buscaminas_days WHERE day BETWEEN ${from}::date AND ${to}::date ORDER BY day`;
  return rows.map((r) => ({ day: r.day, number: r.number, contentVersion: Number(r.version), rounds: roundsOf({ content: r.content, apart: { answers: r.answers } }) }));
}

/** Days in their order, with the mines that give themselves away swapped. Reads only: storing them is the seed's work. */
export async function daysWithTemptingMines(tx: Db, rows: readonly SeedDay[], today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000)): Promise<Array<{ before: SeedDay; row: SeedDay; swaps: MineSwap[] }>> {
  if (rows.length === 0) return [];
  const { asked, shown, cards, lists, links } = await facts(tx, rows.map((r) => r.day), today);
  const often = new Map<string, number>();
  const last = new Map<string, ReadonlySet<string>>();
  for (const s of shown.filter((x) => x.day < rows[0]!.day).sort((a, b) => (a.day < b.day ? -1 : 1))) last.set(s.key, new Set(s.cards));
  const certain = new Map<string, Claim[]>();
  const out: Array<{ before: SeedDay; row: SeedDay; swaps: MineSwap[] }> = [];
  for (const r of rows) {
    const window = windowOf(today, r.day);
    const claims = certain.get(window) ?? await claimsOf(today, r.day, cards, asked, lists, links);
    certain.set(window, claims);
    const made = temptingMines(r, claims, cards, seedOf(), { often, last });
    for (const x of made.row.rounds) last.set(x.prompt.en, new Set(x.cards.map((c) => c.id)));
    for (const { at } of made.swaps) for (const [i, c] of made.row.rounds[at]!.cards.entries()) if (c.id !== r.rounds[at]!.cards[i]!.id) often.set(c.id, (often.get(c.id) ?? 0) + 1);
    out.push({ before: r, ...made });
  }
  return out;
}

/** A made day's rounds with the answers back in them. */
const roundsOf = ({ content, apart }: Pick<MadeDay, 'content' | 'apart'>): SeedDay['rounds'] => (content as { rounds: SeedDay['rounds'] }).rounds
  .map((r) => ({ ...r, cards: r.cards.map((c) => ({ ...c, ok: (apart!.answers as Record<string, string[]>)[r.id]!.includes(c.id) })) }));
interface StoredRound { id: string; difficulty: string; prompt: Text12; cards: Array<{ id: string; name: string }> }
const roundItems = async (_tx: Db, rows: ReadonlyArray<{ content: object; apart?: Record<string, object> }>): Promise<JudgedItem[][]> => rows.map((r) => (r.content as { rounds: StoredRound[] }).rounds.map((x) => {
  const fits = new Set((r.apart?.answers as Record<string, string[]> | undefined)?.[x.id] ?? []);
  const names = (fit: boolean) => x.cards.filter((c) => fits.has(c.id) === fit).map((c) => c.name).join(', ');
  return { key: x.prompt.en, text: `[${x.difficulty}] ${x.prompt.en} | fit: ${names(true)} | mines: ${names(false)}` };
}));

/** Right cards the facts of today rule out, and mines that are right after all. */
async function wrongNow(tx: Db, rows: ReadonlyArray<Pick<MadeDay, 'day' | 'content' | 'apart'>>, today: string): Promise<Held> {
  const { asked, cards, lists, links } = await facts(tx, rows.map((r) => r.day), today);
  // As if they were played today: what a transfer may still change does not matter here.
  const claims = new Map((await claimsOf(today, today, cards, asked, lists, links, true)).map((c) => [c.key, c]));
  const born = new Map(cards.flatMap((c) => (c.career?.born ? [[c.id, Number(c.career.born.slice(0, 4))] as const] : [])));
  let unseen = 0;
  const found = new Map(rows.flatMap((r) => {
    const wrong = roundsOf(r).flatMap((round) => {
      const years = yearsOf(round.prompt.en);
      const claim = claims.get(round.prompt.en);
      if (!round.cards.every((c) => (years ? born.has(c.id) : claim?.told?.has(c.id)))) unseen += 1;
      if (years) return round.cards.flatMap((c) => { const year = born.get(c.id); return year !== undefined && (year >= years[0] && year <= years[1]) !== c.ok ? [`${c.name} ${c.ok ? 'counts as right' : 'is a mine'} for “${round.prompt.en}”, but was born in ${year}`] : []; });
      if (!claim) return [];
      return round.cards.flatMap((c) => (c.ok
        ? claim.no.has(c.id) || claim.against?.has(c.id) ? [`${c.name} counts as right for “${round.prompt.en}”, but the career page is against it`] : []
        : claim.yes.has(c.id) ? [`${c.name} is a mine for “${round.prompt.en}”, but it is true`] : []));
    });
    return wrong.length ? [[r.day, wrong] as const] : [];
  }));
  return { wrong: found, unseen };
}

/** A day has twenty claims, so none that waits a month away is free of all its new neighbours ask: the one that repeats least comes. */
async function unfit(tx: Db): Promise<Unfit> {
  const rows = await tx<Array<{ day: string; key: string }>>`SELECT d.day::text AS day, x.r->'prompt'->>'en' AS key FROM buscaminas_days d, jsonb_array_elements(d.board->'rounds') AS x(r)`;
  return restClash(rows.map((r) => ({ ...r, never: 0, rest: Math.ceil(REST_DAYS[kindOf(r.key) ?? 'club'] * EARLY) })));
}

export const BUSCAMINAS: DayMaker = {
  label: 'Minesweeper', table: 'buscaminas_days', column: 'board', ahead: 30, calendar: { LAST_DAY }, lock: BUSCAMINAS_CONTENT_LOCK, rooms: { table: 'duel_pool', game: 'buscaminas' }, rows: buscaminasRows, items: roundItems, wrongNow, unfit, apart: 'answers', dealt: ['mines stand out'],
};

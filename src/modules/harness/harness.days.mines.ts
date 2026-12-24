import { randomInt } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { CARDS_PER_ROUND, DAILY_ROUNDS, ROUNDS_PER_DAY, TARGETS_PER_ROUND } from '../buscaminas/buscaminas.constants.js';
import { addDays, dayNumber, LAST_DAY } from '../buscaminas/buscaminas.days.js';
import { answerHash, BUSCAMINAS_CONTENT_LOCK, parseDayFile, roundKey, toDayRow, type SeedDay } from '../buscaminas/buscaminas.seed.js';
import type { BuscaminasDifficulty } from '../buscaminas/buscaminas.types.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import {
  careerOver, careers, clubNames, countryOf, countryOfName, FINALS, LEAGUES, managerSpells, mayChange, mentions, refName, rulesOut, TRANSFERS, withoutNamesakes, type Career,
} from './harness.days.careers.js';
import { clubLink, linksOf, storedTexts, type Link } from './harness.days.connections.js';
import { answerSet, breathe, clues, daysApart, foldText, mergeClubs, newestRelease, seeded, text12, type Clue, type DayMaker, type Footballer, type JudgedItem, type MadeDay, type Text12 } from './harness.days.facts.js';

// Minesweeper days, made by HQ. A round is a claim and sixteen cards: twelve footballers it is true of, four it is not.
//
// Two sources of facts:
//   - the rounds of the days a person loaded: every card in them was checked against its claim. What they say about
//     something that is over (a season, a final, a World Cup, a birthday, a height) stays true and is dealt again;
//   - the checked Tic Tac Toe answers and the career pages, exactly as Connections reads them, for what can still
//     change (a club, team-mates) and for new claims (trophies, national teams, managers). A mine is a footballer
//     both of them rule out, also on the day the round is played.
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

/** Days before a claim comes back. */
const REST_DAYS: Record<Kind, number> = { club: 8, season: 30, league: 14, cup: 14, final: 18, mates: 9, year: 8, born: 10, body: 12, nation: 10, trophy: 8, manager: 20 };
const LONGEST_REST = 60;
type Slot = readonly Kind[];
const RANKED: readonly Slot[] = [['club'], ['club'], ['nation', 'born'], ['trophy', 'season'], ['season', 'year', 'body', 'cup']];
const EASY: readonly Slot[] = [['club'], ['nation', 'born', 'trophy'], ['season'], ['year'], ['season', 'league', 'cup']];
const MEDIUM: readonly Slot[] = [['season'], ['season'], ['league'], ['league', 'season'], ['final'], ['cup'], ['mates'], ['manager'], ['nation', 'born', 'trophy'], ['club', 'manager']];
const SLOTS: ReadonlyArray<{ difficulty: BuscaminasDifficulty; slots: readonly Slot[] }> = [{ difficulty: 'easy', slots: RANKED }, { difficulty: 'easy', slots: EASY }, { difficulty: 'medium', slots: MEDIUM }];
/** How often one footballer may be dealt in a day; in the ranked run once. */
const DEALS_A_DAY = 3;
/** The fame of a footballer the release does not know. */
const UNKNOWN_FAME = 15;

const listed = (cards: readonly Card[], test: (c: Card) => boolean): string[] => cards.filter(test).map((c) => c.id);

/** Pure: whether a club stay on a career page touches the season that began in `year`. The page has whole years, so the years next to it count as well. */
const inSeason = (s: { from: number; to: number }, year: number): boolean => s.from <= year + 1 && s.to >= year;

/** Pure: the claims that can be dealt on a day, each with the cards that fit it and those it is false of. */
export function claimsOf(made: string, day: string, cards: readonly Card[], asked: readonly Asked[], lists: readonly Clue[], links: readonly Link[]): Claim[] {
  const byPid = new Map(cards.flatMap((c) => (c.pid ? [[c.pid, c] as const] : [])));
  const fame = new Map([...byPid].map(([pid, c]) => [pid, c.fame]));
  const out: Claim[] = [];
  const add = (kind: Kind, text: Text12, about: readonly string[], yes: Iterable<string>, no: Iterable<string>, near: Iterable<string> = []) => {
    const right = new Set(yes);
    const wrong = new Set([...no].filter((id) => !right.has(id)));
    if (right.size >= TARGETS_PER_ROUND && wrong.size >= CARDS_PER_ROUND - TARGETS_PER_ROUND) out.push({ key: text.en, kind, text, about, yes: right, no: wrong, near: new Set([...near].filter((id) => wrong.has(id))) });
  };
  const cellsOf = (link: Link) => {
    const at: Record<string, string[]> = { yes: [], no: [], open: [], maybe: [] };
    for (const c of cards) if (c.pid && c.career) at[link.cell(c.pid, c.career, made, day)]!.push(c.id);
    return at as Record<'yes' | 'no' | 'open' | 'maybe', string[]>;
  };
  const of = (kind: Kind) => asked.filter((a) => kindOf(a.text.en) === kind);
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
    add('club', text, [name], [...known, ...yes], no, land);
  };
  for (const a of of('club')) {
    const club = listOf(a, [...left]);
    if (!club) continue;
    left.delete(club);
    dealClub(a.text, club, a.yes);
  }
  for (const link of links.filter((l) => l.kind === 'club')) {
    const club = [...left].find((c) => c.same.some((x) => link.key === `club:${refName(x.ref)}`));
    if (club) dealClub(link.text, club, []);
  }

  // A season of a club that is over: whoever never was there, or was there only in other years, is a mine.
  const seasonal = (kind: 'season' | 'final', a: Asked, clubName: string, year: number, about: readonly string[]) => {
    const club = clubAt.get(foldText(clubName));
    if (!club) { add(kind, a.text, about, a.yes, a.no); return; }
    const others = listed(cards, (c) => club.yes.includes(c.id) && !!c.career && mentions(c.career, club.names)
      && !c.career.spells.some((s) => inSeason(s, year) && mentions({ spells: [s] }, club.names)));
    add(kind, a.text, about, a.yes, [...a.no, ...club.never, ...others], kind === 'final' ? [...a.no, ...others] : [...others, ...club.land.filter((id) => club.never.includes(id))]);
  };
  for (const a of of('season')) {
    const [, club, year] = /^Played for (.+) in (\d{4})/.exec(a.text.en)!;
    seasonal('season', a, club!, Number(year), [foldText(club!)]);
  }
  for (const a of of('final')) {
    const [, team, year] = /^Were in (.+?)'s? matchday squad .*?(\d{4})/.exec(a.text.en) ?? [];
    if (team && year) seasonal('final', a, team, Number(year) - 1, [foldText(team), 'final']);
  }
  for (const a of of('league')) {
    const [, year, league] = /^Played in the (\d{4})\/\d\d (.+)$/.exec(a.text.en)!;
    const name = foldText(league!).replaceAll(' ', '');
    const country = [...LEAGUES].find(([ref]) => ref.replace(/^league:|-/g, '') === name)?.[1];
    const elsewhere = country ? cards.filter((c) => c.career?.spells.length && c.career.spells.every((s) => { const at = countryOfName(s.name); return at !== null && (at !== country || !inSeason(s, Number(year))); })) : [];
    add('league', a.text, [name], a.yes, [...a.no, ...elsewhere.map((c) => c.id)], elsewhere.filter((c) => c.countries.has(country!)).map((c) => c.id));
  }
  for (const a of of('cup')) {
    const team = /^Played for (.+?) (at|in) the /.exec(a.text.en)?.[1];
    add('cup', a.text, [foldText(team ?? a.text.en)], a.yes, a.no);
  }
  for (const a of of('body')) add('body', a.text, ['body'], a.yes, a.no);
  for (const a of of('born')) add('born', a.text, [foldText(a.text.en.replace(/^Born in /, ''))], a.yes, a.no);
  for (const a of of('year')) {
    const [, before, later, decade] = /^Born (?:before (\d{4})|in (\d{4}) or later|in the (\d{4})s)$/.exec(a.text.en)!;
    const [from, to] = before ? [0, Number(before) - 1] : later ? [Number(later), 9999] : [Number(decade), Number(decade) + 9];
    const dated = cards.flatMap((c) => (c.career?.born ? [{ id: c.id, year: Number(c.career.born.slice(0, 4)) }] : []));
    const off = (y: number) => Math.max(from - y, y - to, 0);
    const yes = dated.filter((c) => off(c.year) === 0).map((c) => c.id);
    add('year', a.text, ['year'], [...yes, ...a.yes], [...a.no, ...dated.filter((c) => off(c.year) > 0).map((c) => c.id)], dated.filter((c) => off(c.year) > 0 && off(c.year) <= 3).map((c) => c.id));
  }

  const stars = lists.filter((c) => c.family === 'teammate');
  for (const a of of('mates')) {
    const list = listOf(a, stars);
    const star = list && byPid.get(list.ref.slice('teammate:'.length));
    if (!list || !star?.career) continue;
    const his = star.career.spells.map((s) => ({ ...s, names: s.name.split(' | ') }));
    const met = (c: Career, least: number) => c.spells.some((s) => his.some((h) => Math.min(h.to, s.to) - Math.max(h.from, s.from) >= least && mentions({ spells: [s] }, h.names)));
    const fixed = careerOver(star.career, made) || !mayChange(made, day, TRANSFERS);
    const others = cards.filter((c) => c.id !== star.id && c.career);
    const no = others.filter((c) => !list.players.has(c.pid!) && rulesOut(c.career!, [list.ref]) && !met(c.career!, 0) && (fixed || careerOver(c.career!, made)));
    add('mates', a.text, ['mates', star.id], [...a.yes, ...others.filter((c) => list.players.has(c.pid!) && met(c.career!, 1)).map((c) => c.id)].filter((id) => id !== star.id), no.map((c) => c.id),
      no.filter((c) => his.some((h) => mentions(c.career!, h.names))).map((c) => c.id));
  }

  const leagueOf = new Map([...LEAGUES].map(([ref, code]) => [ref.replace('league:', ''), code]));
  for (const link of links) {
    const name = link.key.slice(link.key.indexOf(':') + 1);
    if (link.kind === 'trophy') {
      const { yes, no } = cellsOf(link);
      const country = leagueOf.get(name);
      add('trophy', link.text, [name.replaceAll('-', ''), ...(name === 'champions-league' ? ['final'] : [])], yes, no, country ? listed(cards, (c) => c.countries.has(country)) : []);
    } else if (link.kind === 'nation' || link.kind === 'manager') {
      const { yes, no } = cellsOf(link);
      add(link.kind, link.text, [link.kind === 'nation' ? foldText(name) : link.key], yes, no);
    }
  }
  return out;
}

/** Pure: the twenty rounds of a day, or null when the claims do not reach. */
export function minesweeperDay(day: string, claims: readonly Claim[], cards: readonly Card[], shown: readonly ShownRound[], seed: number): SeedDay | null {
  const random = seeded(seed);
  const card = new Map(cards.map((c) => [c.id, c]));
  const shuffled = <T>(list: readonly T[]) => list.map((x) => ({ x, at: random() })).sort((a, b) => a.at - b.at).map((o) => o.x);
  const last = new Map<string, { gap: number; cards: ReadonlySet<string> }>();
  for (const s of shown) {
    const gap = Math.abs(daysApart(s.day, day));
    if (gap < (last.get(s.key)?.gap ?? Infinity)) last.set(s.key, { gap, cards: new Set(s.cards) });
  }
  // Whoever was dealt in the days around this one gives way to the others.
  const lately = new Map<string, number>();
  for (const s of shown) if (Math.abs(daysApart(s.day, day)) <= 3) for (const id of s.cards) lately.set(id, (lately.get(id) ?? 0) + 1);
  const known = new Map(claims.map((c) => [c, [...c.yes].map((id) => card.get(id)!.fame).sort((a, b) => b - a).slice(0, 16).reduce((s, f) => s + f, 0) / 16]));
  const gapOf = (c: Claim) => last.get(c.key)?.gap ?? LONGEST_REST;
  const about = new Set<string>();
  const dealt = new Map<string, number>();
  const rounds: SeedDay['rounds'] = [];

  const deal = (claim: Claim, difficulty: BuscaminasDifficulty): SeedDay['rounds'][number] | null => {
    const ranked = rounds.length < DAILY_ROUNDS;
    const before = last.get(claim.key)?.cards;
    const names = new Set<string>();
    const pull = difficulty === 'easy' ? 1.4 : 0.6;
    const draw = (from: Iterable<string>, n: number): Card[] => {
      const picked: Card[] = [];
      const free = [...from].map((id) => card.get(id)!).filter((c) => (dealt.get(c.id) ?? 0) < (ranked ? 1 : DEALS_A_DAY));
      const drawn = free.map((c) => ({ c, at: c.fame ** pull * random() ** 1.5 * (before?.has(c.id) ? 0.4 : 1) * 0.4 ** (dealt.get(c.id) ?? 0) * 0.85 ** (lately.get(c.id) ?? 0) })).sort((a, b) => b.at - a.at);
      for (const { c } of drawn) {
        if (picked.length === n) break;
        const name = foldText(c.name);
        if (names.has(name)) continue;
        names.add(name);
        picked.push(c);
      }
      return picked;
    };
    const wrong = CARDS_PER_ROUND - TARGETS_PER_ROUND;
    const near = draw(claim.near, difficulty === 'easy' ? 1 : 2 + Math.floor(random() * 2));
    const mines = [...near, ...draw(claim.no, wrong - near.length)];
    // Four mines who all stopped playing among eleven who still play would be easy to tell.
    const old = mines.every((c) => c.over) ? 3 + Math.floor(random() * 3) : 0;
    const retired = draw([...claim.yes].filter((id) => card.get(id)!.over), old);
    if (retired.length < Math.min(old, 3)) return null;
    const right = [...retired, ...draw(claim.yes, TARGETS_PER_ROUND - retired.length)];
    if (right.length + mines.length < CARDS_PER_ROUND) return null;
    return {
      id: `${day}-${String(rounds.length + 1).padStart(2, '0')}`, difficulty, prompt: claim.text,
      cards: shuffled([...right.map((c) => ({ c, ok: true })), ...mines.map((c) => ({ c, ok: false }))]).map(({ c, ok }) => ({ id: c.id, name: c.name, img: c.img, ok })),
    };
  };

  for (const { difficulty, slots } of SLOTS) {
    for (const kinds of shuffled(slots)) {
      const kind = shuffled(kinds);
      let made: SeedDay['rounds'][number] | null = null;
      // The kind drawn first, then the slot's others, then any kind at all.
      for (const among of [kind.slice(0, 1), kind, null]) {
        const free = claims.filter((c) => (!among || among.includes(c.kind)) && gapOf(c) >= REST_DAYS[c.kind] && !c.about.some((x) => about.has(x)));
        const order = free.map((c) => ({ c, at: (known.get(c)! / 100) ** (difficulty === 'easy' ? 2 : 0.5) * Math.min(gapOf(c), LONGEST_REST) * random() })).sort((a, b) => b.at - a.at).map((o) => o.c);
        for (const claim of order) {
          made = deal(claim, difficulty);
          if (made) { for (const x of claim.about) about.add(x); break; }
        }
        if (made) break;
      }
      if (!made) return null;
      for (const c of made.cards) dealt.set(c.id, (dealt.get(c.id) ?? 0) + 1);
      rounds.push(made);
    }
  }
  const row: SeedDay = { day, number: dayNumber(day), contentVersion: answerHash(rounds), rounds };
  return rounds.length === ROUNDS_PER_DAY ? parseDayFile(day, row) : null;
}

/** The days a person loaded are the first ones; claims are taken from these. */
const LOADED_DAYS = 200;

export async function buscaminasRows(tx: Db, days: readonly string[], today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set()): Promise<MadeDay[]> {
  const rounds = await tx<Array<{ prompt: unknown; yes: string[] | null; no: string[] | null }>>`
    WITH loaded AS MATERIALIZED (
      SELECT x.r->'prompt' AS prompt, x.r->'cards' AS cards, d.answers->(x.r->>'id') AS answers
        FROM (SELECT board, answers FROM buscaminas_days ORDER BY day LIMIT ${LOADED_DAYS}) d, jsonb_array_elements(d.board->'rounds') AS x(r)),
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
     WHERE d.day BETWEEN ${addDays(days[0]!, -LONGEST_REST)}::date AND ${addDays(days.at(-1)!, LONGEST_REST)}::date`).map((r) => ({ ...r }));
  const duels = new Set((await tx<Array<{ es: string | null }>>`SELECT payload->'prompt'->>'es' AS es FROM duel_pool WHERE game = 'buscaminas'`).map((r) => normalizeAnswer(r.es ?? '')));

  const release = await newestRelease(tx);
  const known = await tx<Array<{ id: string; name: string; img: string; pid: string | null; fame: number | null }>>`
    WITH dealt AS (
      SELECT DISTINCT ON (c->>'id') c->>'id' AS id, c->>'name' AS name, c->>'img' AS img
        FROM (SELECT day, board FROM buscaminas_days ORDER BY day LIMIT ${LOADED_DAYS}) d, jsonb_array_elements(d.board->'rounds') r, jsonb_array_elements(r->'cards') c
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

  const certain = new Map<string, Claim[]>();
  const out: MadeDay[] = [];
  for (const day of days) {
    // What can change until the day decides which claims are certain; most days share the answer.
    const window = `${mayChange(today, day, TRANSFERS)}|${mayChange(today, day, FINALS)}`;
    const claims = certain.get(window) ?? claimsOf(today, day, cards, asked, lists, links).filter((c) => !duels.has(roundKey(c.text)) && !avoid.has(c.text.en));
    certain.set(window, claims);
    await breathe();
    const made = minesweeperDay(day, claims, cards, shown, seedOf());
    if (!made) break;
    shown.push(...made.rounds.map((r) => ({ day, key: r.prompt.en, cards: r.cards.map((c) => c.id) })));
    const { number, contentVersion, board, answers } = toDayRow(made);
    out.push({ day, number, contentVersion, content: board, apart: { answers } });
    await breathe();
  }
  return out;
}

interface StoredRound { id: string; difficulty: string; prompt: Text12; cards: Array<{ id: string; name: string }> }
const roundItems = async (_tx: Db, rows: ReadonlyArray<{ content: object; apart?: Record<string, object> }>): Promise<JudgedItem[][]> => rows.map((r) => (r.content as { rounds: StoredRound[] }).rounds.map((x) => {
  const fits = new Set((r.apart?.answers as Record<string, string[]> | undefined)?.[x.id] ?? []);
  const names = (fit: boolean) => x.cards.filter((c) => fits.has(c.id) === fit).map((c) => c.name).join(', ');
  return { key: x.prompt.en, text: `[${x.difficulty}] ${x.prompt.en} | fit: ${names(true)} | mines: ${names(false)}` };
}));

export const BUSCAMINAS: DayMaker = {
  label: 'Minesweeper', table: 'buscaminas_days', column: 'board', ahead: 30, calendar: { LAST_DAY }, lock: BUSCAMINAS_CONTENT_LOCK, rows: buscaminasRows, items: roundItems, apart: 'answers', dealt: ['mines stand out'],
};

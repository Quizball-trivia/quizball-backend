import { sheetIsHis } from '../football-grid/football-grid-sheets.js';
import type { sql } from '../../db/index.js';
import { pacer, standing, type Clue, type Footballer, type Text12 } from './harness.days.facts.js';
import { clubCore, clubNames, countryOfName, holds } from './harness.days.places.js';

// A footballer's career page (football_grid_sheets) read for the daily makers. A claim that is false on purpose
// ("never played for ...") needs two separate proofs: a career that rules the clue out (football_grid_ruled_out), and
// a page that does not mention it either. The page also has to agree with what the answer set lists.

type Db = typeof sql;

/** A stay at a club. `loan`: he belonged to another club meanwhile. */
export interface Spell { name: string; games: number; now: boolean; from: number; to: number; loan: boolean }
export interface Career {
  spells: Spell[];
  /** Every line of his page about clubs and national teams could be read: only then does "not on his page" mean anything. */
  whole: boolean;
  /** His date of birth, the same on his page and in his record. */
  born: string | null;
  /** The national teams on his page, with his caps and his years. */
  nations: Array<{ name: string; caps: number; from: number; to: number }>;
  honours: string[];
  /** The clues his career rules out, and every clue that was asked: one asked and not ruled out is not a "no". */
  never: ReadonlySet<string>;
  asked: ReadonlySet<string>;
  portrait: boolean;
  name: Text12 | null;
}

/** Pure: the club spells of a sheet: "2018-2019 Torino (the club Torino FC) (loan) [30 league games]". */
export function spellsOf(sheet: Record<string, unknown>): Spell[] {
  const lines = Array.isArray(sheet.clubs) ? sheet.clubs.filter((c): c is string => typeof c === 'string') : [];
  return lines.flatMap((line) => {
    const found = /^(\d{4})(?:-(\d{4}|now))? (.+?) \[(\d+)? ?/.exec(line);
    if (!found) return [];
    const [, from, to, name, games] = found;
    const title = /\(the club (.+?)\)(?: \(loan\))?$/.exec(name!)?.[1];
    const shown = name!.replace(/ \(the club .*$/, '').replace(/ \(loan\)$/, '');
    return [{ name: [shown, title].filter(Boolean).map((n) => clubCore(n!)).join(' | '), games: Number(games ?? 0), now: to === 'now', from: Number(from), to: Number(to === 'now' ? 9999 : to ?? from), loan: name!.endsWith('(loan)') }];
  });
}

/** Pure: the national teams of a sheet: "2006-2018 Japan [114 caps]". */
export function nationsOf(sheet: Record<string, unknown>): Career['nations'] {
  const lines = Array.isArray(sheet['national teams']) ? sheet['national teams'].filter((c): c is string => typeof c === 'string') : [];
  return lines.flatMap((line) => {
    const found = /^(\d{4})(?:-(\d{4}|now))? (.+?) \[(\d+)? ?/.exec(line);
    return found ? [{ name: found[3]!, caps: Number(found[4] ?? 0), from: Number(found[1]), to: Number(found[2] === 'now' ? 9999 : found[2] ?? found[1]) }] : [];
  });
}

/** Pure: whether every line about clubs and national teams was read. */
export const readWhole = (sheet: Record<string, unknown>): boolean =>
  spellsOf(sheet).length === (Array.isArray(sheet.clubs) ? sheet.clubs.length : 0) && nationsOf(sheet).length === (Array.isArray(sheet['national teams']) ? sheet['national teams'].length : 0);

/** Pure: whether a career mentions a club; `played`: with at least one league game there. */
export const mentions = (career: Pick<Career, 'spells'>, names: readonly string[], played = false): boolean =>
  career.spells.some((s) => (!played || s.games > 0) && s.name.split(' | ').some((n) => names.some((x) => holds(n, x))));

/** Pure: whether a career rules out a club or trophy, under every name the answer set has for it. */
export const rulesOut = (career: Pick<Career, 'never' | 'asked'>, refs: readonly string[]): boolean =>
  refs.some((r) => career.never.has(r)) && refs.every((r) => career.never.has(r) || !career.asked.has(r));

/** Pure: whether a career is over: no club now, and the last one left before last year. Nothing about it changes any more. */
export const careerOver = (career: Pick<Career, 'spells'>, day: string): boolean =>
  career.spells.length > 0 && career.spells.every((s) => !s.now && s.to < Number(day.slice(0, 4)) - 1);

/** Pure: a star's fame on a career that cannot have earned it (no club of note, next to no caps) belongs to a namesake: these leave. */
export function withoutNamesakes(careerOf: Map<string, Career>, people: readonly Footballer[], clubs: readonly Clue[]): Map<string, Career> {
  const fame = new Map(people.map((p) => [p.id, p.fame]));
  for (const p of people) {
    const career = careerOf.get(p.id);
    if (!career || p.fame < 60 || career.nations.reduce((sum, n) => sum + n.caps, 0) >= 10) continue;
    if (!clubs.some((c) => c.family === 'club' && c.players.has(p.id) && standing(c.players, fame) >= 45)) careerOf.delete(p.id);
  }
  return careerOf;
}

/** Pure: the seasons, by the year they began, that he surely spent at the club of this stay: none that a loan elsewhere touches. */
export function seasonsAt(stay: Spell, all: readonly Spell[]): number[] {
  const out: number[] = [];
  for (let year = stay.from; year < Math.min(stay.to, stay.from + 40); year += 1) {
    if (!all.some((l) => l !== stay && l.loan && (l.from === l.to ? year === l.from || year === l.from - 1 : l.from <= year && year < l.to))) out.push(year);
  }
  return out;
}

/** Pure: whether his page has him at the club when it won this trophy. A page also lists what a club won after he had left or gone on loan. */
export function wonThere(career: Pick<Career, 'spells' | 'honours'>, page: RegExp, country: string | null): boolean {
  return career.honours.some((line) => {
    const [team, won] = [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2)];
    if (!page.test(won) || /^2\. /.test(won)) return false;
    const names = clubNames([team]);
    // The league of another country can have the same name.
    if (country !== null && countryOfName(clubCore(team)) !== country) return false;
    return [...won.matchAll(/(\d{4})[–-]\d{2,4}/g)].map((m) => Number(m[1]) + 1).some((end) => career.spells.some((s) => s.from <= end && s.to >= end && mentions({ spells: [s] }, names)
      // He left in the year it ended: in winter or in summer, the page does not say. Without a next club he stayed to the end.
      && (s.to > end || !career.spells.some((o) => o !== s && o.from === end))
      && !career.spells.some((l) => l !== s && l.loan && l.from <= end && l.to >= end)));
  });
}

/** Months and days when footballers change clubs, with room for a page that is a few days old. */
export const TRANSFERS = [['01-01', '02-10'], ['06-10', '09-15']] as const;
/** Where the winter window stays open longer. */
export const LATE_TRANSFERS = [['02-10', '05-05']] as const;
const LATE_COUNTRIES = new Set(['br', 'us', 'ar', 'mx', 'jp', 'ru', 'ua', 'sa', '-']);
/** When the trophies of a season are decided: the Spanish cup final and early champions come first. */
export const FINALS = [['03-20', '06-15']] as const;
/** Pure: whether one of these times of the year falls between the day a claim is made and the day it is played: "never" may stop being true in it. */
export function mayChange(made: string, day: string, times: ReadonlyArray<readonly [string, string]>): boolean {
  for (let year = Number(made.slice(0, 4)); year <= Number(day.slice(0, 4)); year += 1) {
    if (times.some(([from, to]) => `${year}-${from}` <= day && `${year}-${to}` >= made)) return true;
  }
  return false;
}

/** Pure: whether he may join a club (of this country, when it is given) between the day a claim is made and the day it is played. */
export function mayMove(career: Pick<Career, 'spells'>, made: string, day: string, country?: string | null): boolean {
  if (careerOver(career, made)) return false;
  // Without a club he can sign on any day.
  if (mayChange(made, day, TRANSFERS) || !career.spells.some((s) => s.now)) return true;
  return country !== undefined && (country === null || LATE_COUNTRIES.has(country)) && mayChange(made, day, LATE_TRANSFERS);
}

/** Pure: the countries he played league football in, or null when a club of his is one we cannot place. */
export function countriesOf(career: Pick<Career, 'spells'>): Set<string> | null {
  const out = new Set<string>();
  for (const s of career.spells) {
    if (s.games === 0) continue;
    const country = countryOfName(s.name);
    if (country === null) return null;
    out.add(country);
  }
  return out;
}

const PORTRAIT_FOLDER = 'football-grid/v1/players/';
export const portraitUrl = (id: string): string => `https://lfbwhxvwubzeqkztghok.supabase.co/storage/v1/object/public/imgs/${PORTRAIT_FOLDER}${id}.webp`;

/** The careers of these footballers. One without a page of his own, or without his ruled-out clues, is left out. */
export async function careers(tx: Db, version: string, ids: readonly string[]): Promise<Map<string, Career>> {
  if (ids.length === 0) return new Map();
  const list = tx.array([...ids]);
  const bits = await tx<Array<{ key: string; bit: number }>>`SELECT clue_key AS key, bit FROM football_grid_ruled_out_clues`;
  // Tied to the man by his record and birth date, as Tic Tac Toe reads it; a clue a match sheet proves is not ruled out.
  const rows = await tx<Array<{ id: string; name: string | null; dob: string | null; clues: string; proven: string[] | null; sheet: Record<string, unknown>; portrait: boolean;
    en: string; ka: string | null; ru: string | null; el: string | null; ar: string | null }>>`
    SELECT r.player_id::text AS id, p.name, p.date_of_birth::text AS dob, r.clues::text AS clues, s.sheet,
           (SELECT array_agg(regexp_replace(k, '^staging:', '')) FROM football_career_snapshot c, jsonb_object_keys(c.proof) k
             WHERE c.judge_version_id = ${version} AND c.player_id = r.player_id AND c.source_id = r.source_id AND c.dob = r.dob AND c.expires_at > now()) AS proven,
           EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'imgs' AND o.name = ${PORTRAIT_FOLDER} || r.player_id::text || '.webp') AS portrait,
           j.name_en AS en, j.name_ka AS ka, j.name_ru AS ru, j.name_el AS el, a.name_ar AS ar
      FROM football_grid_ruled_out r
      JOIN football_players p ON p.id = r.player_id AND p.transfermarkt_id::text = r.source_id AND p.date_of_birth = r.dob AND p.data_quality_status = 'usable'
      JOIN football_grid_sheets s ON s.key = 'player:' || r.player_id::text AND s.expires_at > now()
      JOIN football_grid_judge_players j ON j.judge_version_id = ${version} AND j.football_player_id = r.player_id
      LEFT JOIN football_grid_ar_names a ON a.football_player_id = r.player_id
     WHERE r.player_id = ANY(${list}::uuid[]) AND r.expires_at > now()`;
  // A clue that rules out nobody here says nothing about anybody.
  const asked = new Set(bits.filter((b) => rows.some((r) => r.clues[b.bit] === '1')).map((b) => b.key));
  const out = new Map<string, Career>();
  const turn = pacer();
  for (const r of rows) {
    await turn();
    if (!sheetIsHis(`player:${r.id}`, r.sheet, r.name, r.dob)) continue;
    const proven = new Set(r.proven ?? []);
    const { en, ka, ru, el, ar } = r;
    out.set(r.id, {
      spells: spellsOf(r.sheet),
      whole: readWhole(r.sheet),
      born: r.sheet.born === r.dob ? r.dob : null,
      nations: nationsOf(r.sheet),
      honours: Array.isArray(r.sheet.honours) ? r.sheet.honours.filter((h): h is string => typeof h === 'string') : [],
      never: new Set(bits.filter((b) => r.clues[b.bit] === '1' && !proven.has(b.key)).map((b) => b.key)),
      asked,
      portrait: r.portrait,
      name: ka && ru && el && ar ? { en, es: en, ka, tr: en, ru, pt: en, de: en, fr: en, el, it: en, id: en, ar } : null,
    });
  }
  return out;
}

/** Only the clubs on these footballers' own pages, for whoever has one. */
export async function clubPages(tx: Db, ids: readonly string[]): Promise<Map<string, Spell[]>> {
  if (ids.length === 0) return new Map();
  const rows = await tx<Array<{ id: string; clubs: unknown; page: string | null; born: string | null; name: string | null; dob: string | null }>>`
    SELECT p.id::text AS id, s.sheet->'clubs' AS clubs, s.sheet->>'page' AS page, s.sheet->>'born' AS born, p.name, p.date_of_birth::text AS dob
      FROM unnest(${tx.array([...ids])}::uuid[]) AS want(id) JOIN football_players p ON p.id = want.id JOIN football_grid_sheets s ON s.key = 'player:' || want.id::text AND s.expires_at > now()`;
  const out = new Map<string, Spell[]>();
  const turn = pacer();
  for (const { id, clubs, page, born, name, dob } of rows) {
    await turn();
    if (sheetIsHis(`player:${id}`, { page, born }, name, dob)) out.set(id, spellsOf({ clubs }));
  }
  return out;
}

/** The teams on these managers' own pages (`manager:<name>`), in the shape of a footballer's spells. */
export async function managerSpells(tx: Db, refs: readonly string[]): Promise<Map<string, Spell[]>> {
  const rows = await tx<Array<{ key: string; managed: unknown }>>`SELECT key, sheet->'managed' AS managed FROM football_grid_sheets WHERE key = ANY(${tx.array([...refs])}::text[]) AND expires_at > now()`;
  return new Map(rows.map((r) => [r.key, managedOf(r.managed)]));
}

/** Pure: the teams of a manager's sheet: "2016-2018 Chelsea", "2009 Chelsea (caretaker)". Youth and assistant jobs are left out. */
export function managedOf(managed: unknown): Spell[] {
  const lines = Array.isArray(managed) ? managed.filter((m): m is string => typeof m === 'string') : [];
  return lines.flatMap((line) => {
    const found = /^(\d{4})(?:-(\d{4}|now))? (.+?)(?: \((.+)\))?$/.exec(line);
    if (!found || /assistant|youth/i.test(found[4] ?? '')) return [];
    const [, from, to, name] = found;
    return [{ name: clubCore(name!), games: 1, now: to === 'now', from: Number(from), to: Number(to === 'now' ? 9999 : to ?? from), loan: false }];
  });
}

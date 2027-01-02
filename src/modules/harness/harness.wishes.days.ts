import type { sql } from '../../db/index.js';

// Days of a daily game that lean towards one country, because the team asked for them (harness.wishes.ts). The makers
// read here which of the missing days that is, and what it means for their game.

type Db = typeof sql;

/** Pure: a country, or a group of them, as it stands in a sentence. */
export const inSentence = (country: string): string => (/^(Rest of|Arab|United|USA|Netherlands|Nordic)\b/.test(country) ? `the ${country.replace(/^Rest/, 'rest')}` : country);
/** Pure: what the writers read for questions meant for one country: they see the topic of what is asked, not its market. */
export const forPlayersIn = (country: string, about: string): string => `For players in ${inSentence(country)}: ${about}`;

/** What a country is in each game's own words. */
export interface Place {
  /** Countries whose clubs count (harness.days.places.ts). */
  clubs: readonly string[];
  /** Its own Tic Tac Toe boards. */
  boards?: string;
  /** What a Top 10 list about it names. */
  lists: readonly string[];
  /** Its national teams in Horserace. */
  nations: readonly string[];
}

const nation = (id: string) => `nation:wd:${id}`;
/** By markets.code. A country is offered for a game only when there is something here to lean on. */
export const PLACES: Readonly<Record<string, Place>> = {
  ar: { clubs: ['ar'], boards: 'argentina', lists: [nation('Q79800')], nations: ['Argentina'] },
  arab: { clubs: [], lists: [], nations: ['Morocco', 'Egypt', 'Algeria', 'Tunisia', 'Saudi Arabia', 'Qatar', 'Iraq', 'United Arab Emirates'] },
  br: { clubs: ['br'], boards: 'brazil', lists: [nation('Q83459')], nations: ['Brazil'] },
  de: { clubs: ['de', 'at'], boards: 'germany', lists: ['league:l1', nation('Q43310')], nations: ['Germany', 'Austria'] },
  es: { clubs: ['es'], boards: 'spain', lists: ['league:es1', nation('Q42267')], nations: ['Spain'] },
  fr: { clubs: ['fr'], boards: 'france', lists: ['league:fr1', nation('Q47774')], nations: ['France'] },
  ge: { clubs: [], boards: 'georgia', lists: [], nations: ['Georgia'] },
  gr: { clubs: [], lists: [], nations: ['Greece', 'Cyprus'] },
  id: { clubs: [], lists: [], nations: ['Indonesia'] },
  in: { clubs: [], lists: [], nations: ['India'] },
  it: { clubs: ['it'], boards: 'italy', lists: ['league:it1', nation('Q676899')], nations: ['Italy'] },
  latam: { clubs: [], lists: [], nations: ['Mexico', 'Uruguay', 'Colombia', 'Chile', 'Peru', 'Ecuador', 'Paraguay', 'Venezuela', 'Bolivia', 'Costa Rica'] },
  nl: { clubs: ['nl', 'be'], boards: 'netherlands', lists: ['league:nl1', nation('Q47050'), nation('Q166776')], nations: ['Netherlands', 'Belgium'] },
  nord: { clubs: [], lists: [], nations: ['Denmark', 'Sweden', 'Norway', 'Finland', 'Iceland'] },
  pt: { clubs: ['pt'], lists: ['league:po1', nation('Q267245')], nations: ['Portugal'] },
  tr: { clubs: ['tr'], boards: 'turkey', lists: ['league:tr1', nation('Q483856')], nations: ['Turkey'] },
  uk: { clubs: ['gb-eng', 'gb-sct'], boards: 'england', lists: ['league:gb1', nation('Q47762'), nation('Q34044')], nations: ['England', 'Scotland', 'Wales', 'Northern Ireland'] },
  us: { clubs: [], lists: [], nations: ['United States', 'Canada'] },
};

/** The country each of these days leans towards. Days nobody asked anything for are not in it. */
export type Leans = ReadonlyMap<string, Place>;
/** Pure: the country a place is, by markets.code; empty for none. */
export const codeOf = (place: Place | undefined): string => Object.keys(PLACES).find((code) => PLACES[code] === place) ?? '';
/** Days that were made for a wish but hold nothing about its country: too little was left. The wish says so. */
export const markPlain = (tx: Db, game: string, days: readonly string[]) => (days.length ? tx`UPDATE harness.day_wish_days SET plain = true WHERE game = ${game} AND day = ANY(${[...days]}::date[])` : undefined);

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** How far ahead a free day is looked for. */
const FAR = 400;

export interface OpenWish { id: string; market: string; needs: number }

/**
 * Pure: which free days are given to the wishes, the nearest first, the oldest wish first. `closed`: days that may not be
 * given away (given before, or already made and being read).
 */
export function giveDays(today: string, stored: ReadonlySet<string>, closed: ReadonlySet<string>, lastAllowed: string, wishes: readonly OpenWish[]): Map<string, OpenWish> {
  const out = new Map<string, OpenWish>();
  const queue = wishes.flatMap((w) => Array.from({ length: Math.max(0, w.needs) }, () => w));
  for (let i = 0; i <= FAR && out.size < queue.length; i += 1) {
    const day = addDays(today, i);
    if (day > lastAllowed) break;
    if (!stored.has(day) && !closed.has(day)) out.set(day, queue[out.size]!);
  }
  return out;
}

/**
 * The missing days of a game with those the open wishes ask for, and which country each of these leans towards. A wish
 * takes the first free days, so it can reach past the days HQ keeps ready anyway. Runs under the game's own lock.
 */
export async function withWishes(tx: Db, game: string, table: string, today: string, missing: readonly string[], stored: ReadonlySet<string>, lastAllowed: string): Promise<{ days: string[]; leans: Leans }> {
  // A day that went by without content is given back, and so is one whose wish was cancelled meanwhile.
  await tx.unsafe(`
    DELETE FROM harness.day_wish_days d USING harness.day_wishes w
     WHERE w.id = d.wish_id AND d.game = $1 AND (d.day < $2::date OR w.state = 'cancelled') AND NOT EXISTS (SELECT 1 FROM public.${table} t WHERE t.day = d.day)`, [game, today]);
  const given = await tx<Array<{ day: string; market: string }>>`
    SELECT d.day::text AS day, w.market FROM harness.day_wish_days d JOIN harness.day_wishes w ON w.id = d.wish_id
     WHERE d.game = ${game} AND w.state = 'open' AND d.day >= ${today}::date`;
  const wishes = await tx<OpenWish[]>`
    SELECT w.id, w.market, (w.amount - (SELECT count(*) FROM harness.day_wish_days d WHERE d.wish_id = w.id))::int AS needs
      FROM harness.day_wishes w WHERE w.game = ${game} AND w.state = 'open' AND w.market IS NOT NULL ORDER BY w.created_at, w.id`;
  const leans = new Map(given.flatMap((g) => (!stored.has(g.day) && PLACES[g.market] ? [[g.day, PLACES[g.market]!] as const] : [])));
  if (wishes.some((w) => w.needs > 0)) {
    const reading = await tx<Array<{ day: string }>>`
      SELECT m->>'day' AS day FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.made) AS m WHERE r.game = ${game} AND r.status = 'reading'`;
    const closed = new Set([...given.map((g) => g.day), ...reading.map((r) => r.day)]);
    for (const [day, wish] of giveDays(today, stored, closed, lastAllowed, wishes)) {
      const [ok] = await tx`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES (${game}, ${day}::date, ${wish.id}) ON CONFLICT DO NOTHING RETURNING day`;
      if (ok && PLACES[wish.market]) leans.set(day, PLACES[wish.market]!);
    }
  }
  return { days: [...new Set([...missing, ...leans.keys()])].sort(), leans };
}

/** The first days stay as they are: servers and players' phones may have looked at them already. */
const FIRST_MOVE = 3;
/** What a day later counts against how badly a day would sit beside its new neighbours. */
const LATER = 5;

/**
 * Pure: where a new wished day can go: any day from three days on that no wish holds, with a day between two wished
 * ones, so everybody else keeps getting what they know. The nearest first.
 */
export function earlierDays(day: string, today: string, stored: ReadonlySet<string>, wished: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let at = addDays(today, FIRST_MOVE); at < day; at = addDays(at, 1)) {
    if (stored.has(at) && ![at, addDays(at, -1), addDays(at, 1)].some((d) => wished.has(d))) out.push(at);
  }
  return out;
}

/** How badly two days would sit beside their new neighbours if they changed places; zero: nothing speaks against it. */
export type Unfit = (from: string, to: string) => number;
/** From here on a place breaks a rule of the game: better a later day than that. */
export const NO_PLACE = 1_000;
/** Pure: the best of those days: soon, and beside days it goes with. Undefined: there is none, so it stays where it is. */
export const bestDay = (day: string, options: readonly string[], unfit: Unfit = () => 0): string | undefined =>
  options.map((to, i) => ({ to, i, bad: unfit(day, to) })).filter((o) => o.bad < NO_PLACE).sort((a, b) => a.bad + a.i * LATER - (b.bad + b.i * LATER))[0]?.to;

/** A day no calendar has, held while two days change places. */
const ASIDE = '2999-01-01';
/** How two days change places where one place takes one day: each step renames the first to the second. */
const steps = (a: string, b: string) => [[a, ASIDE], [b, a], [ASIDE, b]] as const;

/** Games the Answer Tester knows by another name. */
const TESTED_AS: Readonly<Record<string, string>> = { 'grid-daily': 'daily-tic-tac-toe' };

/** What HQ keeps under the day's name follows it: what was read and marked there, and the answers that were tried and added. */
async function moveNotes(tx: Db, game: string, a: string, b: string): Promise<void> {
  const tested = TESTED_AS[game] ?? game;
  for (const [from, to] of steps(a, b)) {
    await tx`UPDATE harness.weak_days SET day = ${to}::date WHERE game = ${game} AND day = ${from}::date`;
    await tx`UPDATE harness.quality_readings SET item_id = ${to}::text || substr(item_id, 11), item_group = replace(item_group, ${from}, ${to}) WHERE game = ${game} AND shelf = 'days' AND left(item_id, 10) = ${from}`;
    await tx`UPDATE harness.content_marks SET item_id = ${to}::text || substr(item_id, 11) WHERE game = ${game} AND shelf = 'days' AND left(item_id, 10) = ${from}`;
    await tx`UPDATE harness.answer_finds SET question_id = ${to}::text || substr(question_id, 11), day = ${to}::date, change = replace(change::text, ${from}, ${to})::jsonb WHERE game = ${tested} AND left(question_id, 10) = ${from}`;
    await tx`UPDATE harness.answer_hunts SET questions = replace(questions::text, ${from}, ${to})::jsonb WHERE game = ${tested} AND strpos(questions::text, ${from}) > 0`;
    await tx`UPDATE harness.day_readings SET made = replace(made::text, ${from}, ${to})::jsonb, result = replace(result::text, ${from}, ${to})::jsonb WHERE game = ${game} AND status = 'done' AND result->'stored' ? ${from}`;
  }
}

/** Two stored days nobody has played change places, with all that is kept under their names. Runs under the locks of `bringForward`. */
export async function changePlaces(tx: Db, game: string, table: string, a: string, b: string, moved?: Moving['moved']): Promise<void> {
  const numbers = new Map((await tx.unsafe<Array<{ day: string; number: number }>>(`SELECT day::text AS day, number FROM public.${table} WHERE day = ANY($1::date[])`, [[a, b]])).map((r) => [r.day, r.number]));
  const number = new Map([[a, numbers.get(a)!], [b, numbers.get(b)!], [ASIDE, numbers.get(a)!]]);
  for (const [from, to] of steps(a, b)) await tx.unsafe(`UPDATE public.${table} SET day = $2::date, number = $3 WHERE day = $1::date`, [from, to, number.get(to)!]);
  await moveNotes(tx, game, a, b);
  await moved?.(a, b);
}

/** One stored day nobody has played goes where there is none, with all that is kept under its name. Runs under the same locks. */
export async function moveDay(tx: Db, game: string, table: string, from: string, to: string, number: number, moved?: Moving['moved']): Promise<void> {
  await tx.unsafe(`UPDATE public.${table} SET day = $2::date, number = $3 WHERE day = $1::date`, [from, to, number]);
  await moveNotes(tx, game, from, to);
  await moved?.(from, to);
}

/** Those of these stored days that were put right or made again and can still be undone: what they were before is written down under the day (harness.days.remake.ts), so they stay where they are. */
export const canBeUndone = async (tx: Db, game: string, days: readonly string[]): Promise<string[]> =>
  (await tx<Array<{ day: string }>>`SELECT DISTINCT day::text AS day FROM harness.replaced_days WHERE game = ${game} AND day = ANY(${tx.array([...days])}::date[]) AND undone_at IS NULL`).map((r) => r.day);

/** What people did with these stored days: given to a wish, marked, or answers were tried there. `finds`: the game's name where its answers are kept. */
export const heldBy = (tx: Db, game: string, days: readonly string[], finds: string = game) => tx<Array<{ day: string; why: string; item: string | null }>>`
  SELECT day::text AS day, 'given to a wish' AS why, NULL AS item FROM harness.day_wish_days WHERE game = ${game} AND day = ANY(${tx.array([...days])}::date[])
  UNION ALL SELECT left(item_id, 10), 'marked by the team', item_id FROM harness.content_marks WHERE game = ${game} AND shelf = 'days' AND left(item_id, 10) = ANY(${tx.array([...days])}::text[])
  UNION ALL SELECT left(question_id, 10), 'answers were added to it', question_id FROM harness.answer_finds WHERE game = ${finds} AND state IN ('waiting', 'added') AND left(question_id, 10) = ANY(${tx.array([...days])}::text[])`;

export interface Moving {
  /** Read again for each move: how the days stand now. */
  unfit?: () => Promise<Unfit>;
  /** What else the game keeps by day. */
  moved?: (from: string, to: string) => Promise<void>;
}

/**
 * New days somebody asked for are played soon: each changes places with an ordinary day nobody has played yet, which
 * moves to the end instead. Nothing is lost and no day stays empty. Runs in the transaction that stored them.
 */
export async function bringForward(tx: Db, game: string, table: string, today: string, added: readonly string[], { unfit, moved }: Moving = {}): Promise<void> {
  if (added.length === 0) return;
  const given = await tx<Array<{ day: string; open: boolean }>>`
    SELECT d.day::text AS day, w.state = 'open' AS open FROM harness.day_wish_days d JOIN harness.day_wishes w ON w.id = d.wish_id WHERE d.game = ${game} AND d.day >= ${today}::date`;
  // A day made for a wish that was cancelled since stays where it is, and nothing takes its place.
  const wished = new Set(given.map((g) => g.day));
  const late = given.filter((g) => g.open && added.includes(g.day)).map((g) => g.day).sort();
  if (late.length === 0) return;
  // The same lock as an answer being added or taken out (harness.answer-tester.ts): both hold a day and its notes.
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
  // The days players open now are not locked.
  const stored = new Set((await tx.unsafe<Array<{ day: string }>>(`SELECT day::text AS day FROM public.${table} WHERE day >= $1::date ORDER BY day FOR UPDATE`, [addDays(today, FIRST_MOVE)])).map((r) => r.day));
  const fixed = new Set(await canBeUndone(tx, game, [...stored, ...late]));
  for (const day of fixed) stored.delete(day);
  for (const day of late.filter((d) => !fixed.has(d))) {
    const options = earlierDays(day, today, stored, new Set([...wished].filter((d) => d !== day)));
    const to = options.length ? bestDay(day, options, await unfit?.()) : undefined;
    if (!to) continue;
    await changePlaces(tx, game, table, day, to, moved);
    await tx`UPDATE harness.day_wish_days SET day = ${to}::date WHERE game = ${game} AND day = ${day}::date`;
    wished.delete(day);
    wished.add(to);
  }
}

import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { steadyCache } from '../hq/hq.cache.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { kickOffChecked } from './harness.content-care.js';
import { contentMap, listedGames } from './harness.content-map.js';
import { READINGS_A_DAY } from './harness.days.judge.js';
import { SHELVES, type ShelfKey } from './harness.game-shelves.js';
import { AGAIN_DAYS, CANNOT_READ, homeOf, LIVE, placeKey, REST_HOURS } from './harness.quality.js';
import { READ_PLACES, type ReadPlace } from './harness.quality-rules.js';
import { DAILY_GAMES, notPlayable } from './harness.runway.js';
import { sinceWhen } from './harness.since.js';

// How much of what players get was really read by a checker, game by game: in English, and in the other languages. A
// language is read together with all the others or not at all, so one number says it for all of them.
//   English only    Quality Reader, Day Judge
//   all languages   Question Checker, Kick Off's daily check, the last reader of a Daily Challenge, the language check of a round
// What could not be read or counted is said so: it is never a zero, and never "nothing to read".
// A question changed since the Quality Reader read it still counts as read until its page comes up again.

type Db = typeof sql;
const READ_MS = 15_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const bounded = <T>(read: (tx: Db) => Promise<T>): Promise<T> => withStatementTimeout((tx) => read(tx as unknown as Db), READ_MS);

/** Not on the Play page, so nobody looks after it here. */
const OFF_PLAY: ReadonlySet<string> = new Set(['squad-spin:spins:', 'duels:duel:ultimo', ...['true_false', 'high_low', 'imposter_multi_select', 'football_logic'].map((t) => `daily-challenges:types:${t}`)]);

/** What was counted of one part of a game. `every`: read in all its languages, or null where nobody does that. */
export interface Counted { live: number; english: number; every: number | null; oldest: Date | null; week: number }
export interface ReadRow {
  key: string;
  game: string;
  name: string;
  unit: 'question' | 'day';
  /** Null: could not be counted. */
  live: number | null;
  english: number | null;
  /** Null: nobody reads the other languages here (or it could not be counted). */
  languages: number | null;
  /** The oldest that nobody has read: since when it is in the game, or its day. */
  oldest: string | null;
  /** When the Quality Reader next reads in this game, as things go now. The oldest are part of every such reading. */
  turn: string | null;
  /** When all of it is read, at the pace of the last week. */
  doneBy: string | null;
  /** What keeps it from being read, or empty. */
  why: string;
  bad: boolean;
}
/** `old`: the last count failed, and this is the one before. */
export interface ReadsBoard { at: string; on: boolean; old: boolean; rows: ReadRow[] }

// When an item (`l`) was read in all its languages, on each list where somebody does that. Only what is stored now counts:
// a check of older words, or of words nobody can match with today's, is no check.

/** Both checkers, of the same words. A turn that brought no answer moves `seen_at` and `asked_at` but leaves the old checks, so they have to be of that turn or of after the last change. */
const CHECKED = `
  (SELECT max(c.checked_at) FROM harness.question_watch w JOIN questions q ON q.id = w.question_id JOIN question_payloads qp ON qp.question_id = q.id JOIN content_checks c ON c.game = 'bank' AND c.item_id = l.id
    WHERE w.question_id = l.id::uuid AND w.seen_at >= date_trunc('milliseconds', greatest(q.updated_at, qp.updated_at))
   HAVING count(DISTINCT c.checker) FILTER (WHERE c.checker IN ('codex', 'claude')) = 2 AND count(DISTINCT c.content_hash) = 1
      AND min(c.checked_at) FILTER (WHERE c.checker IN ('codex', 'claude')) >= min(least(w.asked_at, greatest(q.updated_at, qp.updated_at))))`;
const DRAFTED = `
  (SELECT max(d.published_at) FROM harness.type_drafts d JOIN questions q ON q.id = d.question_id JOIN question_payloads qp ON qp.question_id = q.id
    WHERE d.question_id = l.id::uuid AND d.state = 'published' AND d.said ? 'read' AND d.after -> 'prompt' = q.prompt AND d.after -> 'payload' = qp.payload)`;
/** The rounds of a day were all read in their languages. */
const roundsRead = (game: string, day: string) => `
  (SELECT max(j.finished_at) FROM harness.day_rounds r LEFT JOIN harness.jobs j ON j.day_round_id = r.id AND j.kind = 'round_locale_check' AND j.status = 'done'
    WHERE r.game = ${game} AND r.used_on::text = ${day} HAVING count(*) > 0 AND bool_and(j.id IS NOT NULL))`;
const EVERY: Readonly<Partial<Record<ShelfKey, string>>> = {
  bank: CHECKED,
  types: `greatest(${CHECKED}, ${DRAFTED})`,
  partner: `greatest(${CHECKED}, ${DRAFTED})`,
  duel: `(SELECT ${roundsRead('p.game', `split_part(p.day_part, ':', 1)`)} FROM duel_pool p WHERE p.game = split_part(l.id, ':', 1) AND p.item_id = substr(l.id, strpos(l.id, ':') + 1))`,
  // A number taken over from Kick Off was read there, when both still say the same.
  room: `(SELECT max(k.at) FROM room_pool p JOIN room_pool s ON s.game = 'zone_match' AND s.item_id = p.payload -> 'source' ->> 'item' JOIN unnest($3::text[], $4::timestamptz[]) AS k(id, at) ON k.id = s.item_id
           WHERE l.game = 'aproximado' AND p.game = 'aproximado' AND p.item_id = substr(l.id, strpos(l.id, ':') + 1)
             AND p.payload -> 'prompt' = s.payload -> 'prompt' AND p.payload -> 'value' = s.payload -> 'value' AND p.payload -> 'unit' IS NOT DISTINCT FROM s.payload -> 'unit'
             AND coalesce(p.payload -> 'precision', '0') = coalesce(s.payload -> 'precision', '0'))`,
};
/** Where somebody reads the other languages. Elsewhere a share of 0 would look like work not done. */
const reads = (p: ReadPlace): boolean => (p.shelf === 'duel' || p.shelf === 'days' ? ['pistas', 'minuto'].includes(p.group ?? p.game)
  : p.shelf === 'room' ? p.game === 'aproximado' : p.shelf === 'bank' || p.shelf === 'types' || p.shelf === 'partner');

type Sum = { grp: string; live: number; english: number; every: number; oldest: Date | null; week: number };
/** One list kept in a table, by its groups. */
const countList = async (tx: Db, shelf: ShelfKey, game: string) => {
  const every = shelf === 'room' && game !== 'aproximado' ? undefined : EVERY[shelf];
  const kickOff = shelf === 'room' && every ? [...(await kickOffChecked(tx))] : null;
  return tx.unsafe<Sum[]>(`
  WITH said AS MATERIALIZED (
    SELECT l.grp, l.born, r.read_at, ${every ?? 'NULL::timestamptz'} AS every FROM (${LIVE[shelf]!}) l
      LEFT JOIN harness.quality_readings r ON r.game = $1 AND r.shelf = $2 AND r.item_id = l.id AND r.read_at > now() - make_interval(days => ${AGAIN_DAYS})
     WHERE l.game = $1)
  SELECT grp, count(*)::int AS live, count(*) FILTER (WHERE coalesce(read_at, every) IS NOT NULL)::int AS english, count(every)::int AS every,
         min(born) FILTER (WHERE coalesce(read_at, every) IS NULL) AS oldest, count(*) FILTER (WHERE greatest(read_at, every) > now() - interval '7 days')::int AS week
    FROM said GROUP BY 1`, [game, shelf, ...(kickOff ? [kickOff.map(([id]) => id), kickOff.map(([, at]) => at.toISOString())] : [])] as never[]);
};

const shelfCount = (rows: readonly Sum[], p: ReadPlace): Counted => {
  const mine = p.group ? rows.filter((r) => r.grp === p.group) : rows;
  const sum = (of: 'live' | 'english' | 'every' | 'week') => mine.reduce((n, r) => n + r[of], 0);
  const oldest = mine.flatMap((r) => (r.oldest ? [r.oldest.getTime()] : []));
  return { live: sum('live'), english: sum('english'), every: reads(p) ? sum('every') : null, oldest: oldest.length ? new Date(Math.min(...oldest)) : null, week: sum('week') };
};

interface DayRead { day: string; parts: number; read: Date | null; judged: Date | null; every: Date | null }
/** Pure: the days still to come. One is read when the Day Judge passed it as it is stored, or the Quality Reader has read every part of it. */
export function dayCount(rows: readonly DayRead[], parts: number, languages: boolean, now: Date): Counted {
  const at = rows.map((r) => ({ day: r.day, every: r.every, read: r.judged ?? (r.parts >= Math.max(parts, 1) ? r.read : null) ?? r.every }));
  const open = at.filter((r) => !r.read).map((r) => r.day).sort();
  return {
    live: rows.length, english: rows.length - open.length, every: languages ? at.filter((r) => r.every).length : null,
    oldest: open[0] ? new Date(`${open[0]}T00:00:00Z`) : null, week: at.filter((r) => r.read && now.getTime() - r.read.getTime() < 7 * DAY).length,
  };
}

async function countDays(p: ReadPlace, now: Date): Promise<Counted> {
  const today = releaseDay(now);
  const game = homeOf(p.game);
  const table = DAILY_GAMES.find((d) => d.key === p.game)!.table;
  const languages = reads(p);
  // The table's name comes from the fixed list of games.
  const rows = await bounded((tx) => tx.unsafe<DayRead[]>(`
    WITH said AS (SELECT left(item_id, 10) AS day, count(*)::int AS n, max(read_at) AS at FROM harness.quality_readings
                   WHERE game = $2 AND shelf = 'days' AND item_id >= $1::text AND read_at > now() - make_interval(days => ${AGAIN_DAYS}) GROUP BY 1),
         passed AS (SELECT m ->> 'day' AS day, m ->> 'version' AS version, max(r.finished_at) AS at FROM harness.day_readings r CROSS JOIN LATERAL jsonb_array_elements(r.made) AS m
                     WHERE r.game = $2 AND r.status = 'done' AND r.created_at > now() - interval '120 days' AND r.result -> 'stored' ? (m ->> 'day') AND m ->> 'day' >= $1::text GROUP BY 1, 2)
    SELECT d.day::text AS day, coalesce(s.n, 0) AS parts, s.at AS read, j.at AS judged, ${languages ? roundsRead('$2', 'd.day::text') : 'NULL::timestamptz'} AS every
      FROM public.${table} d LEFT JOIN said s ON s.day = d.day::text LEFT JOIN passed j ON j.day = d.day::text AND j.version = d.content_version::text
     WHERE d.day >= $1::date${notPlayable(p.game)} ORDER BY d.day`, [today, game]));
  const parts = p.whole || rows.length === 0 ? 1 : (await contentMap.day(p.game, rows[0]!.day)).sections.filter((s) => s.title).length;
  return dayCount(rows, parts, languages, now);
}

async function countShows(now: Date): Promise<Counted> {
  const today = releaseDay(now);
  const shows = (await SHELVES.show.groups('orshabatoba')).filter((g) => g.key >= today);
  const said = new Map((await bounded((tx) => tx<Array<{ day: string; n: number; at: Date }>>`
    SELECT left(item_id, 10) AS day, count(*)::int AS n, max(read_at) AS at FROM harness.quality_readings WHERE game = 'orshabatoba' AND shelf = 'show' AND item_id >= ${today} AND read_at > now() - make_interval(days => ${AGAIN_DAYS}) GROUP BY 1`)).map((r) => [r.day, r]));
  // Each show has its own number of questions.
  return dayCount(shows.map((g) => { const s = said.get(g.key); const all = !!s && s.n >= g.live; return { day: g.key, parts: all ? 1 : 0, read: all ? s.at : null, judged: null, every: null }; }), 1, false, now);
}

async function countKickOff(): Promise<Counted> {
  return bounded(async (tx) => {
    const checked = await kickOffChecked(tx);
    const rows = await tx.unsafe<Array<{ id: string; born: Date; read_at: Date | null }>>(`
      SELECT l.id, l.born, r.read_at FROM (${LIVE.kickoff!}) l LEFT JOIN harness.quality_readings r ON r.game = 'zone-match' AND r.shelf = 'kickoff' AND r.item_id = l.id AND r.read_at > now() - make_interval(days => ${AGAIN_DAYS})`);
    const week = Date.now() - 7 * DAY;
    const open = rows.filter((r) => !r.read_at && !checked.has(r.id)).map((r) => r.born.getTime());
    return {
      live: rows.length, english: rows.length - open.length, every: rows.filter((r) => checked.has(r.id)).length, oldest: open.length ? new Date(open.reduce((a, b) => Math.min(a, b))) : null,
      week: rows.filter((r) => Math.max(r.read_at?.getTime() ?? 0, checked.get(r.id)?.getTime() ?? 0) > week).length,
    };
  });
}

export interface Pace { on: boolean; perDay: number; asked: ReadonlyMap<string, Date>; cannot: ReadonlyMap<string, Date>; judge: ReadonlyMap<string, { failed: Date | null; full: boolean }>; lastFailed: Date | null }

/** Pure: about when each part of a game is read next: the one that has waited longest first, so many a day, and never twice within its rest. */
export function turns(places: readonly ReadPlace[], pace: Pick<Pace, 'on' | 'perDay' | 'asked'>, now: Date): Map<string, Date> {
  if (!pace.on || pace.perDay < 1) return new Map();
  const at = (p: ReadPlace) => pace.asked.get(placeKey(p))?.getTime() ?? 0;
  return new Map([...places].sort((a, b) => at(a) - at(b)).map((p, i) => [placeKey(p), new Date(Math.max(now.getTime() + ((i + 1) * DAY) / pace.perDay, at(p) + REST_HOURS * HOUR))]));
}

const iso = (d: Date | null | undefined): string | null => d?.toISOString() ?? null;
/** Pure: one part of a game as HQ shows it. `n` null: it could not be counted. */
export function readRow(p: ReadPlace, n: Counted | null, pace: Pace, turn: Date | undefined, now: Date): ReadRow {
  const byDay = p.shelf === 'days' || p.shelf === 'show';
  const base = { key: placeKey(p), game: p.game, name: p.name, unit: byDay ? 'day' as const : 'question' as const };
  const since = pace.cannot.get(base.key);
  const judge = p.shelf === 'days' ? pace.judge.get(p.game) : undefined;
  const left = n ? n.live - n.english : 0;
  const ownChecker = p.shelf === 'kickoff';
  const [why, bad] = !n ? ['Could not be counted', true]
    : since ? ['The Quality Reader cannot open it', true]
    : left === 0 ? ['', false]
    : judge?.failed ? ['The Day Judge’s last reading came to nothing', true]
    : judge?.full ? ['The Day Judge has read all he may today', false]
    : ownChecker ? ['', false]
    : !pace.on ? ['The Quality Reader is switched off', true]
    : pace.lastFailed ? ['The Quality Reader’s last reading came to nothing', true] : ['', false];
  // Not while something keeps it from being read.
  const comes = left > 0 && !since && !ownChecker ? turn : undefined;
  const weeks = n && n.week > 0 ? left / n.week : null;
  // More than ten years says only that nobody reads it.
  const doneBy = left > 0 && weeks !== null && weeks < 520 ? new Date(now.getTime() + weeks * 7 * DAY) : null;
  return { ...base, live: n?.live ?? null, english: n?.english ?? null, languages: n?.every ?? null, oldest: iso(n?.oldest), turn: iso(comes), doneBy: iso(doneBy), why, bad };
}

async function readPace(): Promise<Pace> {
  const [rules] = await sql<Array<{ on: boolean; perDay: number }>>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'quality.on'), false) AS on, coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'quality.per_day'), 0) AS "perDay"`;
  const asked = await sql<Array<{ place: string; at: Date }>>`SELECT input ->> 'place' AS place, max(created_at) AS at FROM harness.jobs WHERE kind = 'quality_read' AND created_at > now() - interval '60 days' GROUP BY 1`;
  const [last] = await sql<Array<{ status: string; at: Date }>>`SELECT status, created_at AS at FROM harness.jobs WHERE kind = 'quality_read' AND status IN ('done', 'failed') ORDER BY created_at DESC LIMIT 1`;
  const judge = await sql<Array<{ game: string; failed: Date | null; full: boolean }>>`
    SELECT game, (array_agg(CASE WHEN status = 'failed' THEN finished_at END ORDER BY created_at DESC) FILTER (WHERE status <> 'reading'))[1] AS failed, count(*) FILTER (WHERE created_at > now() - interval '24 hours') >= ${READINGS_A_DAY} AS full
      FROM harness.day_readings WHERE created_at > now() - interval '14 days' GROUP BY 1`;
  return {
    on: rules?.on ?? false, perDay: rules?.perDay ?? 0, asked: new Map(asked.map((a) => [a.place, a.at])), cannot: await sinceWhen(sql, CANNOT_READ),
    judge: new Map(judge.map((j) => [j.game, j])), lastFailed: last?.status === 'failed' ? last.at : null,
  };
}

const KICK_OFF: ReadPlace = { game: 'zone-match', shelf: 'kickoff', name: 'Kick Off', about: '' };

async function look(now: Date): Promise<Omit<ReadsBoard, 'old'>> {
  const open = new Set(listedGames().map((g) => g.key));
  const read = READ_PLACES.filter((p) => open.has(p.game));
  const places = [KICK_OFF, ...read].filter((p) => open.has(p.game) && !OFF_PLAY.has(placeKey(p)));
  const pace = await readPace();
  const turn = turns(read, pace, now);
  const lists = new Map<string, Promise<Sum[]>>();
  const list = (p: ReadPlace) => {
    const key = `${p.shelf}:${homeOf(p.game)}`;
    if (!lists.has(key)) lists.set(key, bounded((tx) => countList(tx, p.shelf, homeOf(p.game))));
    return lists.get(key)!;
  };
  const rows: ReadRow[] = [];
  // One after another: a page nobody waits for must not take the database's connections.
  for (const p of places) {
    const n = await (p.shelf === 'kickoff' ? countKickOff() : p.shelf === 'days' ? countDays(p, now) : p.shelf === 'show' ? countShows(now) : list(p).then((sums) => shelfCount(sums, p)))
      .catch((error: unknown) => { logger.warn({ err: error, place: placeKey(p) }, 'How much of it was read could not be counted'); return null; });
    // Nothing in the game: nothing to read.
    if (!n || n.live > 0) rows.push(readRow(p, n, pace, turn.get(placeKey(p)), now));
  }
  return { at: now.toISOString(), on: pace.on, rows };
}

const cache = steadyCache<Omit<ReadsBoard, 'old'>>(30 * 60_000, 5 * 60_000);
export const readsBoard = {
  async get(now: Date = new Date()): Promise<ReadsBoard> {
    const { value, old } = await cache.get(() => look(now));
    return { ...value, old };
  },
  /** Tests only. */
  clear: (): void => cache.clear(),
};

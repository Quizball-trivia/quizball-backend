import { randomBytes } from 'node:crypto';
import { sql, withStatementTimeout } from '../../db/index.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { darts501Calendar } from '../darts501-daily/darts501-daily.days.js';
import { gridDailyCalendar } from '../grid-daily/grid-daily.days.js';
import { minutoCalendar } from '../minuto/minuto.days.js';
import { MINUTO_CONTENT_LOCK } from '../minuto/minuto.seed.js';
import { nameChainCalendar } from '../name-chain-daily/name-chain-daily.days.js';
import { pistasCalendar } from '../pistas/pistas.days.js';
import { SUBJECT_GAP_DAYS, subjectOf } from '../darts501/darts501.seed.js';
import { WORDGAMES_CONTENT_LOCK } from '../wordgame-daily/wordgame-daily.seed.js';
import { played } from './harness.days.drawn.js';
import { GRID_DAY_LOCK } from './harness.days.grid.js';
import { firstOpenDay } from './harness.days.remake.js';
import { notPlayable } from './harness.runway.js';
import { BACK_PLAN, changePlaces } from './harness.wishes.days.js';

// A person takes one stored day of a game back. The last stored day comes into its place, so no day is ever empty, and the
// game's own maker fills the place that is free at the end, as it does every day. Where the last day cannot be played
// there, a nearer one is, and the last day takes that one's place. The old day stays, whole, in harness.replaced_days:
// Undo puts it back, and the one that stood in for it moves to the end again.
//
// This is for the games whose days nobody can make again on the spot. The others have harness.days.remake.ts.
// Today, tomorrow and a day somebody played are never touched.

type Db = typeof sql;
interface Calendar { LAST_DAY: string; dayNumber(day: string): number }
interface Form {
  label: string;
  table: string;
  column: string;
  calendar: Calendar;
  /** The locks of its maker and its seed scripts, in their order. */
  locks: ReadonlyArray<readonly [string, string?]>;
  /** HQ wrote it in rounds, which say which day they are in. */
  rounds?: true;
  /** Its rounds are named after their day (2027-01-31-r1): reports and refused answers go by that. */
  named?: true;
  /** Its list of all that was ever shown, by day. What is taken back stays there, so its maker never uses it again. */
  ledger?: { table: string; side: string; key: string };
  /** What a day is about, where the same must not come twice within `days` days: read from its content. */
  apart?: { days: number; about: (content: unknown) => string | null };
}
const GAMES: Readonly<Record<string, Form>> = {
  'grid-daily': { label: 'Daily Tic Tac Toe', table: 'grid_daily_days', column: 'board', calendar: gridDailyCalendar, locks: [[GRID_DAY_LOCK]] },
  darts501: {
    label: 'Darts 501', table: 'darts501_days', column: 'category', calendar: darts501Calendar, locks: [['darts501-content']],
    ledger: { table: 'darts501_ledger', side: 'daily', key: `category_id || ' ' || revision` },
    apart: { days: SUBJECT_GAP_DAYS, about: (c) => subjectOf(String((c as { topicKey?: unknown } | null)?.topicKey ?? '')) },
  },
  minuto: { label: 'What Minute?', table: 'minuto_days', column: 'goals', calendar: minutoCalendar, locks: [['harness_day_build', 'minuto'], [MINUTO_CONTENT_LOCK]], rounds: true, ledger: { table: 'minuto_content_ledger', side: 'day', key: 'id::text' } },
  'name-chain': { label: 'Name Chain', table: 'name_chain_days', column: 'chain', calendar: nameChainCalendar, locks: [[WORDGAMES_CONTENT_LOCK]] },
  pistas: { label: 'Who Am I?', table: 'pistas_days', column: 'rounds', calendar: pistasCalendar, locks: [['harness_day_build', 'pistas']], rounds: true, named: true },
};
export const BACK_GAMES: readonly string[] = Object.keys(GAMES);
const formOf = (game: string): Form => {
  if (!Object.hasOwn(GAMES, game)) throw new NotFoundError('Days of this game are not taken back here.');
  return GAMES[game]!;
};
const TOO_NEAR = 'Too near: today and tomorrow stay as they are.';
const CHANGED = 'This day changed meanwhile. Load the page again.';

const DAY_MS = 86_400_000;
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/** Rows other tables keep under a day's name. They go with a day that is taken back, and come back with it. */
const NOTES = [
  { table: 'harness.quality_readings', id: 'item_id' },
  { table: 'harness.content_marks', id: 'item_id' },
] as const;
interface Kept { from: string; rows: Record<string, unknown[]>; rounds: Array<{ id: string; note: string | null }>; ledger: string[] }

/** Asked under the locks: why the content of this day has to stay where it is. */
async function holds(tx: Db, game: string, day: string): Promise<string | undefined> {
  const [row] = await tx<Array<{ why: string }>>`
    SELECT 'it was given to a wish' AS why FROM harness.day_wish_days WHERE game = ${game} AND day = ${day}::date
    UNION ALL SELECT 'answers were added to it' FROM harness.answer_finds WHERE game IN (${game}, ${game === 'grid-daily' ? 'daily-tic-tac-toe' : game}) AND state IN ('waiting', 'added') AND left(question_id, 10) = ${day} LIMIT 1`;
  return row?.why ?? (await played(tx, game, day));
}

async function locked<T>(game: string, day: string, now: Date | undefined, work: (tx: Db, form: Form) => Promise<T>): Promise<T> {
  const form = formOf(game);
  const near = () => { if (day < firstOpenDay(now ?? new Date())) throw new ConflictError(TOO_NEAR); };
  near();
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`;
    for (const [a, b] of form.locks) await (b === undefined ? tx`SELECT pg_advisory_xact_lock(hashtext(${a}))` : tx`SELECT pg_advisory_xact_lock(hashtext(${a}), hashtext(${b}))`);
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
    // A seed script that a person starts knows none of these locks. Players only read this table.
    await tx.unsafe(`LOCK TABLE public.${form.table} IN SHARE ROW EXCLUSIVE MODE`);
    const out = await work(tx, form);
    // The locks can be waited for past midnight: then all of it is taken back.
    near();
    return out;
  }) as Promise<T>;
}

/** The stored days from `from` on, held until the transaction ends: nobody can start one of them meanwhile. */
const holdDays = async (tx: Db, game: string, { table }: Form, from: string): Promise<Map<string, string>> =>
  new Map((await tx.unsafe<Array<{ day: string; version: string }>>(`SELECT day::text AS day, content_version::text AS version FROM public.${table} WHERE day >= $1::date${notPlayable(game)} ORDER BY day FOR UPDATE`, [from])).map((r) => [r.day, r.version]));

type About = Map<string, string | null>;
/** What each day near these is about, for a game that keeps the same apart. */
async function aboutDays(tx: Db, { table, column, apart }: Form, from: string): Promise<About> {
  if (!apart) return new Map();
  const rows = await tx.unsafe<Array<{ day: string; content: unknown }>>(`SELECT day::text AS day, ${column} AS content FROM public.${table} WHERE day > $1::date - $2::int`, [from, apart.days] as never[]);
  return new Map(rows.map((r) => [r.day, apart.about(r.content)]));
}
/** Pure: whether none of these days stands too near another one about the same. */
export function standApart(about: ReadonlyMap<string, string | null>, changed: readonly string[], days: number): boolean {
  return changed.every((day) => {
    const mine = about.get(day);
    return !mine || [...about].every(([other, its]) => other === day || its !== mine || Math.abs(Date.parse(other) - Date.parse(day)) >= days * DAY_MS);
  });
}

/** What two days hold changes places, with all that is kept under their names. */
async function swap(tx: Db, game: string, { table, column, rounds, named, ledger }: Form, a: string, b: string): Promise<void> {
  await changePlaces(tx, game, table, a, b, async () => {
    if (rounds) await tx`UPDATE harness.day_rounds SET used_on = CASE used_on WHEN ${a}::date THEN ${b}::date ELSE ${a}::date END WHERE game = ${game} AND status = 'used' AND used_on IN (${a}::date, ${b}::date)`;
    if (named) {
      await tx.unsafe(`
        UPDATE public.${table} d SET ${column} = (
          SELECT jsonb_agg(CASE WHEN r.v->>'id' ~ '^\\d{4}-\\d{2}-\\d{2}-' THEN jsonb_set(r.v, '{id}', to_jsonb(d.day::text || substr(r.v->>'id', 11))) ELSE r.v END ORDER BY r.n) FROM jsonb_array_elements(d.${column}) WITH ORDINALITY AS r(v, n))
         WHERE d.day IN ($1::date, $2::date)`, [a, b]);
    }
    if (ledger) await tx.unsafe(`UPDATE public.${ledger.table} SET day = CASE day WHEN $1::date THEN $2::date ELSE $1::date END WHERE side = $3 AND day IN ($1::date, $2::date)`, [a, b, ledger.side]);
  });
}

const event = (tx: Db, message: string) => tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'info', ${message.slice(0, 1000)})`;

export interface BackDay { game: string; day: string; version: string }
export interface BackBoard {
  /** The days that can be taken back, with the version the person looks at. */
  days: Array<{ day: string; version: string }>;
  back: Array<{ day: string; version: string; plan: string; at: string; canUndo: boolean }>;
}
export const daysBack = {
  async board(game: string, now?: Date): Promise<BackBoard> {
    const { table } = formOf(game);
    const open = firstOpenDay(now ?? new Date());
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      const days = await tx.unsafe<BackBoard['days']>(`SELECT day::text AS day, content_version::text AS version FROM public.${table} WHERE day >= $1::date${notPlayable(game)} ORDER BY day`, [open]);
      const back = await tx<Array<{ day: string; version: string; plan: string; at: Date }>>`
        SELECT day::text AS day, new_version::text AS version, plan, replaced_at AS at FROM harness.replaced_days
         WHERE game = ${game} AND starts_with(plan, ${BACK_PLAN}) AND undone_at IS NULL AND day >= ${open}::date ORDER BY id DESC`;
      const live = new Map(days.map((d) => [d.day, d.version]));
      return {
        // The last one has nothing behind it that could take its place.
        days: days.slice(0, -1),
        back: back.map((b) => ({ ...b, at: b.at.toISOString(), canUndo: live.get(b.day) === b.version })),
      };
    }, 5_000);
  },

  /** `from`: the day whose content is played there instead. */
  async take({ game, day, version }: BackDay, by: string, now?: Date): Promise<{ plan: string; from: string }> {
    return locked(game, day, now, async (tx, form) => {
      const stored = await holdDays(tx, game, form, day);
      if (stored.get(day) !== version) throw new ConflictError(CHANGED);
      const held = await holds(tx, game, day);
      if (held) throw new ConflictError(`This day stays: ${held}.`);
      const later = [...stored.keys()].filter((d) => d > day).sort().reverse();
      const last = later[0];
      if (!last) throw new ConflictError('No later day can take its place yet. Try again when more days are stored.');
      const [being] = await tx.unsafe(`SELECT 1 FROM public.${form.table} WHERE day > $1::date LIMIT 1`, [last]);
      if (being) throw new ConflictError('New days of this game are being stored right now. Try again in a few minutes.');
      const lastHeld = await holds(tx, game, last);
      if (lastHeld) throw new ConflictError(`Nothing can take its place now: the last stored day (${last}) has to stay where it is, because ${lastHeld}.`);
      const about = await aboutDays(tx, form, day);
      const fits = (by: string) => {
        if (!form.apart) return true;
        const then: About = new Map(about).set(day, about.get(by) ?? null);
        if (by !== last) then.set(by, about.get(last) ?? null);
        then.delete(last);
        return standApart(then, by === last ? [day] : [day, by], form.apart.days);
      };
      let standIn: string | undefined;
      for (const d of later) if (fits(d) && (d === last || !(await holds(tx, game, d)))) { standIn = d; break; }
      if (!standIn) throw new ConflictError('No later day can take its place: each is too near another one about the same. Try again when more days are stored.');
      const newVersion = stored.get(standIn)!;
      await swap(tx, game, form, day, standIn);
      // The old day leaves from the end, so no day before it is empty.
      if (standIn !== last) await swap(tx, game, form, standIn, last);
      const from = last;
      const kept: Kept = { from, rows: {}, rounds: [], ledger: [] };
      if (form.rounds) {
        kept.rounds = [...await tx<Kept['rounds']>`SELECT id::text AS id, note FROM harness.day_rounds WHERE game = ${game} AND status = 'used' AND used_on = ${from}::date ORDER BY number`];
        await tx`UPDATE harness.day_rounds SET status = 'dropped', used_on = NULL, note = ${`Its day (${day}) was taken back by ${by}`.slice(0, 1000)}, updated_at = now() WHERE id = ANY(${tx.array(kept.rounds.map((r) => r.id))}::uuid[])`;
      }
      if (form.ledger) kept.ledger = (await tx.unsafe<Array<{ key: string }>>(`SELECT ${form.ledger.key} AS key FROM public.${form.ledger.table} WHERE side = $1 AND day = $2::date`, [form.ledger.side, from])).map((r) => r.key);
      const plan = `${BACK_PLAN}${game}-${day}-${randomBytes(4).toString('hex')}`;
      // The rows go through the database's own text: a date read here would lose its last digits.
      const parts: string[] = [];
      for (const { table, id } of NOTES) {
        const [r] = await tx.unsafe<Array<{ rows: string }>>(`WITH gone AS (DELETE FROM ${table} WHERE game = $1 AND shelf = 'days' AND left(${id}, 10) = $2 RETURNING *) SELECT coalesce(jsonb_agg(to_jsonb(gone.*)), '[]')::text AS rows FROM gone`, [game, from]);
        parts.push(`${JSON.stringify(table)}: ${r!.rows}`);
      }
      const text = JSON.stringify(kept).replace('"rows":{}', () => `"rows":{${parts.join(', ')}}`);
      await tx.unsafe(`
        INSERT INTO harness.replaced_days (game, day, number, content_version, content, kept, new_version, plan)
        SELECT $1, $2::date, $3, content_version, ${form.column}, $4::text::jsonb, $5::bigint, $6 FROM public.${form.table} WHERE day = $7::date`, [game, day, form.calendar.dayNumber(day), text, newVersion, plan, from] as never[]);
      await tx.unsafe(`DELETE FROM public.${form.table} WHERE day = $1::date`, [from]);
      await event(tx, `${form.label}: the day of ${day} was taken back by ${by}. What was stored for ${standIn} is played instead; plan ${plan}`);
      return { plan, from: standIn };
    });
  },

  /** `to`: where what stood in for it goes. */
  async undo({ game, day, version, plan }: BackDay & { plan: string }, by: string, now?: Date): Promise<{ undone: boolean; to: string }> {
    return locked(game, day, now, async (tx, form) => {
      const [old] = await tx<Array<{ id: string; version: string; at: string; content: { boardId?: string; checksum?: string }; kept: Kept }>>`
        SELECT id::text AS id, content_version::text AS version, replaced_at::text AS at, content, kept FROM harness.replaced_days
         WHERE game = ${game} AND day = ${day}::date AND plan = ${plan} AND starts_with(plan, ${BACK_PLAN}) AND new_version = ${version}::bigint AND undone_at IS NULL FOR UPDATE`;
      if (!old) throw new ConflictError('There is nothing to undo. Load the page again.');
      const stored = await holdDays(tx, game, form, day);
      if (stored.get(day) !== version) throw new ConflictError(CHANGED);
      const held = await holds(tx, game, day);
      if (held) throw new ConflictError(`This day stays: ${held}.`);
      const taken = new Set((await tx.unsafe<Array<{ day: string }>>(`SELECT day::text AS day FROM public.${form.table} WHERE day >= $1::date`, [day])).map((r) => r.day));
      let to = nextDay(day);
      while (taken.has(to)) to = nextDay(to);
      if (to > form.calendar.LAST_DAY) throw new ConflictError('The calendar is full to its end, so the day that stands there now has nowhere to go.');
      if (form.apart) {
        const about = await aboutDays(tx, form, day);
        about.set(to, about.get(day) ?? null).set(day, form.apart.about(old.content));
        if (!standApart(about, [day, to], form.apart.days)) throw new ConflictError('Undo does not fit now: the same club or nation would come twice within three weeks. Nothing was changed.');
      }
      // Online play may deal a board again once no day names it, and its answers were on the screen there.
      if (game === 'grid-daily') {
        const [dealt] = await tx`
          SELECT 1 FROM football_grid_matches m
           WHERE m.created_at >= ${old.at}::text::timestamptz AND m.board_id IN (
             SELECT b.id FROM football_grid_boards b WHERE b.id::text = ${old.content.boardId ?? null}::text OR b.canonical_checksum = ${old.content.checksum ?? null}::text) LIMIT 1`;
        if (dealt) throw new ConflictError('This board was played online since it was taken back, so it does not come back as a day.');
      }
      await tx.unsafe(`INSERT INTO public.${form.table} (day, number, content_version, ${form.column}) SELECT $1::date, $2, content_version, content FROM harness.replaced_days WHERE id = $3`, [to, form.calendar.dayNumber(to), old.id] as never[]);
      const { from, rounds, ledger } = old.kept;
      for (const { table } of NOTES) await tx.unsafe(`INSERT INTO ${table} SELECT x.* FROM harness.replaced_days r, jsonb_populate_recordset(NULL::${table}, replace((r.kept->'rows'->'${table}')::text, $2, $3)::jsonb) AS x WHERE r.id = $1 ON CONFLICT DO NOTHING`, [old.id, from, to]);
      for (const r of rounds) await tx`UPDATE harness.day_rounds SET status = 'used', used_on = ${to}::date, note = ${r.note}, updated_at = now() WHERE id = ${r.id}::uuid AND game = ${game} AND status = 'dropped'`;
      if (form.ledger && ledger.length) await tx.unsafe(`UPDATE public.${form.ledger.table} SET day = $1::date WHERE side = $2 AND ${form.ledger.key} = ANY($3::text[])`, [to, form.ledger.side, tx.array(ledger)] as never[]);
      await swap(tx, game, form, day, to);
      await tx`UPDATE harness.replaced_days SET undone_at = now() WHERE id = ${old.id}::bigint`;
      await event(tx, `${form.label}: the day of ${day} is back as it was, by ${by}. What stood in for it is stored for ${to} now; plan ${plan}`);
      return { undone: true, to };
    });
  },
};

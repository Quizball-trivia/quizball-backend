import { z } from 'zod';
import { BadRequestError } from '../../core/errors.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';

// The door for the football database's own machine. The game server has no match records: how many games a man played for a
// club stands only there. Every night its check (fact-verify) holds the stored boards against them, and says here which day
// is wrong, and why. A word counts for the very version of the day that was read: a day changed since needs a new one.
//
// harness.days.hurt.ts shows what is said here beside the other old mistakes, and harness.days.darts.ts puts a Darts board right.

type Db = typeof sql;
/** Stored boards of numbers. `table` is where the day stands. */
const TABLES = { darts501: 'darts501_days', tenable: 'tenable_days' } as const;
export type FactGame = keyof typeof TABLES;
export const isFactGame = (game: string): game is FactGame => Object.hasOwn(TABLES, game);

const name = z.string().trim().min(1).max(120);
const who = { eid: z.string().min(1).max(64), name, /** The families of sources that agree on it, each once: two copies of one source are one. */ by: z.array(z.string().trim().min(1).max(40)).min(1).max(8).refine((b) => new Set(b.map((x) => x.toLowerCase())).size === b.length, 'A family is named twice'), why: z.string().trim().max(200).default('') };
const figure = z.number().finite().min(0).max(1_000_000);
/**
 * figure: another number is right. missing: he belongs on the board and is not there. gone: he has a number and should have none.
 * mixed: his number is two men's put together; `is`: the right man's own, or null when it is not known.
 */
export const faultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('figure'), ...who, has: figure, is: figure }).strict(),
  z.object({ kind: z.literal('missing'), ...who, is: figure }).strict(),
  z.object({ kind: z.literal('gone'), ...who, has: figure }).strict(),
  z.object({ kind: z.literal('mixed'), ...who, has: figure, is: figure.nullable() }).strict(),
]);
export type FactFault = z.infer<typeof faultSchema>;

const count = z.number().int().min(0).max(100_000);
const daySchema = z.object({
  day: z.string().date(),
  /** `content_version` of the day as it was read, as text. */
  version: z.string().regex(/^\d{1,12}$/),
  /** Numbers of the board held against the records, and those nothing sure can be said about. */
  checked: count, unsure: count,
  /** Only what is proved. A clean board has none: that clears what was said before. */
  wrong: z.array(faultSchema).max(200),
}).strict()
  .refine((d) => new Set(d.wrong.map((w) => w.eid)).size === d.wrong.length, 'A footballer is named twice')
  .refine((d) => d.wrong.every((w) => w.kind !== 'figure' || w.has !== w.is), 'A figure that is wrong and right at once');
export const factDaysSchema = z.object({
  game: z.enum(Object.keys(TABLES) as [FactGame, ...FactGame[]]),
  /** When the boards were read from the game. */
  readAt: z.string().datetime({ offset: true }),
  days: z.array(daySchema).min(1).max(200).refine((d) => new Set(d.map((x) => x.day)).size === d.length, 'A day is named twice'),
}).strict();
export type FactDays = z.infer<typeof factDaysSchema>;

const KEEP_DAYS = 30;
/** After this long without a word the board counts as not looked at: the records moved on. What was wrong is still shown, but nothing is changed by it. */
const FRESH_HOURS = 72;
const CLOCKS_APART_MS = 10 * 60_000;

export const factDays = {
  /**
   * `kept`: days whose word is the one said here, now or already (the same word may be sent twice). `changed`: days that are
   * not stored any more as they were read; the next night reads them anew. `ignored`: days with another word that was read later, or at the very same time.
   */
  async receive({ game, readAt, days }: FactDays, now: Date = new Date()): Promise<{ kept: number; changed: string[]; ignored: string[] }> {
    if (Date.parse(readAt) > now.getTime() + CLOCKS_APART_MS) throw new BadRequestError('readAt is still to come');
    return await sql.begin(async (t: TransactionSql) => {
      const tx = t as unknown as Db;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '15s'`;
      const live = new Map((await tx.unsafe<Array<{ day: string; version: string }>>(`SELECT day::text AS day, content_version::text AS version FROM public.${TABLES[game]} WHERE day = ANY($1::date[])`, [days.map((d) => d.day)])).map((r) => [r.day, r.version]));
      const mine = days.filter((d) => live.get(d.day) === d.version);
      await tx`
        INSERT INTO harness.fact_days AS f (game, day, version, checked, unsure, wrong, read_at)
        SELECT ${game}, x.day, x.version, x.checked, x.unsure, x.wrong, ${readAt}::text::timestamptz
          FROM jsonb_to_recordset(${tx.json(mine as never)}::jsonb) AS x(day date, version bigint, checked int, unsure int, wrong jsonb)
        ON CONFLICT (game, day, version) DO UPDATE SET checked = excluded.checked, unsure = excluded.unsure, wrong = excluded.wrong, read_at = excluded.read_at, said_at = now()
          WHERE f.read_at < excluded.read_at`;
      const said = new Set((await tx<Array<{ day: string }>>`
        SELECT f.day::text AS day FROM harness.fact_days f JOIN jsonb_to_recordset(${tx.json(mine as never)}::jsonb) AS x(day date, version bigint, checked int, unsure int, wrong jsonb)
            ON f.day = x.day AND f.version = x.version AND f.checked = x.checked AND f.unsure = x.unsure AND f.wrong = x.wrong
         WHERE f.game = ${game} AND f.read_at = ${readAt}::text::timestamptz`).map((r) => r.day));
      await tx`DELETE FROM harness.fact_days WHERE day < ${now.toISOString().slice(0, 10)}::date - ${KEEP_DAYS}::int`;
      return { kept: said.size, changed: days.filter((d) => !mine.includes(d)).map((d) => d.day), ignored: mine.filter((d) => !said.has(d.day)).map((d) => d.day) };
    }) as { kept: number; changed: string[]; ignored: string[] };
  },
};

/** `fresh`: said lately enough to count as looked at. `row`: this very word; one that comes later is another, also when it says the same. */
export interface Said { checked: number; unsure: number; wrong: FactFault[]; fresh: boolean; row: string }
/** What the machine said of these stored days, by day. A day without a word of it, in this version, is not there. `held`: its word stays as it is until the transaction ends. */
export async function saidOf(tx: Db, game: FactGame, rows: ReadonlyArray<{ day: string; version?: string }>, now: Date = new Date(), held = false): Promise<Map<string, Said>> {
  const asked = rows.filter((r) => r.version !== undefined);
  if (asked.length === 0) return new Map();
  const found = await tx<Array<{ day: string; checked: number; unsure: number; wrong: unknown; read_at: Date; row: string }>>`
    SELECT f.day::text AS day, f.checked, f.unsure, f.wrong, f.read_at,
           md5(concat_ws('|', f.version, f.checked, f.unsure, f.wrong::text, extract(epoch FROM f.read_at), extract(epoch FROM f.said_at))) AS row FROM harness.fact_days f
      JOIN unnest(${tx.array(asked.map((r) => r.day))}::text[], ${tx.array(asked.map((r) => r.version!))}::text[]) AS x(day, version) ON f.day = x.day::date AND f.version = x.version::bigint
     WHERE f.game = ${game} ORDER BY f.day ${held ? tx`FOR SHARE OF f` : tx``}`;
  return new Map(found.map((r) => [r.day, {
    checked: r.checked, unsure: r.unsure, wrong: z.array(faultSchema).parse(r.wrong), fresh: now.getTime() - r.read_at.getTime() < FRESH_HOURS * 3_600_000, row: r.row,
  }]));
}

/** The check runs once a night: one night and two hours of slack, and ten minutes for two clocks. */
const SILENT_MS = 26 * 3_600_000 + CLOCKS_APART_MS;
/** `lastRead`: when the newest reading was made. `unread`: coming days, unchanged for as long as the slack, without a reading that young. */
export interface FactSilence { lastRead: Date | null; old: boolean; unread: number }
/**
 * Whether the nightly check of Darts 501 has gone quiet; null when it has not, or no day is coming. A reading that held no number
 * against anything does not count. Top 10's check reads only some lists, so it is not asked of it.
 */
export async function dartsSilence(tx: Db, now: Date): Promise<FactSilence | null> {
  const since = new Date(now.getTime() - SILENT_MS);
  const [r] = await tx<Array<{ lastRead: Date | null; coming: number; unread: number }>>`
    SELECT (SELECT max(read_at) FROM harness.fact_days WHERE game = 'darts501' AND checked > 0) AS "lastRead", count(*)::int AS coming,
           -- A day added or made again since is read by the next run.
           count(*) FILTER (WHERE d.updated_at < ${since} AND NOT EXISTS (SELECT 1 FROM harness.fact_days f
             WHERE f.game = 'darts501' AND f.day = d.day AND f.version = d.content_version AND f.checked > 0 AND f.read_at >= ${since}))::int AS unread
      FROM public.darts501_days d WHERE d.day > ${releaseDay(now)}::date`;
  const old = !r!.lastRead || r!.lastRead < since;
  return r!.coming > 0 && (old || r!.unread > 0) ? { lastRead: r!.lastRead, old, unread: r!.unread } : null;
}

/** Pure: a mistake as a person reads it. */
export function faultWords(f: FactFault): string {
  const by = `(${f.by.join(', ')})`;
  const why = f.why ? ` ${f.why}` : '';
  if (f.kind === 'figure') return `${f.name}: the board has ${f.has}, the football database has ${f.is} ${by}${why}`;
  if (f.kind === 'missing') return `${f.name} is missing: the football database has ${f.is} for this board ${by}${why}`;
  if (f.kind === 'gone') return `${f.name}: the board has ${f.has}, and by the football database this footballer does not belong on it ${by}${why}`;
  return `${f.name}: ${f.has} is the number of two men put together${f.is === null ? '' : `, the right man has ${f.is}`} ${by}${why}`;
}

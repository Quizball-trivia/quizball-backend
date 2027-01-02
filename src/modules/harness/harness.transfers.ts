import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';
import { boundedAll } from '../hq/hq.concurrency.js';

// HQ → Content → Transfers: every footballer who joined a club this season, and whether our games count him there
// already. The Transfer Watcher sends the whole season every day in parts; the last part takes away what it no longer names.

const id = z.string().regex(/^[a-z0-9:_-]{3,80}$/);
const league = z.string().regex(/^[a-z0-9-]{2,60}$/);
/**
 * counted: the games accept him for the club and its league · missing: he has played there and a game still refuses it ·
 * waits: no match for the club yet, so a refusal is right · unsure: we cannot see whether he has played ·
 * unknown: he is not in our football database.
 */
const state = z.enum(['counted', 'missing', 'waits', 'unsure', 'unknown']);
export type TransferState = z.infer<typeof state>;
const name = z.string().trim().min(1).max(120);

const season = z.number().int().min(2020).max(2100);
const once = <T>(key: (row: T) => string) => (rows: T[]) => new Set(rows.map(key)).size === rows.length;
export const transfersReportSchema = z.object({
  season,
  /** The same for all parts of one report. */
  sentAt: z.string().datetime().refine((at) => Date.parse(at) < Date.now() + 5 * 60_000, 'This report is from the future: later ones would be taken for old'),
  /** The last part: what this report did not name leaves HQ. */
  last: z.boolean(),
  moves: z.array(z.object({
    id, name, from: z.string().trim().max(120).default(''), to: name, league: league.nullable(), kind: z.enum(['move', 'loan']), day: z.string().date().nullable(),
    /** moved: the day of the move itself · news: only the day of the story the list cites, often some days off · null: the sender cannot tell · left out: it says nothing, what we know of the same day stays. */
    dayKind: z.enum(['moved', 'news']).nullable().optional(),
    /** Year of birth: tells the readers of the Transfer Scout which of two men with one name is meant. */
    born: z.number().int().min(1950).max(2030).nullable().default(null), games: z.number().int().min(0).max(200), state, lacks: z.array(z.string().trim().min(1).max(120)).max(12).default([]),
  }).strict()).min(1).max(500).refine(once((m) => m.id), 'A move is sent twice'),
  /** What became of the Transfer Scout's news: the line of this season that is his, or why it is nobody's. */
  news: z.array(z.object({ news: z.string().uuid(), id: id.optional(), why: z.string().trim().max(200).optional() }).strict()).max(3000).default([]),
}).strict();
export type TransfersReport = z.infer<typeof transfersReportSchema>;
export const transfersQuerySchema = z.object({ league: league.optional(), state: state.optional(), q: z.string().trim().min(2).max(60).optional() });
export type TransfersQuery = z.infer<typeof transfersQuerySchema>;

export interface Transfer {
  id: string; name: string; from: string; to: string; league: string | null; kind: 'move' | 'loan'; day: string | null; dayKind: 'moved' | 'news' | null; games: number; state: TransferState; lacks: string[];
  firstSeen: string; countedAt: string | null;
}
export type TransferCounts = Record<TransferState, number>;
export interface TransferLeague extends TransferCounts { league: string | null; moves: number }
export interface TransfersView { season: number | null; at: string | null; total: TransferCounts & { moves: number; /** Since yesterday. */ newMoves: number; newlyCounted: number }; leagues: TransferLeague[]; moves: Transfer[] }

const SHOWN = 300;
const NONE: TransferCounts = { counted: 0, missing: 0, waits: 0, unsure: 0, unknown: 0 };
/** Pure: the counted rows as one line a league, the ones we ask for first and the fullest of them on top. */
export function leaguesOf(rows: ReadonlyArray<{ league: string | null; state: TransferState; n: number }>): TransferLeague[] {
  const by = new Map<string | null, TransferLeague>();
  for (const r of rows) {
    const had = by.get(r.league) ?? { league: r.league, moves: 0, ...NONE };
    by.set(r.league, { ...had, moves: had.moves + r.n, [r.state]: had[r.state] + r.n });
  }
  return [...by.values()].sort((a, b) => Number(a.league === null) - Number(b.league === null) || b.moves - a.moves);
}

export const transfers = {
  async receive(report: TransfersReport): Promise<{ written: number; gone: number }> {
    return sql.begin(async (t: TransactionSql) => {
      const tx = t as unknown as typeof sql;
      const silent = report.moves.filter((m) => m.dayKind === undefined).map((m) => m.id);
      // An older report that arrives late changes nothing.
      const written = await tx<Array<{ id: string }>>`
        INSERT INTO harness.transfers AS f (season, id, name, from_club, to_club, league, kind, day, day_kind, born, games, state, lacks, counted_at, sent_at)
        SELECT ${report.season}, m.id, m.name, m."from", m."to", m.league, m.kind, m.day, CASE WHEN m.day IS NOT NULL THEN m."dayKind" END, m.born, m.games, m.state, m.lacks, CASE WHEN m.state = 'counted' THEN now() END, ${report.sentAt}::timestamptz
          FROM jsonb_to_recordset(${tx.json(report.moves as never)}) AS m(id text, name text, "from" text, "to" text, league text, kind text, day date, "dayKind" text, born int, games int, state text, lacks text[])
        ON CONFLICT (season, id) DO UPDATE SET name = excluded.name, from_club = excluded.from_club, to_club = excluded.to_club, league = excluded.league, kind = excluded.kind,
          day = excluded.day, day_kind = CASE WHEN f.day = excluded.day AND f.id = ANY(${silent}::text[]) THEN f.day_kind ELSE excluded.day_kind END, born = excluded.born, games = excluded.games, state = excluded.state, lacks = excluded.lacks, sent_at = excluded.sent_at,
          counted_at = CASE WHEN excluded.state = 'counted' THEN coalesce(f.counted_at, now()) END
        WHERE f.sent_at <= excluded.sent_at RETURNING id`;
      const gone = report.last ? await tx<Array<{ id: string }>>`DELETE FROM harness.transfers WHERE season = ${report.season} AND sent_at < ${report.sentAt}::timestamptz RETURNING id` : [];
      return { written: written.length, gone: gone.length };
    });
  },

  /** The newest season: totals, one line a league, and the moves asked for, the newest first. */
  async view(query: TransfersQuery): Promise<TransfersView> {
    const [newest] = await sql<Array<{ season: number | null; at: Date | null }>>`SELECT max(season) AS season, max(sent_at) AS at FROM harness.transfers WHERE season = (SELECT max(season) FROM harness.transfers)`;
    if (!newest?.season) return { season: null, at: null, total: { ...NONE, moves: 0, newMoves: 0, newlyCounted: 0 }, leagues: [], moves: [] };
    const { season: s } = newest;
    const [counts, fresh, moves] = await boundedAll([
      () => sql<Array<{ league: string | null; state: TransferState; n: number }>>`SELECT league, state, count(*)::int AS n FROM harness.transfers WHERE season = ${s} GROUP BY 1, 2`,
      // The first report of a season brings all its moves at once: they are not news.
      () => sql<Array<{ moves: number; counted: number }>>`
        SELECT count(*) FILTER (WHERE first_seen > greatest(now() - interval '24 hours', b.start + interval '1 hour'))::int AS moves, count(*) FILTER (WHERE counted_at > greatest(now() - interval '24 hours', b.start + interval '1 hour'))::int AS counted
          FROM harness.transfers, (SELECT min(first_seen) AS start FROM harness.transfers WHERE season = ${s}) b WHERE season = ${s}`,
      () => sql<Array<Omit<Transfer, 'firstSeen' | 'countedAt'> & { first_seen: Date; counted_at: Date | null }>>`
        SELECT id, name, from_club AS "from", to_club AS "to", league, kind, day::text AS day, day_kind AS "dayKind", games, state, lacks, first_seen, counted_at FROM harness.transfers
         WHERE season = ${s} ${query.league ? sql`AND league = ${query.league}` : sql``} ${query.state ? sql`AND state = ${query.state}` : sql``}
               ${query.q ? sql`AND strpos(lower(name || ' ' || to_club || ' ' || from_club), lower(${query.q})) > 0` : sql``}
         ORDER BY day DESC NULLS LAST, name, id LIMIT ${SHOWN}`,
    ], 2);
    const leagues = leaguesOf(counts);
    const sum = (k: keyof TransferCounts | 'moves') => leagues.reduce((t, l) => t + l[k], 0);
    return {
      season: s, at: newest.at!.toISOString(), leagues,
      total: { counted: sum('counted'), missing: sum('missing'), waits: sum('waits'), unsure: sum('unsure'), unknown: sum('unknown'), moves: sum('moves'), newMoves: fresh[0]?.moves ?? 0, newlyCounted: fresh[0]?.counted ?? 0 },
      moves: moves.map(({ first_seen, counted_at, ...m }) => ({ ...m, firstSeen: first_seen.toISOString(), countedAt: counted_at?.toISOString() ?? null })),
    };
  },
};

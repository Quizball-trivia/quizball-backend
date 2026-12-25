import type { TransactionSql } from 'postgres';
import { deleteJsonCacheKeys, getOrLoadJson } from '../../../core/json-cache.js';
import { logger } from '../../../core/logger.js';
import { sql } from '../../../db/index.js';
import type { PublicAuction2Seat } from './auction2.public.js';

/**
 * A member's ranked Auction record: what he has won, how good his squads are, and the best one he has ever built.
 * Read from the finished matches themselves. Ranked only: a friendly table's host can hand out half a billion each.
 */
export interface Auction2Record {
  played: number;
  wins: number;
  /** Reached the final (first or second). */
  finals: number;
  /** The average rating of the squads he finished with, to one decimal. */
  averageRating: number | null;
  best: {
    matchId: string;
    rating: number;
    place: number;
    playedAt: string;
    pack: { slug: string; title: Record<string, string> } | null;
    /** His seat as the match ended with it: the formation, the eleven with their ratings and prices, and the manager. */
    seat: Pick<PublicAuction2Seat, 'formation' | 'required' | 'squad' | 'paid' | 'manager'>;
  } | null;
}

/** Short: another replica may have read the record just before a match was saved, and kept it. */
const TTL_SEC = 10 * 60;
const keyOf = (userId: string) => `auction2:record:v1:${userId}`;

interface TotalsRow { played: number; wins: number; finals: number; average: string | number | null; best_id: string | null; best_rating: string | number | null; best_place: number | null }
interface BestRow { at: Date; category: { slug?: string; title?: Record<string, string> } | null; seat: PublicAuction2Seat | null }

async function load(userId: string): Promise<Auction2Record> {
  return (await sql.begin('READ ONLY', async (raw: TransactionSql) => {
    const tx = raw as unknown as typeof sql;
    await tx.unsafe('SET LOCAL statement_timeout = 6000');
    const [totals] = await tx<TotalsRow[]>`
      WITH mine AS (
        SELECT m.id, m.ended_at, (r->>'rank')::int AS place, (r->>'teamOverall')::numeric AS rating
        FROM match_players mp JOIN matches m ON m.id = mp.match_id
        CROSS JOIN LATERAL (
          SELECT e AS r FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.state_payload->'rankings') = 'array' THEN m.state_payload->'rankings' ELSE '[]'::jsonb END) e
          WHERE e->>'userId' = mp.user_id::text LIMIT 1
        ) own
        WHERE mp.user_id = ${userId} AND m.mode = 'auction' AND m.status = 'completed' AND NOT m.is_dev
          AND m.state_payload->>'auctionVersion' = '2' AND m.state_payload->>'origin' = 'queue' AND own.r->>'forfeited' IS DISTINCT FROM 'true'
      )
      SELECT count(*)::int AS played, count(*) FILTER (WHERE place = 1)::int AS wins, count(*) FILTER (WHERE place <= 2)::int AS finals,
        round(avg(rating), 1) AS average,
        (array_agg(id::text ORDER BY rating DESC NULLS LAST, place, ended_at))[1] AS best_id,
        (array_agg(rating ORDER BY rating DESC NULLS LAST, place, ended_at))[1] AS best_rating,
        (array_agg(place ORDER BY rating DESC NULLS LAST, place, ended_at))[1] AS best_place
      FROM mine`;
    const record: Auction2Record = {
      played: totals?.played ?? 0, wins: totals?.wins ?? 0, finals: totals?.finals ?? 0,
      averageRating: totals?.average == null ? null : Number(totals.average), best: null,
    };
    if (!totals?.best_id || totals.best_rating == null) return record;
    const [best] = await tx<BestRow[]>`
      SELECT m.ended_at AS at, m.state_payload->'category' AS category,
        (SELECT s FROM jsonb_array_elements(m.state_payload->'seats') s WHERE s->>'userId' = ${userId} LIMIT 1) AS seat
      FROM matches m WHERE m.id = ${totals.best_id}`;
    if (!best?.seat?.squad) return record;
    const { formation, required, squad, paid, manager } = best.seat;
    return {
      ...record,
      best: {
        matchId: totals.best_id, rating: Math.round(Number(totals.best_rating) * 10) / 10, place: totals.best_place ?? 0,
        playedAt: new Date(best.at).toISOString(),
        pack: best.category?.slug ? { slug: best.category.slug, title: best.category.title ?? {} } : null,
        seat: { formation, required, squad, paid, manager },
      },
    };
  })) as Auction2Record;
}

export const auction2RecordService = {
  get: (userId: string): Promise<Auction2Record> => getOrLoadJson(keyOf(userId), TTL_SEC, () => load(userId)),
  /** A ranked match has been saved: its players' records are read again. */
  async forget(userIds: readonly string[]): Promise<void> {
    await deleteJsonCacheKeys(userIds.map(keyOf)).catch((error) => logger.warn({ err: error }, 'Auction records could not be refreshed'));
  },
};

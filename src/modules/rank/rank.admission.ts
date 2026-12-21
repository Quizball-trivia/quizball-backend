import type { TransactionSql } from '../../db/index.js';
import { db } from './rank.db.js';
import { eloScaleOf, FORMULA_VERSION, PLACEMENT_GAMES, REPEAT_FACTOR, REPEAT_FROM_MEETING, stakesFor, START_MMR } from './rank.formula.js';
import { rankRepo } from './rank.repo.js';
import type { AdmittedSeat, RatedSource } from './rank.types.js';

const OPEN_PLACEMENTS = (ids: readonly string[], gameKey: string, seasonId: number, except: string | null, q: TransactionSql) => db(q)`
  SELECT count(*) FROM rated_admissions a
  LEFT JOIN rated_outcomes o ON o.source = a.source AND o.match_id = a.match_id
  WHERE a.seat_user_ids && ${[...ids]}::uuid[] AND a.game_key = ${gameKey} AND a.season_id = ${seasonId}
    AND a.match_id IS DISTINCT FROM ${except}::uuid
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(a.seats) s WHERE s->>'userId' = ANY(${[...ids]}::text[]) AND (s->>'unrated')::boolean)
    AND ((o.match_id IS NULL AND a.created_at > now() - interval '3 hours')
      OR (o.settled_at IS NULL AND o.outcome->>'kind' <> 'no_contest'))`;

/**
 * Placement games played: settled ones and ones not settled yet (still playing, or finished and waiting for their
 * settlement), under every id the person had (a guest they signed up from), read in one snapshot.
 */
async function placementPlayed(tx: TransactionSql, ids: readonly string[], gameKey: string, seasonId: number): Promise<number> {
  const [row] = await db(tx)<Array<{ n: number }>>`
    SELECT (COALESCE((SELECT placement_played FROM game_ratings WHERE subject_id = ${ids[0]} AND game_key = ${gameKey} AND season_id = ${seasonId}), 0)
      + (${OPEN_PLACEMENTS(ids, gameKey, seasonId, null, tx)}))::int AS n`;
  return row?.n ?? 0;
}

/**
 * Where a person's placement stands now, in one snapshot: games settled (on the rating `ids[0]` owns) with its Elo, and
 * their other placement games not settled yet (`except`: the match asked about).
 */
export async function placementProgress(q: TransactionSql, ids: readonly string[], gameKey: string, seasonId: number, except: string): Promise<{ settled: number; open: number; rp: number | null }> {
  const [row] = await db(q)<Array<{ settled: number; open: number; rp: number | null }>>`
    SELECT COALESCE(g.placement_played, 0)::int AS settled, g.rp, (${OPEN_PLACEMENTS(ids, gameKey, seasonId, except, q)})::int AS open
    FROM (SELECT 1) one
    LEFT JOIN game_ratings g ON g.subject_id = ${ids[0]} AND g.game_key = ${gameKey} AND g.season_id = ${seasonId}`;
  return { settled: row?.settled ?? 0, open: row?.open ?? 0, rp: row?.rp ?? null };
}

/**
 * Fixes what the match is worth to every seat (`stakes`, one value per finishing place), from everybody's Elo as the
 * table forms. Callers pass who sits where; a computer seat brings its own `mmr`.
 */
export async function pinStakes(tx: TransactionSql, gameKey: string, seasonId: number, table: ReadonlyArray<Omit<AdmittedSeat, 'mmr' | 'stakes' | 'repeat'> & { mmr?: number }>): Promise<AdmittedSeat[]> {
  const seats: Array<AdmittedSeat & { played: number; settled: number }> = [];
  for (const seat of table) {
    const rating = seat.ephemeral ? null : await rankRepo.rating(tx, seat.userId, gameKey, seasonId);
    const mmr = rating ? Number(rating.mmr) : seat.mmr ?? (seat.kind === 'user' ? await rankRepo.headStart(tx, seat.userId, gameKey, seasonId) : null) ?? START_MMR;
    if (seat.kind === 'bot' && !seat.ephemeral && !rating) await rankRepo.openBotRating(tx, seat.userId, gameKey, seasonId, Math.round(mmr));
    const settled = rating?.placement_played ?? 0;
    // Placement games not settled yet (left early and queued again, a settlement still to run) count: a fourth game never moves like a third.
    const played = seat.kind !== 'bot' && settled < PLACEMENT_GAMES ? Math.min(PLACEMENT_GAMES, await placementPlayed(tx, await rankRepo.ownedSeats(tx, seat.userId), gameKey, seasonId)) : settled;
    seats.push({ ...seat, mmr, played, settled });
  }
  const people = seats.filter((s) => s.kind !== 'bot' && !s.ephemeral).map((s) => s.userId);
  const met = await rankRepo.meetings(tx, people, new Date());
  const out: AdmittedSeat[] = [];
  for (const { played, settled, ...seat } of seats) {
    const rivals = seats.filter((s) => s.userId !== seat.userId);
    if (seat.ephemeral || seat.unrated) { out.push(seat); continue; }
    const repeat = rivals.some((rival) => met(seat.userId, rival.userId) + 1 >= REPEAT_FROM_MEETING) ? REPEAT_FACTOR : 1;
    out.push({
      ...seat, stakes: stakesFor({ mmr: seat.mmr, placementPlayed: played, bot: seat.kind === 'bot' }, rivals.map((r) => r.mmr), repeat, eloScaleOf(gameKey)),
      ...(repeat < 1 ? { repeat } : {}), placementPlayed: played, placementSettled: settled,
    });
  }
  return out;
}

/** Writes a rated table's admission with its stakes pinned, in the transaction that forms the table. */
export async function admitRatedTable(tx: TransactionSql, data: {
  source: RatedSource; matchId: string; gameKey: string; seasonId: number; ruleset: string;
  seats: Parameters<typeof pinStakes>[3]; signals?: Record<string, unknown> | null;
}): Promise<AdmittedSeat[]> {
  const seats = await pinStakes(tx, data.gameKey, data.seasonId, data.seats);
  await rankRepo.insertAdmission(tx, { ...data, seats, formulaVersion: FORMULA_VERSION });
  return seats;
}

/** Admits a table whose stakes were pinned when it started (a series); false: it was already admitted. */
export async function admitPinnedTable(tx: TransactionSql, data: { source: RatedSource; matchId: string; gameKey: string; seasonId: number; ruleset: string; seats: readonly AdmittedSeat[] }): Promise<boolean> {
  const admitted = await db(tx)`
    INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
    VALUES (${data.source}, ${data.matchId}, ${data.gameKey}, ${data.seasonId}, ${data.ruleset}, ${FORMULA_VERSION}, ${db(tx).json(data.seats as never)}, ${data.seats.map((s) => s.userId)}::uuid[])
    ON CONFLICT (source, match_id) DO NOTHING`;
  return admitted.count > 0;
}

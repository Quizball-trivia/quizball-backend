import { sql } from '../../db/index.js';
import { BadRequestError } from '../../core/errors.js';
import { db, rankLayerReady } from '../rank/rank.db.js';
import { ELO_FLOOR, PLACEMENT_GAMES } from '../rank/rank.formula.js';
import { ADMIN_RANK_GAMES, type AdminGameRank, type AdminRankGame } from './users.schemas.js';

/** The highest rank an admin can give (the request schema's ceiling; a delta is held to it too). */
export const ADMIN_RANK_MAX = 10_000;

export type AdminGameRanks = Record<AdminRankGame, AdminGameRank>;

const GAMES = Object.keys(ADMIN_RANK_GAMES) as AdminRankGame[];
const gameOfKey = new Map<string, AdminRankGame>(GAMES.map((game) => [ADMIN_RANK_GAMES[game], game]));
const noRank = (): AdminGameRank => ({ rp: null, placement_played: 0, placed: false });
const emptyRanks = (): AdminGameRanks => ({ kickoff: noRank(), tic_tac_toe: noRank(), auction: noRank() });

async function openSeasonId(): Promise<number | null> {
  if (!(await rankLayerReady())) return null;
  const [season] = await sql<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open'`;
  return season?.id ?? null;
}

/**
 * These players' ranks in the three main ranked games for the open season (what their leaderboards show once the
 * player is placed). Null when no season is open, so the CMS can say the ranks cannot be edited.
 */
export async function adminGameRanksOf(userIds: readonly string[]): Promise<Map<string, AdminGameRanks> | null> {
  const seasonId = await openSeasonId();
  if (seasonId === null) return null;
  const out = new Map<string, AdminGameRanks>(userIds.map((id) => [id, emptyRanks()]));
  if (userIds.length === 0) return out;
  const rows = await sql<Array<{ subject_id: string; game_key: string; rp: number; placement_played: number }>>`
    SELECT subject_id, game_key, rp, placement_played FROM game_ratings
    WHERE subject_id = ANY(${[...userIds]}::uuid[]) AND season_id = ${seasonId}
      AND game_key = ANY(${Object.values(ADMIN_RANK_GAMES)}::text[])`;
  for (const row of rows) {
    const game = gameOfKey.get(row.game_key);
    const ranks = out.get(row.subject_id);
    if (!game || !ranks) continue;
    ranks[game] = { rp: Number(row.rp), placement_played: Number(row.placement_played), placed: Number(row.placement_played) >= PLACEMENT_GAMES };
  }
  return out;
}

/**
 * Set a player's rank in one game for the open season. The shown rank and the hidden Elo are one number, so this moves
 * both: the leaderboard place and who the player is matched with. A player with no rank row yet gets one (their
 * placement games are still to play, so the number stays off the board until then). Placement, games and results are
 * left alone; the season's best follows a placed player's rank up, as it does after a match.
 */
export async function adminSetGameRank(
  userId: string,
  game: AdminRankGame,
  change: { mode: 'set' | 'delta'; value: number },
): Promise<{ oldRp: number | null; newRp: number }> {
  const seasonId = await openSeasonId();
  if (seasonId === null) throw new BadRequestError('No ranked season is open; game ranks cannot be set');
  const gameKey = ADMIN_RANK_GAMES[game];
  return sql.begin(async (tx) => {
    const [existing] = await db(tx)<Array<{ rp: number }>>`
      SELECT rp FROM game_ratings WHERE subject_id = ${userId} AND game_key = ${gameKey} AND season_id = ${seasonId} FOR UPDATE`;
    if (!existing && change.mode === 'delta') {
      throw new BadRequestError('The player has no rank in this game yet; set an exact value instead');
    }
    const oldRp = existing ? Number(existing.rp) : null;
    const target = change.mode === 'set' ? change.value : (oldRp ?? 0) + change.value;
    const newRp = Math.min(ADMIN_RANK_MAX, Math.max(ELO_FLOOR, target));
    if (!existing) {
      // (A match settling at this moment may have opened the row since the read: the conflict branch then sets it.)
      await db(tx)`
        INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp)
        VALUES ('user', ${userId}, ${gameKey}, ${seasonId}, ${newRp}, ${newRp})
        ON CONFLICT (subject_id, game_key, season_id) DO UPDATE SET mmr = EXCLUDED.mmr, rp = EXCLUDED.rp,
          peak_rp = GREATEST(game_ratings.peak_rp, CASE WHEN game_ratings.placement_played >= ${PLACEMENT_GAMES} THEN EXCLUDED.rp ELSE 0 END),
          updated_at = clock_timestamp()`;
    } else {
      await db(tx)`
        UPDATE game_ratings SET mmr = ${newRp}, rp = ${newRp},
          peak_rp = GREATEST(peak_rp, CASE WHEN placement_played >= ${PLACEMENT_GAMES} THEN ${newRp} ELSE 0 END),
          updated_at = clock_timestamp()
        WHERE subject_id = ${userId} AND game_key = ${gameKey} AND season_id = ${seasonId}`;
    }
    return { oldRp, newRp };
  });
}

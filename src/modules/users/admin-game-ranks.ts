import { sql, type TransactionSql } from '../../db/index.js';
import { BadRequestError } from '../../core/errors.js';
import { db, rankLayerReady, rankLayerReadyIn } from '../rank/rank.db.js';
import { ELO_FLOOR, PLACEMENT_GAMES } from '../rank/rank.formula.js';
import { ADMIN_RANK_GAMES, type AdminGameRank, type AdminRankGame } from './users.schemas.js';

/** The highest rank an admin can give (the request schema's ceiling; a delta is held to it too). */
export const ADMIN_RANK_MAX = 10_000;

export type AdminGameRanks = Record<AdminRankGame, AdminGameRank>;

const GAMES = Object.keys(ADMIN_RANK_GAMES) as AdminRankGame[];
const gameOfKey = new Map<string, AdminRankGame>(GAMES.map((game) => [ADMIN_RANK_GAMES[game], game]));
const noRank = (): AdminGameRank => ({ rp: null, placement_played: 0, placed: false });
const emptyRanks = (): AdminGameRanks => ({ kickoff: noRank(), tic_tac_toe: noRank(), auction: noRank() });

async function openSeasonId(tx?: TransactionSql): Promise<number | null> {
  if (!(await (tx ? rankLayerReadyIn(tx) : rankLayerReady()))) return null;
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open'`;
  return season?.id ?? null;
}

/**
 * These players' ranks in the three main ranked games for the open season (what their leaderboards show once the
 * player is placed). Null when no season is open, so the CMS can say the ranks cannot be edited. With `tx`, read inside
 * that transaction (an edit answers with what it wrote, before it commits).
 */
export async function adminGameRanksOf(userIds: readonly string[], tx?: TransactionSql): Promise<Map<string, AdminGameRanks> | null> {
  const seasonId = await openSeasonId(tx);
  if (seasonId === null) return null;
  // Keyed as the database spells an id (lower case), whatever case the caller's was in.
  const out = new Map<string, AdminGameRanks>(userIds.map((id) => [id.toLowerCase(), emptyRanks()]));
  if (userIds.length === 0) return out;
  const rows = await db(tx)<Array<{ subject_id: string; game_key: string; rp: number; placement_played: number }>>`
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

export interface AdminGameRankChange { game: AdminRankGame; mode: 'set' | 'delta'; value: number }
export interface AdminGameRankResult extends AdminGameRankChange { oldRp: number | null; newRp: number }

/**
 * Set a player's rank in one or more games for the open season, all of them or none. The shown rank and the hidden Elo
 * are one number, so this moves both: the leaderboard place and who the player is matched with. A player with no rank
 * row yet gets one (their placement games are still to play, so the number stays off the board until then). Placement,
 * games and results are left alone; the season's best follows a placed player's rank up, as it does after a match.
 *
 * Locks as a settlement does: the open season (shared, so a season close waits for this and never snapshots a rank
 * that then changes), the account (a rank is never opened again for one being deleted), then the rank rows.
 */
export async function adminSetGameRanks(userId: string, changes: readonly AdminGameRankChange[]): Promise<AdminGameRankResult[]> {
  if (changes.length === 0) return [];
  return sql.begin((tx) => adminSetGameRanksInTx(tx, userId, changes));
}

/** The same inside the caller's transaction, so what else the request changes commits or is undone with it. */
export async function adminSetGameRanksInTx(tx: TransactionSql, userId: string, changes: readonly AdminGameRankChange[]): Promise<AdminGameRankResult[]> {
  if (changes.length === 0) return [];
  // (Asked on this transaction: it already holds a database slot, and must not wait for a second one.)
  if (!(await rankLayerReadyIn(tx))) throw new BadRequestError('No ranked season is open; game ranks cannot be set');
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
  if (!season) throw new BadRequestError('No ranked season is open; game ranks cannot be set');
  const [account] = await db(tx)<Array<{ id: string; gone: boolean; is_guest: boolean; is_ai: boolean }>>`
    SELECT id, (is_deleted OR deleted_at IS NOT NULL) AS gone, is_guest, is_ai FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  if (!account || account.gone) throw new BadRequestError('This account is deleted; its game ranks cannot be set');
  // A rank row belongs to an account: a guest's is claimed at sign-up, a computer player's is run by the governor.
  if (account.is_guest || account.is_ai) throw new BadRequestError('Game ranks can only be set for a registered player');

  const results: AdminGameRankResult[] = [];
  // (In one order always, so two edits of the same player cannot wait on each other.)
  for (const change of [...changes].sort((a, b) => ADMIN_RANK_GAMES[a.game].localeCompare(ADMIN_RANK_GAMES[b.game]))) {
    const gameKey = ADMIN_RANK_GAMES[change.game];
    const [existing] = await db(tx)<Array<{ rp: number }>>`
      SELECT rp FROM game_ratings WHERE subject_id = ${account.id} AND game_key = ${gameKey} AND season_id = ${season.id} FOR UPDATE`;
    if (!existing && change.mode === 'delta') {
      throw new BadRequestError('The player has no rank in this game yet; set an exact value instead');
    }
    const oldRp = existing ? Number(existing.rp) : null;
    const target = change.mode === 'set' ? change.value : (oldRp ?? 0) + change.value;
    const newRp = Math.min(ADMIN_RANK_MAX, Math.max(ELO_FLOOR, target));
    if (!existing) {
      // (The account is locked, so no settlement can have opened the row since the read.)
      await db(tx)`
        INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp)
        VALUES ('user', ${account.id}, ${gameKey}, ${season.id}, ${newRp}, ${newRp})`;
    } else {
      await db(tx)`
        UPDATE game_ratings SET mmr = ${newRp}, rp = ${newRp},
          peak_rp = GREATEST(peak_rp, CASE WHEN placement_played >= ${PLACEMENT_GAMES} THEN ${newRp} ELSE 0 END),
          updated_at = clock_timestamp()
        WHERE subject_id = ${account.id} AND game_key = ${gameKey} AND season_id = ${season.id}`;
    }
    results.push({ ...change, oldRp, newRp });
  }
  return results;
}

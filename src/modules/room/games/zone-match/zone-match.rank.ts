import type { TransactionSql } from '../../../../db/index.js';
import { db } from '../../../rank/rank.db.js';
import { admitRatedTable } from '../../../rank/rank.admission.js';
import { isRankedAdmissionOn } from '../../../rank/rank.games.js';
import { rankLayerReadyIn } from '../../../rank/rank.db.js';
import { rankRepo } from '../../../rank/rank.repo.js';
import { START_MMR } from '../../../rank/rank.formula.js';

/**
 * Quiz Match in the per-game rank layer (Season 3): a thin adapter. The match flow, the queue and the bot are Quiz
 * Match's own; this only writes the rated admission when the queue seats a table (in the transaction that creates the
 * match), so the room runtime's outcome hook and the shared settlement (rank, coins through the one ranked payout
 * path) apply to it like to any rated room match. Nothing is written unless ranked Elo is on (SEASON3_RANKED_ENABLED)
 * and a season is open: the match is then exactly today's unrated queue match.
 */
export const ZONE_RANK_KEY = 'zone_match';
export const ZONE_RULESET = 'zone-match-queue';
export const ZONE_BOT_MODEL = 'zone-match-bot';

export const zoneRankedOn = (): boolean => isRankedAdmissionOn(ZONE_RANK_KEY);

/** A seat of the queue's table; a computer player brings its Elo and the strength it plays at (0..1). */
export interface ZoneSeat { userId: string; isGuest: boolean; isBot?: boolean; elo?: number; skill?: number }

export async function admitZoneMatchTx(tx: TransactionSql, matchId: string, players: ReadonlyArray<ZoneSeat>): Promise<boolean> {
  if (!zoneRankedOn() || players.length !== 2 || !(await rankLayerReadyIn(tx))) return false;
  // The season row is share-locked: it cannot close under a table being admitted.
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
  if (!season) return false;
  const seats: Parameters<typeof admitRatedTable>[1]['seats'][number][] = [];
  for (const p of players) {
    if (p.isBot) {
      // A roster player keeps its own rating; a per-match one (no roster player free) has none to move.
      seats.push({ userId: p.userId, kind: 'bot', mmr: p.elo ?? START_MMR, botModel: ZONE_BOT_MODEL, ...(p.skill !== undefined ? { botSkill: p.skill } : { ephemeral: true }) });
      continue;
    }
    // A guest session whose record is closed (claimed by an account, or declined at a sign-up) plays without a rank at
    // stake: its seat is admitted as unrated, so its results never reach the account, and the opponent is rated as usual.
    const closed = p.isGuest ? (await rankRepo.claimState(tx, p.userId)) !== null : false;
    seats.push({ userId: p.userId, kind: p.isGuest ? 'guest' : 'user', ...(closed ? { unrated: true } : {}) });
  }
  await admitRatedTable(tx, { source: 'room', matchId, gameKey: ZONE_RANK_KEY, seasonId: season.id, ruleset: ZONE_RULESET, seats });
  return true;
}

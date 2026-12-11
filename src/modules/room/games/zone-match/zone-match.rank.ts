import type { TransactionSql } from '../../../../db/index.js';
import { db } from '../../../rank/rank.db.js';
import { FORMULA_VERSION, START_MMR } from '../../../rank/rank.formula.js';
import { isRankedAdmissionOn } from '../../../rank/rank.games.js';
import { rankLayerReadyIn } from '../../../rank/rank.db.js';
import { rankRepo } from '../../../rank/rank.repo.js';
import type { AdmittedSeat } from '../../../rank/rank.types.js';

/**
 * Quiz Match in the per-game rank layer (Season 3): a thin adapter. The match flow, the queue and the bot are Quiz
 * Match's own; this only writes the rated admission when the queue seats a table (in the transaction that creates the
 * match), so the room runtime's outcome hook and the shared settlement (rank, coins through the one ranked payout
 * path) apply to it like to any rated room match. Nothing is written unless `zone_match` is in SEASON3_RANKED_GAMES
 * and a season is open: the match is then exactly today's unrated queue match.
 */
export const ZONE_RANK_KEY = 'zone_match';
export const ZONE_RULESET = 'zone-match-queue';
/** Quiz Match's own per-match bot: one fixed strength, so the person is rated against a fixed MMR (it has no rank row). */
export const ZONE_BOT_MMR = START_MMR;
export const ZONE_BOT_MODEL = 'zone-match-bot';

export const zoneRankedOn = (): boolean => isRankedAdmissionOn(ZONE_RANK_KEY);

export async function admitZoneMatchTx(tx: TransactionSql, matchId: string, players: ReadonlyArray<{ userId: string; isGuest: boolean; isBot?: boolean }>): Promise<boolean> {
  if (!zoneRankedOn() || players.length !== 2 || !(await rankLayerReadyIn(tx))) return false;
  // The season row is share-locked: it cannot close under a table being admitted.
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
  if (!season) return false;
  // A guest session whose record is closed (claimed by an account, or declined at a sign-up) plays without a rank at
  // stake: its seat is admitted as unrated, so its results never reach the account, and the opponent is rated as usual.
  const seats: AdmittedSeat[] = [];
  for (const p of players) {
    if (p.isBot) {
      seats.push({ userId: p.userId, kind: 'bot', mmr: ZONE_BOT_MMR, botModel: ZONE_BOT_MODEL, ephemeral: true });
      continue;
    }
    const rating = await rankRepo.rating(tx, p.userId, ZONE_RANK_KEY, season.id);
    const closed = p.isGuest ? (await rankRepo.claimState(tx, p.userId)) !== null : false;
    seats.push({ userId: p.userId, kind: p.isGuest ? 'guest' : 'user', mmr: rating ? Number(rating.mmr) : START_MMR, ...(closed ? { unrated: true } : {}) });
  }
  await rankRepo.insertAdmission(tx, { source: 'room', matchId, gameKey: ZONE_RANK_KEY, seasonId: season.id, ruleset: ZONE_RULESET, formulaVersion: FORMULA_VERSION, seats });
  return true;
}

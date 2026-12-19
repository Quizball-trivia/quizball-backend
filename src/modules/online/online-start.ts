import type { TransactionSql } from '../../db/index.js';
import { rankLayerReadyIn } from '../rank/rank.db.js';
import { rankRepo } from '../rank/rank.repo.js';
import { tableStartContext } from './online-tables.js';

/**
 * What a rated table's start needs from its admission: which admitted seats are computer players and their pinned
 * strength. Read by the runtime when the ready gate closes; a match without an admission has neither.
 */
export async function onlineStartContext(tx: TransactionSql, matchId: string, admitted: ReadonlyArray<{ userId: string }>): Promise<{ bots?: boolean[]; botSkill?: Array<number | null>; botSeed?: Array<number | null> }> {
  // An unranked online table keeps its computer seats on its own row (no admission, no rank layer needed).
  const table = await tableStartContext(tx, matchId, admitted);
  if (table) return table;
  // A database without the rank layer yet has no ranked table: nothing is read.
  if (!(await rankLayerReadyIn(tx))) return {};
  const admission = await rankRepo.admission(tx, 'room', matchId);
  if (!admission) return {};
  const seatOf = new Map(admission.seats.map((s) => [s.userId, s]));
  return {
    bots: admitted.map((a) => seatOf.get(a.userId)?.kind === 'bot'),
    botSkill: admitted.map((a) => seatOf.get(a.userId)?.botSkill ?? null),
  };
}

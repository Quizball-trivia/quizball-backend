import { config } from '../../core/config.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { premiumTestOn } from './premium.js';

type Game = 'auction' | 'grid' | 'kickoff';
export const sharedRankedTickets = () => config.SEASON3_PLAY_ENABLED && !config.SEASON3_TICKETS_OFF;
export const ticketError = { code: 'INSUFFICIENT_TICKETS', message: 'A ticket is required for ranked play.' };

export class TicketShortage extends Error {
  constructor(readonly empty: string[]) {
    super(ticketError.message);
  }
}

// No queue reservations. Recheck all seats under a deterministic row lock at the actual start.
async function balances(q: TransactionSql | typeof sql, userIds: string[], lock: boolean) {
  return q.unsafe<Array<{ id: string; tickets: number; premium: boolean }>>(
    `
    SELECT u.id, u.tickets, ${
      premiumTestOn()
        ? `EXISTS (SELECT 1 FROM premium_test_subscriptions s
      WHERE s.user_id=u.id AND s.state='active' AND s.paid_until > now())`
        : 'false'
    } AS premium
    FROM users u WHERE u.id=ANY($1::uuid[]) AND NOT u.is_ai AND NOT u.is_guest AND u.partner_slug IS NULL
    ORDER BY u.id ${lock ? 'FOR UPDATE OF u' : ''}`,
    [userIds]
  );
}

export async function rankedAdmission(id: string) {
  if (!sharedRankedTickets()) return { allowed: true, priority: false };
  const [row] = await balances(sql, [id], false);
  return { allowed: !!row && (row.tickets > 0 || row.premium), priority: !!row?.premium };
}

export async function chargeEntry(tx: TransactionSql, game: Game, key: string, userIds: string[]) {
  const players = await balances(tx, userIds, true);
  const previous = await tx.unsafe<{ user_id: string; refunded_at: Date | null; charged: boolean }[]>(
    'SELECT user_id, refunded_at, charged FROM ranked_ticket_entries WHERE game=$1 AND entry_id=$2',
    [game, key]
  );
  if (previous.length) {
    if (
      players.length !== previous.length ||
      previous.some((p) => p.refunded_at || !players.some((u) => u.id === p.user_id))
    ) {
      throw new Error('Ranked entry already settled');
    }
    return previous.filter((p) => p.charged).map((p) => p.user_id);
  }
  const funded = players.filter((p) => !p.premium);
  const empty = funded.filter((p) => p.tickets < 1).map((p) => p.id);
  if (empty.length) throw new TicketShortage(empty);
  for (const player of players) {
    await tx.unsafe('INSERT INTO ranked_ticket_entries(game,entry_id,user_id,charged) VALUES ($1,$2,$3,$4)', [
      game,
      key,
      player.id,
      !player.premium,
    ]);
  }
  const ids = funded.map((p) => p.id);
  if (ids.length)
    await tx.unsafe(
      `UPDATE users SET tickets=tickets-1, updated_at=now(),
    tickets_refill_started_at=COALESCE(tickets_refill_started_at, now()) WHERE id=ANY($1::uuid[])`,
      [ids]
    );
  return ids;
}

export async function refundEntry(tx: TransactionSql, game: Game, key: string, eligible?: string[]) {
  const entries = await tx.unsafe<{ user_id: string; charged: boolean }[]>(
    `UPDATE ranked_ticket_entries SET refunded_at=now()
    WHERE game=$1 AND entry_id=$2 AND refunded_at IS NULL RETURNING user_id,charged`,
    [game, key]
  );
  const ids = entries
    .filter((p) => p.charged && (!eligible || eligible.includes(p.user_id)))
    .map((p) => p.user_id)
    .sort();
  for (const id of ids)
    await tx.unsafe(
      `UPDATE users SET tickets=LEAST(3,tickets+1), updated_at=now(),
    tickets_refill_started_at=CASE WHEN tickets>=2 THEN NULL ELSE tickets_refill_started_at END WHERE id=$1`,
      [id]
    );
}

// Auction commits in Redis. Refund only when a failed save is known not to have committed.
export async function saveRankedAuction<T>(
  matchId: string,
  ids: string[],
  save: () => Promise<T>,
  exists: () => Promise<unknown>
) {
  if (!sharedRankedTickets()) return save();
  await sql.begin((tx) => chargeEntry(tx, 'auction', matchId, ids));
  try {
    return await save();
  } catch (error) {
    if (!(await exists())) await sql.begin((tx) => refundEntry(tx, 'auction', matchId));
    throw error;
  }
}

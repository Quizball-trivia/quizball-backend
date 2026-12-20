import { randomInt } from 'node:crypto';
import { sql, type TransactionSql } from '../../../db/index.js';
import { logger } from '../../../core/logger.js';
import { db, rankLayerReady, rankLayerCheckFailed } from '../../rank/rank.db.js';
import { admitRatedTable } from '../../rank/rank.admission.js';
import { START_MMR, tierOf } from '../../rank/rank.formula.js';
import { rankService } from '../../rank/rank.service.js';
import { isRankedAdmissionOn } from '../../rank/rank.games.js';
import { rankRepo } from '../../rank/rank.repo.js';
import { rankSettleService } from '../../rank/rank.settle.js';
import type { RatedSide } from '../../rank/rank.types.js';
import { usersRepo } from '../../users/users.repo.js';
import type { AuctionBotProfile } from '../auction.types.js';
import { auction2StateStore } from './auction2-state.store.js';
import { auctionSkillAtElo } from './auction2.bot.js';
import type { Auction2MatchState } from './auction2.types.js';

/**
 * Auction in the per-game rank layer: a thin adapter. The queue's table of four is admitted once its state is saved
 * (each manager's Elo per finishing place is fixed there) and its outcome is written when the match ends, whoever is
 * left to see it. Auction keeps paying its own coins; the shared settlement only moves the Elo. Friends' tables,
 * practice and everything while `auction` is not in SEASON3_RANKED_GAMES are not rated.
 */
export const AUCTION_RANK_KEY = 'auction';
export const AUCTION_RULESET = 'auction2-queue-4';

export const auctionRankedOn = (): boolean => isRankedAdmissionOn(AUCTION_RANK_KEY);

/** A rated table plays on to its end even with no person left (whatever the switch says now): its result is rated. */
export const auctionPlaysOn = (state: Pick<Auction2MatchState, 'rated'>): boolean => state.rated === true;

interface BotSeat { userId?: string | null; displayName: string; avatarUrl: string | null; tier?: string | null; rp?: number | null; botProfile?: AuctionBotProfile | null }

/** A computer seat with no roster player behind it gets its account now (the rank layer names every seat) and plays around the start. */
export async function withSeatAccounts<T extends BotSeat>(bots: readonly T[]): Promise<T[]> {
  return Promise.all(bots.map(async (bot) => {
    if (bot.userId) return bot;
    const elo = START_MMR - 100 + randomInt(201);
    const { id } = await usersRepo.create({ nickname: bot.displayName, avatarUrl: bot.avatarUrl, isAi: true, aiKind: 'auction' });
    return { ...bot, userId: id, rp: elo, tier: tierOf(AUCTION_RANK_KEY, elo), ...(bot.botProfile ? { botProfile: { ...bot.botProfile, baseSkill: auctionSkillAtElo(elo) } } : {}) };
  }));
}

/** The managers with their Auction rank in place of the old ladder's (none while their Elo is hidden); unrated tables: as they were. */
export async function withAuctionRank<T extends { userId: string; tier?: string | null; rp?: number | null }>(managers: readonly T[]): Promise<T[]> {
  const badges = await rankService.badges(AUCTION_RANK_KEY, managers.map((m) => m.userId)).catch(() => null);
  return managers.map((m) => (badges ? { ...m, tier: badges.get(m.userId)?.tier ?? null, rp: badges.get(m.userId)?.rp ?? null } : m));
}

export class AuctionRankedAdmissionError extends Error {
  constructor(matchId: string) { super(`Auction table ${matchId} could not be rated`); this.name = 'AuctionRankedAdmissionError'; }
}

/** Admits the table; false: it is not rated. */
export async function admitAuctionTable(state: Auction2MatchState, rosterElo: ReadonlyMap<string, { elo: number; skill: number }>): Promise<boolean> {
  if ((state.origin ?? 'queue') !== 'queue' || !auctionRankedOn() || !(await rankLayerReady())) return false;
  if (state.seats.some((seat) => !seat.userId)) return false;
  try {
    return await sql.begin(async (tx) => {
      // The table's tickets are already paid and its start is waiting: a slow database fails it rather than holding it.
      const q = db(tx as unknown as TransactionSql);
      await q`SET LOCAL lock_timeout = '2s'`;
      await q`SET LOCAL statement_timeout = '5s'`;
      const [season] = await db(tx as unknown as TransactionSql)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
      if (!season) return false;
      const seats: Parameters<typeof admitRatedTable>[1]['seats'][number][] = [];
      for (const seat of state.seats) {
        const userId = seat.userId!;
        if (seat.isBot) {
          const known = rosterElo.get(userId);
          seats.push({ userId, kind: 'bot', ...(known ? { mmr: known.elo, botSkill: known.skill } : { mmr: seat.rp ?? START_MMR, ephemeral: true }) });
          continue;
        }
        const closed = seat.isGuest ? (await rankRepo.claimState(tx as unknown as TransactionSql, userId)) !== null : false;
        seats.push({ userId, kind: seat.isGuest ? 'guest' : 'user', ...(closed ? { unrated: true } : {}) });
      }
      await admitRatedTable(tx as unknown as TransactionSql, { source: 'auction', matchId: state.matchId, gameKey: AUCTION_RANK_KEY, seasonId: season.id, ruleset: AUCTION_RULESET, seats });
      return true;
    }) as boolean;
  } catch (error) {
    logger.warn({ err: error, matchId: state.matchId }, 'Auction table could not be admitted: it is played without a rank');
    return false;
  }
}

/** A table admitted but never started (its state could not be saved): it is taken back, as if never formed. */
export async function withdrawAuctionTable(matchId: string): Promise<void> {
  if (!(await rankLayerReady())) return;
  await sql`
    DELETE FROM rated_admissions a WHERE a.source = 'auction' AND a.match_id = ${matchId}
      AND NOT EXISTS (SELECT 1 FROM rated_outcomes o WHERE o.source = a.source AND o.match_id = a.match_id)`;
}

/**
 * Every seat's finishing place. A finished match has them. A table all its people left has no league: its computer
 * players share the places above the people, who share the last ones (leaving a losing table costs what losing does).
 */
export function auctionSides(state: Auction2MatchState): RatedSide[] {
  const seatOf = new Map(state.seats.map((seat) => [seat.seatId, seat]));
  const stayed = state.seats.filter((seat) => !seat.forfeited).length;
  // Who left shares the places below everyone who stayed. Everybody left: nobody finished above anybody, and each pays
  // what finishing last costs (never a share of the top), however the league that played on ranked them.
  const quitPlace = stayed === 0 ? state.seats.length : stayed + 1;
  if (state.phase === 'finished' && state.rankings) {
    return state.rankings.flatMap((r) => {
      const userId = r.userId ?? seatOf.get(r.seatId)?.userId;
      const place = r.forfeited ? quitPlace : r.rank;
      return userId ? [{ userId, result: place === 1 && !r.forfeited ? 'win' as const : 'loss' as const, forfeit: r.forfeited, points: r.points, place }] : [];
    });
  }
  return state.seats.flatMap((seat) => (seat.userId
    ? [{ userId: seat.userId, result: seat.forfeited ? 'loss' as const : stayed > 1 ? 'draw' as const : 'win' as const, forfeit: seat.forfeited === true, points: 0, place: seat.forfeited ? quitPlace : 1 }]
    : []));
}

/**
 * Writes the rated outcome of a table that ended and settles it (once: a repeat finds it). Unrated tables: nothing.
 * False: it could not be written and the table's state must stay, `recoverAuctionRanks` writes it from there.
 */
export async function finishAuctionRank(state: Auction2MatchState): Promise<boolean> {
  if ((state.origin ?? 'queue') !== 'queue') return true;
  try {
    // Without the schema nothing was admitted. A check that failed may hide an admitted table: its state stays for the retry.
    if (!(await rankLayerReady())) return !rankLayerCheckFailed() || state.seats.every((seat) => seat.isBot);
    const written = await sql`
      INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at)
      SELECT a.source, a.match_id, a.game_key, a.seat_user_ids, ${sql.json({ kind: 'result', cause: 'score', sides: auctionSides(state) } as never)}, clock_timestamp()
      FROM rated_admissions a WHERE a.source = 'auction' AND a.match_id = ${state.matchId}
      ON CONFLICT (source, match_id) DO NOTHING`;
    if (written.count > 0) await rankSettleService.settle('auction', state.matchId);
    return true;
  } catch (error) {
    logger.error({ err: error, matchId: state.matchId }, 'Auction rank outcome could not be written; it is retried');
    return false;
  }
}

/** Tables that ended but whose outcome was never written (the database was away, the replica died): from their kept state. */
export async function recoverAuctionRanks(load: (matchId: string) => Promise<Auction2MatchState | null> = auction2StateStore.load): Promise<void> {
  for (const matchId of await rankRepo.openAuctions()) {
    const state = await load(matchId);
    if (!state) continue;
    const abandoned = state.seats.every((seat) => seat.isBot || seat.forfeited) && !auctionPlaysOn(state);
    if (state.phase === 'finished' || abandoned) await finishAuctionRank(state);
  }
}
rankSettleService.onRecover(() => recoverAuctionRanks());

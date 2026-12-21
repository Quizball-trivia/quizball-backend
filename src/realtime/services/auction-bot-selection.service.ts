import { logger } from '../../core/logger.js';
import { rankedService } from '../../modules/ranked/ranked.service.js';
import { syntheticBotSelectionService } from '../../modules/synthetic-bots/synthetic-bot-selection.service.js';
import { reservationService } from '../../modules/synthetic-bots/reservation.service.js';
import { syntheticBotsRepo } from '../../modules/synthetic-bots/synthetic-bots.repo.js';
import { generateRankedAiAvatarUrl } from '../ai-ranked.constants.js';
import { tierFromRp } from '../../modules/ranked/season-rp-formula.js';
import { auctionReservationKey, releaseAuctionReservations } from './auction-bot-reservation.service.js';
import { AUCTION_RANK_KEY } from '../../modules/auction/v2/auction2.rank.js';
import { auctionSkillAtElo } from '../../modules/auction/v2/auction2.bot.js';
import { loadBotTuning } from '../../modules/bots/tuning/tuning-config.service.js';
import { drawWish, opponentCandidates, standingOf, type Opponent } from '../../modules/matchmaking/opponent-pick.js';
import { usersRepo } from '../../modules/users/users.repo.js';
import { rankRepo } from '../../modules/rank/rank.repo.js';
import { tierOf } from '../../modules/rank/rank.formula.js';
import type { AuctionBotProfile } from './auction-bot-profile.js';

/**
 * Seat payload for one auction bot. `userId` is set only for PERSISTENT roster
 * bots; ephemeral bots keep the historical `userId: null` shape.
 */
export interface AuctionBotSeatProfile {
  ballId?: string;
  userId?: string | null;
  displayName: string;
  avatarUrl: string | null;
  avatarCustomization?: unknown | null;
  botProfile?: AuctionBotProfile | null;
  tier?: string | null;
  rp?: number | null;
  /** A roster player's Elo in Auction. */
  elo?: number;
}

function stableNameHash(value: string): number {
  let hash = 0;
  for (const char of value) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return hash;
}

/**
 * Plausible ranked identity for a bot's showdown card, deterministic per name
 * so the same bot always shows the same tier/RP. Bots must read as ordinary
 * players (product rule), so an empty frame is not an option.
 */
export function fabricatedRankedIdentity(displayName: string): { tier: string; rp: number } {
  const hash = stableNameHash(displayName);
  const rp = 350 + (hash % 1400);
  return { tier: tierFromRp(rp), rp };
}

/**
 * Give an ephemeral fallback bot a stable personality instead of routing every
 * fallback seat through one shared behaviour. Persistent roster bots keep their
 * real stored profiles; this only covers flag-off, thin-roster and degraded-DB
 * matches.
 *
 * The independent name hashes deliberately span weak-to-smart, erratic-to-
 * consistent and conservative-to-aggressive behaviour. `resolveAuctionBotBehaviour`
 * turns these three inputs into willingness, jump frequency, pace, chemistry
 * awareness and budget discipline, so a nickname keeps the same recognizable
 * style across matches without revealing that it is automated.
 */
/**
 * Auction seats cap bot skill below the roster's ranked range. Full-match
 * simulation on the real card pool (2026-08-26, 300 matches/cell) showed the
 * remaining bot edge after the fairness wave is margin discipline, and skill
 * is the clean knob: vs skill-0.8 bots a casual player wins ~22% and a decent
 * one ~37%; capping at ~0.55 lifts them to ~31%/~44% (fair = 33%) while sharp
 * players stay ahead either way. Revisit when auction MMR ships and can pick
 * the skill per opponent instead of one global cap.
 */
export const AUCTION_BOT_SKILL_CAP = 0.55;

export function fabricatedAuctionBotProfile(displayName: string): AuctionBotProfile {
  const skillTrait = stableNameHash(`skill:${displayName}`) / 0xffffffff;
  const consistencyTrait = stableNameHash(`consistency:${displayName}`) / 0xffffffff;
  const personalitySeed = stableNameHash(`personality:${displayName}`) || 1;

  return {
    baseSkill: Math.min(AUCTION_BOT_SKILL_CAP, 0.15 + skillTrait * 0.75),
    consistency: 0.2 + consistencyTrait * 0.7,
    personalitySeed,
  };
}

/**
 * Reserve up to `count` persistent roster bots for an auction match.
 *
 * Mirrors lobby-ranked-ai.service.ts (persistent first, ephemeral fallback, all
 * gated on PERSISTENT_BOTS_ENABLED), with three auction-specific differences:
 *
 *  1. Reservations are keyed by a per-seat SYNTHETIC uuid derived from the match
 *     id, NOT by a lobby id that later transfers onto the match. `match_id` is
 *     UNIQUE and an auction can seat TWO bots in one match, so the ranked
 *     transfer shape cannot represent it. See auction-bot-reservation.service.ts.
 *  2. Selection runs at MATCH-CREATION time (the match id already exists), so no
 *     "queue anchor" reservation is ever held during the staged pre-match
 *     backfill. The queue's staged backfill only ever increments a COUNT for the
 *     client's search animation — it never needs a bot identity — so anchoring
 *     early would hold roster bots hostage for the whole search with nothing to
 *     show for it, and would strand them whenever a search is cancelled.
 *  3. The daily counter is bumped right after a successful acquire rather than
 *     inside a match-creation transaction, because auction creates no `matches`
 *     row until the match finishes.
 *
 * PARTIAL results are intentional and safe: seats we could not reserve fall back
 * to ephemeral profiles, so a thin roster degrades seat-by-seat instead of
 * failing the match. Returns [] when the flag is off or nothing could be
 * reserved — the caller then generates ephemeral profiles exactly as before.
 *
 * Never throws: any failure degrades to the ephemeral path (a match must never
 * fail to start because the roster is unavailable).
 */
export async function reserveAuctionPersistentBots(params: {
  matchId: string;
  count: number;
  humanUserIds: readonly string[];
  /** A rated Auction table: bots picked by Elo, counted for the day only once it starts (countRatedAuctionBots); none without an open season. */
  rated?: boolean;
}): Promise<AuctionBotSeatProfile[]> {
  const { matchId, count, humanUserIds } = params;
  if (count <= 0 || !reservationService.isEnabled()) return [];

  const primaryHumanId = humanUserIds[0];
  if (!primaryHumanId) return [];

  if (params.rated) {
    const season = await rankRepo.openSeason().catch(() => null);
    return season ? reserveRatedBots(matchId, count, humanUserIds, season.id) : [];
  }

  const seats: AuctionBotSeatProfile[] = [];
  try {
    // Anchor selection on the primary human's ranked profile so auction opponents
    // are drawn from the same RP neighbourhood ranked would pick — the roster has
    // no separate auction rating.
    const humanProfile = await rankedService.ensureProfile(primaryHumanId);

    for (let seatIndex = 0; seatIndex < count; seatIndex++) {
      const selected = await syntheticBotSelectionService.selectAndReserve({
        humanUserId: primaryHumanId,
        humanProfile,
        // The per-seat derived key IS the reservation's lobby_id for its whole
        // life; it is never transferred.
        lobbyId: auctionReservationKey(matchId, seatIndex),
        mode: 'auction',
        excludeBotUserIds: seats.map((seat) => seat.userId as string),
      });
      if (!selected) break; // Roster exhausted → remaining seats go ephemeral.

      const { bot } = selected;
      seats.push({
        userId: bot.user_id,
        displayName: bot.nickname ?? 'Player',
        avatarUrl: bot.avatar_url ?? generateRankedAiAvatarUrl(96),
        avatarCustomization: bot.avatar_customization ?? null,
        botProfile: {
          baseSkill: Math.min(AUCTION_BOT_SKILL_CAP, bot.base_skill),
          consistency: bot.consistency,
          personalitySeed: Number(bot.personality_seed) || 0,
        },
        // Stable card identity; roster bots have real ranked presence but the
        // fabricated pair avoids an extra profile query per seat and stays
        // consistent for the same bot across matches.
        ...fabricatedRankedIdentity(bot.nickname ?? bot.user_id),
      });

      // Daily-cap accounting is SHARED with ranked: an auction seating consumes
      // one of the bot's matches for the Georgia day, so a bot cannot play ranked
      // and auction around the clock. Best-effort — a failed bump must not strand
      // an already-acquired reservation or block the match.
      await syntheticBotsRepo.bumpMatchesTodayForAuction(bot.user_id).catch((err) => {
        logger.warn({ err, botUserId: bot.user_id, matchId }, 'auction persistent-bot daily bump failed');
      });

      // Best-effort recent-opponent memory, same as ranked, so the same human
      // does not face the same bot repeatedly.
      void syntheticBotSelectionService
        .recordRecentlyFaced(primaryHumanId, bot.user_id)
        .catch(() => undefined);
    }
  } catch (err) {
    logger.warn({ err, matchId }, 'auction persistent-bot selection failed; falling back to ephemeral');
    // Release anything acquired before the throw so no bot is stranded by a
    // half-finished selection.
    if (seats.length > 0) {
      await releaseAuctionReservations(matchId, 'seating_failed');
      return [];
    }
  }

  if (seats.length > 0) {
    logger.info(
      { matchId, persistentSeats: seats.length, requested: count },
      'auction seated persistent bots',
    );
  }
  return seats;
}

/** A rated table's roster bots count a match for the day once the table has started (a table that never did costs none). */
export async function countRatedAuctionBots(matchId: string, botUserIds: readonly string[]): Promise<void> {
  for (const botUserId of botUserIds) {
    await syntheticBotsRepo.bumpMatchesTodayForAuction(botUserId).catch((err) => logger.warn({ err, botUserId, matchId }, 'auction persistent-bot daily bump failed'));
  }
}

/**
 * The rated queue's computer managers, seat by seat from the shared picker (each seat its own draw: near, stronger or,
 * once a table at most, one of the best; no two from one country). Around the average Elo of the people at the table.
 */
async function reserveRatedBots(matchId: string, count: number, humans: readonly string[], seasonId: number): Promise<AuctionBotSeatProfile[]> {
  const seated: Opponent[] = [];
  try {
    const [standings, tuning] = await Promise.all([
      Promise.all(humans.map((id) => standingOf(undefined, id, AUCTION_RANK_KEY, seasonId))), loadBotTuning(),
    ]);
    const elo = Math.round(standings.reduce((sum, s) => sum + s.elo, 0) / standings.length);
    const placed = standings.every((s) => s.placed);
    while (seated.length < count) {
      const candidates = await opponentCandidates(undefined, { gameKey: AUCTION_RANK_KEY, seasonId, humans, wish: drawWish(elo, placed && seated.length === 0), seated, tuning });
      let taken: Opponent | null = null;
      for (const bot of candidates) {
        if (await reservationService.acquire({ botUserId: bot.userId, lobbyId: auctionReservationKey(matchId, seated.length), ttlSec: syntheticBotSelectionService.RESERVATION_TTL_SEC, mode: 'auction' })) { taken = bot; break; }
      }
      if (!taken) break;
      seated.push(taken);
    }
    const cards = await usersRepo.getByIds(seated.map((bot) => bot.userId));
    return seated.map((bot) => {
      const user = cards.get(bot.userId);
      return {
        userId: bot.userId, displayName: user?.nickname ?? 'Player', avatarUrl: user?.avatar_url ?? null, avatarCustomization: user?.avatar_customization ?? null,
        botProfile: { baseSkill: auctionSkillAtElo(bot.strength), consistency: bot.consistency, personalitySeed: bot.seed },
        tier: tierOf(AUCTION_RANK_KEY, bot.elo), rp: bot.elo, elo: bot.elo,
      };
    });
  } catch (err) {
    logger.warn({ err, matchId }, 'auction rated bot selection failed; falling back to ephemeral');
    if (seated.length > 0) await releaseAuctionReservations(matchId, 'seating_failed');
    return [];
  }
}

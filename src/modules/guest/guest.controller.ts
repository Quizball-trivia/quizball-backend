import type { Request, Response } from 'express';
import { z } from 'zod';
import { guestService } from './guest.service.js';
import { usersService } from '../users/users.service.js';
import { config } from '../../core/config.js';
import { AuthenticationError } from '../../core/errors.js';
import { GUEST_IDENTITY_PROVIDER } from './guest-identity.js';
import { dailyChallengesService } from '../daily-challenges/daily-challenges.service.js';
import { resolveTrustedClientIp } from '../../http/client-ip.js';
import { NotFoundError, RateLimitError } from '../../core/errors.js';
import { allowGuestOperation } from './guest-rate-limit.js';
import { bucketIp } from '../../core/ip-bucket.js';
import { guestCountry } from './guest-country.js';
import type { DailyChallengeType } from '../daily-challenges/daily-challenges.types.js';
import type { CompleteDailyChallengeBody, DailyChallengeParam } from '../daily-challenges/daily-challenges.schemas.js';
import { inGuestSets } from '../daily-challenges/guest-reserve.js';
import { guestCountryFor, utcDay } from '../daily-challenges/guest-days.js';
import { guestsOn, isLocalDaily } from '../daily-challenges/local-questions.js';
import { assertVerifiable, attemptRequired, verifiedDailies } from '../daily-challenges/daily-challenges.controller.js';
import { dailyChallengeAttempts, type AttemptAction } from '../daily-challenges/verified/attempt.service.js';

export const createGuestSessionSchema = z.object({
  locale: z.enum(['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']).optional(),
});

type PublicStatSniperBoard = {
  challengeDay: string;
  entries: Array<{ rank: number; alias: string; score: number; country: string | null; avatarCustomization: unknown }>;
  me: null;
};
const PUBLIC_BOARD_TTL_MS = 30_000;
/** A failed load is retried no sooner than this: an outage must not turn every page view into a query. */
const PUBLIC_BOARD_FAILURE_TTL_MS = 5_000;
let publicBoard: { day: string; until: number; value: Promise<PublicStatSniperBoard> } | null = null;

/**
 * Served without an account or guest session (every visitor of the public page), so at most one query per 30 s per
 * replica. Keyed by the UTC challenge day: yesterday's board is never served as today's after midnight.
 */
export function publicStatSniperBoard(now = Date.now(), clock: () => number = Date.now): Promise<PublicStatSniperBoard> {
  const day = new Date(now).toISOString().slice(0, 10);
  if (publicBoard && publicBoard.day === day && now < publicBoard.until) return publicBoard.value;
  const value = dailyChallengesService.getStatSniperLeaderboard(null).then((board) => ({
    challengeDay: board.challengeDay,
    entries: board.entries.map((e) => ({ rank: e.rank, alias: e.username, score: e.score, country: e.country ?? null, avatarCustomization: e.avatarCustomization ?? null })),
    me: null as null,
  }));
  const entry = { day, until: now + PUBLIC_BOARD_TTL_MS, value };
  publicBoard = entry;
  // Counted from the failure: a load that took longer than the pause must still hold retries off.
  value.catch(() => { if (publicBoard === entry) entry.until = clock() + PUBLIC_BOARD_FAILURE_TTL_MS; });
  return value;
}

/**
 * The country whose set this guest gets; none for one who goes on with a set they have begun. The address is looked up in this
 * server's own list and goes no further. Without a set of today nothing is looked up at all, and with one, switched off since, only whether this guest has begun it.
 */
async function openForGuest(req: Request, type: DailyChallengeType): Promise<string | undefined> {
  if (isLocalDaily(type) && (guestsOn() || inGuestSets(type, [utcDay(new Date())]).length > 0)) {
    const country = guestsOn() ? guestCountryFor(type, guestCountry(resolveTrustedClientIp(req) ?? undefined)) : undefined;
    if (country || await dailyChallengeAttempts.underWay(req.guest!.id, type)) return country;
  }
  throw new NotFoundError('Daily challenge not available');
}

export const guestController = {
  async createSession(req: Request, res: Response): Promise<void> {
    const body = (req.validated.body ?? {}) as z.infer<typeof createGuestSessionSchema>;
    const rawDevice = req.headers['x-client-instance-id'];
    const deviceId = Array.isArray(rawDevice) ? rawDevice[0] : rawDevice;
    const session = await guestService.createSession({
      locale: body.locale ?? null,
      ip: resolveTrustedClientIp(req) ?? null,
      deviceId: typeof deviceId === 'string' ? deviceId : null,
    });
    res.status(201).json({ token: session.token, guest_id: session.guestId });
  },

  /**
   * Friend lobbies: resolves (or, when provisioning is on, creates) the users row
   * behind this guest token BEFORE the socket connects, so the client knows its
   * user id, name and kit up front. Zero balances, no account_created event.
   */
  async principal(req: Request, res: Response): Promise<void> {
    // Same drain rule as socket auth: reconnect off refuses every guest principal.
    if (!config.GUEST_LOBBIES_RECONNECT_ENABLED) {
      throw new AuthenticationError('Guest play is not available');
    }
    const clientIp = resolveTrustedClientIp(req) ?? null;
    if (!(await allowGuestOperation(`ip:${bucketIp(clientIp)}`, 'principal'))) {
      throw new RateLimitError('Too many guest sessions from this address');
    }
    // Country is detected once here (socket auth skips geo for a known country).
    const country = guestCountry(clientIp ?? undefined);
    const { user, created } = await usersService.getOrCreateGuest(
      { provider: GUEST_IDENTITY_PROVIDER, subject: req.guest!.id, claims: {} },
      country,
      { allowCreate: config.GUEST_LOBBIES_PROVISIONING_ENABLED },
    );
    res.status(created ? 201 : 200).json({
      user_id: user.id,
      nickname: user.nickname,
      avatar_customization: user.avatar_customization,
      is_guest: true,
    });
  },
  /** Today's real daily set for a guest: same selection rules, no served-history, no completion gate. */
  async createDailySession(req: Request, res: Response): Promise<void> {
    const { challengeType } = req.validated.params as DailyChallengeParam;
    const { locale } = (req.validated.query ?? {}) as { locale?: string };
    // Never the old way, without the server's own record of the play: whether these are open is for the country and its switch to say.
    if (isLocalDaily(challengeType) && !verifiedDailies()) throw new NotFoundError('Daily challenge not available');
    if (verifiedDailies()) {
      // Guests play only Stat Sniper for real (its own guest paper); the other guest sets share the members' pools
      // (Card Detective the members' very cards), so they are not served while the dailies are verified. Beside it the games
      // with questions of the guest's own country, where that is switched on: a set no member is dealt (guest-days.ts).
      const country = challengeType === 'statSniper' ? undefined : await openForGuest(req, challengeType as DailyChallengeType);
      assertVerifiable(challengeType);
      res.json(await dailyChallengeAttempts.start({ kind: 'guest', guestId: req.guest!.id, ...(country && { country }) }, challengeType as DailyChallengeType, locale));
      return;
    }
    res.json(await dailyChallengesService.getGuestChallengeSession(challengeType as DailyChallengeType, locale));
  },

  async getDailyAttempt(req: Request, res: Response): Promise<void> {
    if (!verifiedDailies()) throw new NotFoundError('Attempt not found');
    const { attemptId } = req.validated.params as { attemptId: string };
    res.json(await dailyChallengeAttempts.get({ kind: 'guest', guestId: req.guest!.id }, attemptId));
  },

  async openDailyAttemptItem(req: Request, res: Response): Promise<void> {
    if (!verifiedDailies()) throw new NotFoundError('Attempt not found');
    const { attemptId } = req.validated.params as { attemptId: string };
    const { index } = req.validated.body as { index: number };
    res.json(await dailyChallengeAttempts.open({ kind: 'guest', guestId: req.guest!.id }, attemptId, index));
  },

  async actOnDailyAttempt(req: Request, res: Response): Promise<void> {
    if (!verifiedDailies()) throw new NotFoundError('Attempt not found');
    const { attemptId } = req.validated.params as { attemptId: string };
    const body = req.validated.body as { index: number; version: number; action: AttemptAction };
    res.json(await dailyChallengeAttempts.act({ kind: 'guest', guestId: req.guest!.id }, attemptId, body));
  },

  /** Records the guest's best score for the day. No coins, XP, streak or leaderboard row. */
  async completeDaily(req: Request, res: Response): Promise<void> {
    if (verifiedDailies()) attemptRequired();
    const { challengeType } = req.validated.params as DailyChallengeParam;
    if (isLocalDaily(challengeType)) throw new NotFoundError('Daily challenge not available');
    const body = req.validated.body as CompleteDailyChallengeBody;
    res.json(await dailyChallengesService.completeChallengeForGuest(req.guest!.id, challengeType as DailyChallengeType, body.score));
  },

  async passChainLink(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as { puzzleId: string; fromPlayerId: string; text: string; locale?: string };
    // Only today's frozen guest puzzles: a stored puzzle id must not become a permanent lookup oracle.
    if (!(await dailyChallengesService.isGuestPuzzleToday(body.puzzleId))) throw new NotFoundError('Puzzle not found');
    res.json(await dailyChallengesService.linkPassChain(`guest:${req.guest!.id}`, body, body.locale));
  },

  /** Public projection of the day's board (no ids), what the other daily pages show visitors; cached briefly. */
  async statSniperLeaderboard(_req: Request, res: Response): Promise<void> {
    res.json(await publicStatSniperBoard());
  },
};

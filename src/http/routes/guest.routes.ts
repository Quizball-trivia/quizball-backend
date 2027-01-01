import { isRankedAdmissionOn } from '../../modules/rank/rank.games.js';
import { guestCountry } from '../../modules/guest/guest-country.js';
import { config } from '../../core/config.js';
import { isRoomGameEnabled } from '../../modules/room/room.config.js';
import { Router, type Request } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { guestJourneyController, journeyActivitySchema } from '../../modules/guest/guest-journey.controller.js';
import { guestHttpBudget, requireGuestHttpEnabled } from '../middleware/guest-http-budget.js';
import { validate } from '../middleware/validate.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { bucketIp, ipv6Prefix64 } from '../../core/ip-bucket.js';
import { AuthenticationError } from '../../core/errors.js';
import { GUEST_TOKEN_HEADER, GUEST_TOKEN_SHAPE, createGuestSessionSchema, guestAuthMiddleware, guestController } from '../../modules/guest/index.js';
import { attemptActBodySchema, attemptIdParamSchema, attemptOpenBodySchema } from '../../modules/daily-challenges/verified/attempt.service.js';
import { completeDailyChallengeBodySchema, dailyChallengeLocaleQuerySchema, dailyChallengeParamSchema, passChainLinkBodySchema } from '../../modules/daily-challenges/index.js';
import { publicStandingsService } from '../../modules/public/public-standings.service.js';
import { playPopularityService } from '../../modules/public/play-popularity.service.js';
import { zoneCategoryCatalog } from '../../modules/room/games/zone-match/zone-match.categories.js';
import { rankService } from '../../modules/rank/rank.service.js';
import { guestTokenHash } from '../../modules/guest/guest-journey.repo.js';
import { claimPracticeLongshot } from '../../modules/sky-shot/sky-shot.claim.js';

/**
 * Public play without an account. Budgets, in order: an aggregate per-address
 * budget on every guest call (before any lookup), then authentication, then a
 * per-guest budget keyed by the VERIFIED guest id. IPv6 is bucketed by /64 so
 * one host cannot rotate through a subnet. Redis shares the counters across
 * replicas and restarts; the global API limiter still applies.
 */
export function ipBucket(req: Request): string {
  return bucketIp(resolveTrustedClientIp(req));
}
export { ipv6Prefix64 };
const mintLimiter = guestHttpBudget('mint', 30, ipBucket);
const standingsLimiter = guestHttpBudget('standings', 300, ipBucket);
// Served from the replica's own copy: an unreachable counter must not hide it.
const playPopularityLimiter = guestHttpBudget('play-popularity', 300, ipBucket, 'allow');
const zoneCategoriesLimiter = guestHttpBudget('zone-categories', 300, ipBucket, 'allow');
// Its own budget: the page board and the in-game board refresh together while a guest plays.
const statSniperBoardLimiter = guestHttpBudget('stat-sniper-board', 600, ipBucket);
const guestIpLimiter = guestHttpBudget('ip', 600, ipBucket);
const guestTokenLimiter = guestHttpBudget('principal', 240, (req) => req.guest?.id ?? ipBucket(req));

/** Cheap shape check before any database work; malformed headers never reach a lookup. */
function requireTokenShape(req: Request, _res: unknown, next: (error?: unknown) => void): void {
  const raw = req.headers[GUEST_TOKEN_HEADER];
  const token = Array.isArray(raw) ? raw[0] : raw;
  next(token && GUEST_TOKEN_SHAPE.test(token) ? undefined : new AuthenticationError('Missing guest token'));
}

const router = Router();
// Only capabilities the installed client can use. Do not send IPs or persist location.
router.get('/mobile', guestIpLimiter, (req, res) => {
  const isGeorgia = guestCountry(resolveTrustedClientIp(req)) === 'GE';
  const zoneBot = config.ZONE_MATCH_BOT_ENABLED && isRoomGameEnabled('zone_match');
  res.set('Cache-Control', 'private, no-store').json({
    zoneBot, zoneRated: isRankedAdmissionOn('zone_match'), zoneQueue: zoneBot && config.ZONE_MATCH_QUEUE_ENABLED, isGeorgia,
    disabledRooms: config.ROOM_GAMES_DISABLED ?? [],
  });
});
// Counts per game for the Play page's order: the same for every visitor and for members' pages too, so it is not
// behind the guest-play switch below.
router.get('/play-popularity', playPopularityLimiter, async (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(await playPopularityService.get());
});
// The Quiz Match categories players may choose before the search (names and art only); members use it too.
router.get('/zone-match/categories', zoneCategoriesLimiter, async (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  // Kept for every visitor alike, so without what only one country sees.
  const { own: _own, ownFilling: _filling, ...forAll } = await zoneCategoryCatalog.get();
  res.json(forAll);
});
router.use(requireGuestHttpEnabled);
router.post('/session', mintLimiter, validate({ body: createGuestSessionSchema }), guestController.createSession);
router.get('/standings', standingsLimiter, async (_req, res) => { res.json(await publicStandingsService.get()); });
// Public like the standings: the Aproximado page shows every visitor today's board (registered before the token-only router).
router.get('/daily-challenges/stat-sniper/leaderboard', statSniperBoardLimiter, guestController.statSniperLeaderboard);

// Friend lobbies: the principal behind a token (rate-limited like every guest call).
router.post('/principal', guestIpLimiter, requireTokenShape, guestAuthMiddleware, guestTokenLimiter, guestController.principal);
// Season 3: what this guest session would bring to an account at sign-up (its provisional ranks and held coins), for
// the sign-up screen's "Add your guest progress" line. Null when there is nothing.
router.get('/rank-progress', guestIpLimiter, requireTokenShape, guestAuthMiddleware, guestTokenLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await rankService.guestProgress(req.guest!.id));
});
router.post('/rank-progress/skip', guestIpLimiter, requireTokenShape, guestAuthMiddleware, guestTokenLimiter, async (req, res) => {
  await rankService.declineGuestProgress(req.guest!.id);
  res.status(204).end();
});
router.post('/journey/activity', guestIpLimiter, requireTokenShape, guestAuthMiddleware, guestTokenLimiter, validate({ body: journeyActivitySchema }), guestJourneyController.activity);
router.post('/journey/link', guestIpLimiter, requireTokenShape, authMiddleware, guestJourneyController.link);
router.post('/journey/member-activity', guestIpLimiter, authMiddleware, validate({ body: journeyActivitySchema }), guestJourneyController.memberActivity);
// A visitor's practice Longshot (its own per-tab session, never the linked one) starts the new account's streak: the
// day they already played counts as the account's, once. The score never moves (see sky-shot.claim). Same guard as the
// link: the token's shape, the member's session, and the account the browser believes it is signed in as.
router.post('/practice/sky-shot/claim', guestIpLimiter, requireTokenShape, authMiddleware, async (req, res) => {
  const hash = guestTokenHash(req.headers[GUEST_TOKEN_HEADER]);
  if (!hash || req.user!.is_guest || req.headers['x-journey-member-id'] !== req.user!.id) throw new AuthenticationError('Invalid practice claim');
  res.setHeader('Cache-Control', 'private, no-store');
  const ref = await claimPracticeLongshot(req.user!.id, hash);
  res.json({ claimed: ref !== null, ref });
});
const daily = Router();
daily.use(guestIpLimiter, requireTokenShape, guestAuthMiddleware, guestTokenLimiter);
daily.post('/pass-chain/link', validate({ body: passChainLinkBodySchema }), guestController.passChainLink);
daily.get('/attempts/:attemptId', validate({ params: attemptIdParamSchema }), guestController.getDailyAttempt);
daily.post('/attempts/:attemptId/open', validate({ params: attemptIdParamSchema, body: attemptOpenBodySchema }), guestController.openDailyAttemptItem);
daily.post('/attempts/:attemptId/act', validate({ params: attemptIdParamSchema, body: attemptActBodySchema }), guestController.actOnDailyAttempt);
daily.post('/:challengeType/session', validate({ params: dailyChallengeParamSchema, query: dailyChallengeLocaleQuerySchema }), guestController.createDailySession);
daily.post('/:challengeType/complete', validate({ params: dailyChallengeParamSchema, body: completeDailyChallengeBodySchema }), guestController.completeDaily);
router.use('/daily-challenges', daily);

export { router as guestRoutes };

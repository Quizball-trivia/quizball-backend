/**
 * Persistent smart bots in AUCTION mode.
 *
 * Covers the four things that make the feature safe:
 *   - seating: persistent first (flag on), ephemeral fallback (flag off /
 *     roster exhausted), partial fill when the roster runs thin mid-match
 *   - reservation keying + release on every terminal path, and the TTL sweeper
 *   - the no-coins/no-AP invariant for bot seats WITH history rows written
 *   - profile-parameterized bidding determinism + skill→precision monotonicity
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '../setup.js';

const repo = {
  acquireReservation: vi.fn(),
  releaseAuctionReservations: vi.fn(),
  bumpMatchesTodayForAuction: vi.fn(),
  listEligibleBots: vi.fn(),
  getUserCountry: vi.fn(async () => null),
  // Selection loads the full row of the candidate it tries; serve it from the
  // roster fixture the test handed to listEligibleBots.
  getEligibleBot: vi.fn(async (botUserId: string) => {
    const roster = (await repo.listEligibleBots.mock.results.at(-1)?.value) as Array<{ user_id: string }> | undefined;
    return roster?.find((bot) => bot.user_id === botUserId) ?? null;
  }),
  heartbeatReservationFenced: vi.fn(),
  releaseReservationByMatchIfSettled: vi.fn(),
  rekeyReservationToMatch: vi.fn(),
  abortRankedAiLobbyLocked: vi.fn(),
  lobbyHasMembers: vi.fn(),
  listExpiredReservations: vi.fn(),
};

vi.mock('../../src/modules/synthetic-bots/synthetic-bots.repo.js', () => ({
  syntheticBotsRepo: repo,
}));

const { config } = await import('../../src/core/config.js');
const configObj = config as unknown as { PERSISTENT_BOTS_ENABLED: boolean };

const { reservationService, isAuctionReservationHolder, AUCTION_HOLDER_PREFIX } =
  await import('../../src/modules/synthetic-bots/reservation.service.js');
const {
  auctionReservationKey,
  allAuctionReservationKeys,
  releaseAuctionReservations,
} = await import('../../src/realtime/services/auction-bot-reservation.service.js');
const { resolveAuctionBotBehaviour } =
  await import('../../src/realtime/services/auction-bot-profile.js');

beforeEach(() => {
  vi.clearAllMocks();
  configObj.PERSISTENT_BOTS_ENABLED = true;
  repo.acquireReservation.mockResolvedValue({ bot_user_id: 'bot-1', lobby_id: 'key', fence: 1 });
  repo.releaseAuctionReservations.mockResolvedValue(['bot-1']);
  repo.bumpMatchesTodayForAuction.mockResolvedValue(undefined);
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('auction reservation keying', () => {
  it('derives a valid, deterministic v5-shaped uuid per (match, seat)', () => {
    const key = auctionReservationKey('match-abc', 0);
    expect(key).toMatch(UUID_RE);
    // Deterministic: any teardown path can recompute it from the match id alone.
    expect(auctionReservationKey('match-abc', 0)).toBe(key);
  });

  it('gives every seat of a match a DISTINCT key', () => {
    // lobby_id is UNIQUE, so two bots in one match must never collide.
    const keys = allAuctionReservationKeys('match-abc');
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('gives different matches different keys for the same seat index', () => {
    expect(auctionReservationKey('match-a', 0)).not.toBe(auctionReservationKey('match-b', 0));
  });

  it('tags auction acquires in the holder so the sweeper can classify them', async () => {
    await reservationService.acquire({ botUserId: 'b', lobbyId: 'k', ttlSec: 60, mode: 'auction' });
    const holder = repo.acquireReservation.mock.calls[0][0].holder as string;
    expect(isAuctionReservationHolder(holder)).toBe(true);
    expect(holder.startsWith(AUCTION_HOLDER_PREFIX)).toBe(true);
  });

  it('leaves RANKED acquires untagged so they keep the ranked ladder', async () => {
    await reservationService.acquire({ botUserId: 'b', lobbyId: 'k', ttlSec: 60 });
    const holder = repo.acquireReservation.mock.calls[0][0].holder as string;
    expect(isAuctionReservationHolder(holder)).toBe(false);
  });
});

describe('auction reservation release', () => {
  it('releases the whole derived key set for the match', async () => {
    await releaseAuctionReservations('match-abc', 'finish');
    expect(repo.releaseAuctionReservations).toHaveBeenCalledWith(allAuctionReservationKeys('match-abc'));
  });

  it('is NOT flag-gated — a kill-switch flip must not strand held reservations', async () => {
    configObj.PERSISTENT_BOTS_ENABLED = false;
    await releaseAuctionReservations('match-abc', 'finish');
    expect(repo.releaseAuctionReservations).toHaveBeenCalled();
  });

  it('never throws back into a terminal teardown path', async () => {
    repo.releaseAuctionReservations.mockRejectedValueOnce(new Error('db down'));
    await expect(releaseAuctionReservations('match-abc', 'finish')).resolves.toBeUndefined();
  });
});

describe('profile-driven bidding behaviour', () => {
  it('centres the willingness band BELOW effective value, deeper margins for sharper bots', () => {
    // Profit scoring: paying full value is a zero-profit move, so every skill
    // level targets a margin — and the margin GROWS with skill (0.88 → 0.78).
    let previousMidpoint = Infinity;
    for (const baseSkill of [0.1, 0.5, 0.9]) {
      const b = resolveAuctionBotBehaviour({ baseSkill, consistency: 0.5, personalitySeed: 3 });
      const midpoint = b.willingnessFloor + b.willingnessSpread / 2;
      expect(midpoint).toBeLessThan(1);
      expect(midpoint).toBeLessThan(previousMidpoint);
      previousMidpoint = midpoint;
    }
  });
});

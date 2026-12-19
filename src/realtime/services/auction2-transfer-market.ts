import { logger } from '../../core/logger.js';
import { activeRelease, draftPacks } from '../../modules/draft/draft.content.js';
import { dealTransferOffers, type TransferMarket } from '../../modules/auction/v2/auction2.transfers.js';
import type { ResolvedAuctionEngineContext } from '../../modules/auction/auction-context.js';
import type { Auction2MatchState } from '../../modules/auction/v2/auction2.types.js';

/**
 * The squads the January transfer window spins from: Football Draft's active pack (about 3 MB, read once per process
 * and shared). Loaded in the background; a match whose window comes before the pack is in memory simply deals its
 * spins at the next step of the replay, and one that never gets it has a window with nothing on offer.
 */
const REFRESH_MS = 60 * 60_000;
/** After a failed load, wait this long before the next try (every advance timer asks). */
const RETRY_MS = 5 * 60_000;
let market: { value: TransferMarket; at: number } | null = null;
let loading: Promise<void> | null = null;
let failedAt: number | null = null;

export function warmTransferMarket(now = Date.now()): void {
  if (loading || (market && now - market.at < REFRESH_MS)) return;
  // A failed load (first or refresh) waits before the next try; a stale market keeps serving meanwhile.
  if (failedAt !== null && now - failedAt < RETRY_MS) return;
  loading = activeRelease()
    .then((release) => draftPacks.get(release))
    .then((universe) => {
      market = { value: { leagues: universe.leagues, spin: (leagueId, era, seed, used) => universe.spin(leagueId, era, seed, used) }, at: Date.now() };
      failedAt = null;
    })
    .catch((error: unknown) => {
      failedAt = Date.now();
      logger.warn({ error }, 'Auction 2.0 transfer window: the Draft pack could not be loaded');
    })
    .finally(() => {
      loading = null;
    });
}

/** Tests only. */
export function setTransferMarketForTests(value: TransferMarket | null): void {
  market = value ? { value, at: Date.now() } : null;
  failedAt = null;
}

/**
 * Deals the spins of a league's window (set up when the league started) as soon as the pack is in memory. Never
 * opens a window, and never deals at the step that closes it: a spin nobody had time to see is no spin.
 */
export function prepareTransferWindow(state: Auction2MatchState, context: ResolvedAuctionEngineContext): Auction2MatchState {
  const window = state.transferWindow;
  if (!window || window.offers || window.deals || !market) return state;
  return dealTransferOffers(state, market.value, `${state.matchId}|${context.createId('round')}`);
}

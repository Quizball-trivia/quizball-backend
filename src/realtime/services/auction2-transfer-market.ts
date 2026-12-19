import { logger } from '../../core/logger.js';
import { activeRelease, draftPacks } from '../../modules/draft/draft.content.js';
import { dealTransferOffers, openTransferWindow, type TransferMarket } from '../../modules/auction/v2/auction2.transfers.js';
import type { ResolvedAuctionEngineContext } from '../../modules/auction/auction-context.js';
import type { Auction2MatchState } from '../../modules/auction/v2/auction2.types.js';

/**
 * The squads the January transfer window spins from: Football Draft's active pack (about 3 MB, read once per process
 * and shared). Loaded in the background; a match whose window comes before the pack is in memory simply deals its
 * spins at the next step of the replay, and one that never gets it has a window with nothing on offer.
 */
const REFRESH_MS = 60 * 60_000;
let market: { value: TransferMarket; at: number } | null = null;
let loading: Promise<void> | null = null;

export function warmTransferMarket(now = Date.now()): void {
  if (loading || (market && now - market.at < REFRESH_MS)) return;
  loading = activeRelease()
    .then((release) => draftPacks.get(release))
    .then((universe) => {
      market = { value: { leagues: universe.leagues, spin: (leagueId, era, seed, used) => universe.spin(leagueId, era, seed, used) }, at: Date.now() };
    })
    .catch((error: unknown) => {
      logger.warn({ error }, 'Auction 2.0 transfer window: the Draft pack could not be loaded');
    })
    .finally(() => {
      loading = null;
    });
}

/** Tests only. */
export function setTransferMarketForTests(value: TransferMarket | null): void {
  market = value ? { value, at: Date.now() } : null;
}

/** Opens the window of a league that has just started, and deals its spins as soon as the pack is in memory. */
export function prepareTransferWindow(state: Auction2MatchState, context: ResolvedAuctionEngineContext): Auction2MatchState {
  const opened = openTransferWindow(state);
  if (!opened.transferWindow || opened.transferWindow.offers || !market) return opened;
  return dealTransferOffers(opened, market.value, `${opened.matchId}|${context.createId('round')}`);
}

import { products as deviceProducts, platformSchema } from './native-receipts.js';
import { config as deviceConfig } from '../../core/config.js';
import { NotFoundError } from '../../core/errors.js';
import { assertCapability } from '../users/capabilities.js';
import type { Request, Response } from 'express';
import { storeService } from './store.service.js';
import { cratesService, crateRequestCountry } from './crates.service.js';
import { assertRealMoneyEnabled, realMoneyService } from './real-money.service.js';
import { pricingCountryForRequest } from './price-tier.js';
import { isSeason3ItemsEnabled } from './game-items.js';
import type {
  CreateCheckoutBody,
  PurchaseWithCoinsBody,
  DevGrantSelfBody,
  ListStoreTransactionsQuery,
  ManualAdjustmentBody,
  RealMoneyOffersQuery,
  RealMoneyPurchaseParams,
  OpenCrateBody,
  CrateIntentBody,
  OpenCrateParams,
  CrateHistoryQuery,
} from './store.schemas.js';

// This affects catalogue visibility only. Stripe's own checkout gate and
// provider verification are independent of any client header.
function nativeCatalogue(req: Request) {
  const target = platformSchema.safeParse(req.headers['x-quizball-platform']);
  if (!target.success) return undefined;
  const mapped = deviceConfig.REAL_MONEY_ENABLED ? deviceProducts(target.data) : [];
  return new Set(mapped.map((p) => p.slug));
}

export const storeController = {
  async listProducts(_req: Request, res: Response): Promise<void> {
    res.vary('x-quizball-platform');
    const catalog = nativeCatalogue(_req);
    const result = catalog ? await storeService.listProducts(catalog) : await storeService.listProducts();
    res.json(result);
  },

  async createCheckout(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as CreateCheckoutBody;
    const result = await storeService.createCheckoutSession(req.user!.id, body.productSlug, {
      user: req.user!,
      quoteHash: body.quoteHash,
      // Only Season 3 prices by country; the legacy checkout makes no country lookup.
      pricing: isSeason3ItemsEnabled() ? { country: await pricingCountryForRequest(req, req.user!.id), standard: body.tier === 'standard' } : undefined,
      choice: body.choice ?? null,
      locale: body.locale,
      replaces: body.replaces,
    });
    res.json(result);
  },

  async listRealMoneyOffers(req: Request, res: Response): Promise<void> {
    // Switched off: refused before the country lookup, which can send the caller's address to the geo provider.
    if (!isSeason3ItemsEnabled()) throw new NotFoundError('Store product not found');
    const catalog = nativeCatalogue(req);
    if (catalog) {
      if (!catalog.size) return void res.json({ tier: 'standard', offers: [] });
      res.json(await realMoneyService.listOffers(req.user!.id, { country: null, standard: true }, catalog));
      return;
    }
    assertRealMoneyEnabled();
    const query = req.validated.query as RealMoneyOffersQuery;
    const country = await pricingCountryForRequest(req, req.user!.id);
    res.json(await realMoneyService.listOffers(req.user!.id, { country, standard: query.tier === 'standard' }));
  },

  async listStarPacks(req: Request, res: Response): Promise<void> {
    if (!isSeason3ItemsEnabled()) throw new NotFoundError('Store product not found');
    // One address, another answer per account and platform.
    res.vary('x-quizball-platform');
    res.set('Cache-Control', 'private, no-store');
    // The phone app gets those for coins (and what is the player's already), never one for money: that goes through its own store.
    if (nativeCatalogue(req)) {
      const list = await realMoneyService.listStarPacks(req.user!.id, { country: null, standard: true });
      return void res.json({ ...list, offers: list.offers.filter((offer) => offer.coinPrice !== null || offer.claimed) });
    }
    const query = req.validated.query as RealMoneyOffersQuery;
    const country = await pricingCountryForRequest(req, req.user!.id);
    res.json(await realMoneyService.listStarPacks(req.user!.id, { country, standard: query.tier === 'standard' }));
  },

  async getRealMoneyPurchase(req: Request, res: Response): Promise<void> {
    const params = req.validated.params as RealMoneyPurchaseParams;
    const purchase = await realMoneyService.getPurchaseStatus(req.user!.id, params.sessionId);
    const wallet = await storeService.getWallet(req.user!.id);
    res.json({ ...purchase, wallet });
  },

  async purchaseWithCoins(req: Request, res: Response): Promise<void> {
    assertCapability(req.user!, 'wallet');
    const body = req.validated.body as PurchaseWithCoinsBody;
    const result = await storeService.purchaseWithCoins(req.user!.id, body.productSlug, { requestId: body.requestId, maxPrice: body.maxPrice });
    res.json(result);
  },

  async listCrates(req: Request, res: Response): Promise<void> {
    res.json(await cratesService.listCrates(req.user!.id, { requestCountry: () => crateRequestCountry(req) }));
  },

  async createCrateIntent(req: Request, res: Response): Promise<void> {
    assertCapability(req.user!, 'wallet');
    const { crateId } = req.validated.params as OpenCrateParams;
    const { version } = req.validated.body as CrateIntentBody;
    res.json(await cratesService.createIntent(req.user!.id, crateId, { version, requestCountry: () => crateRequestCountry(req) }));
  },

  async listPendingCrateIntents(req: Request, res: Response): Promise<void> {
    res.json(await cratesService.listPending(req.user!.id));
  },

  async openCrate(req: Request, res: Response): Promise<void> {
    assertCapability(req.user!, 'wallet');
    const { crateId } = req.validated.params as OpenCrateParams;
    const body = req.validated.body as OpenCrateBody;
    res.json(await cratesService.openCrate(req.user!.id, crateId, { ...body, requestCountry: () => crateRequestCountry(req) }));
  },

  async listCrateHistory(req: Request, res: Response): Promise<void> {
    const { limit } = req.validated.query as CrateHistoryQuery;
    res.json(await cratesService.listHistory(req.user!.id, limit));
  },

  async getWallet(req: Request, res: Response): Promise<void> {
    const wallet = await storeService.getWallet(req.user!.id);
    res.json(wallet);
  },

  async getInventory(req: Request, res: Response): Promise<void> {
    const result = await storeService.getInventory(req.user!.id);
    res.json(result);
  },

  async createManualAdjustment(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as ManualAdjustmentBody;
    const result = await storeService.applyManualAdjustment(req.user!.id, body);
    res.json(result);
  },

  async createDevSelfGrant(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as DevGrantSelfBody;
    const result = await storeService.applyDevSelfGrant(req.user!.id, body);
    res.json(result);
  },

  async listTransactions(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as ListStoreTransactionsQuery;
    const result = await storeService.listTransactions(query);
    res.json(result);
  },
};

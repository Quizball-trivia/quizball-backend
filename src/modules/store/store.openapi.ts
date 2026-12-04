import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import {
  createCheckoutBodySchema,
  createCheckoutResponseSchema,
  devGrantSelfBodySchema,
  devGrantSelfResponseSchema,
  listStoreTransactionsQuerySchema,
  listStoreTransactionsResponseSchema,
  manualAdjustmentBodySchema,
  manualAdjustmentResponseSchema,
  resetTicketWindowBodySchema,
  resetTicketWindowResponseSchema,
  purchaseWithCoinsBodySchema,
  purchaseWithCoinsResponseSchema,
  realMoneyOffersQuerySchema,
  realMoneyOffersResponseSchema,
  realMoneyPurchaseParamsSchema,
  realMoneyPurchaseStatusResponseSchema,
  storeInventoryResponseSchema,
  storeProductsResponseSchema,
  storeTransactionLogResponseSchema,
  storeWalletResponseSchema,
  cratesListResponseSchema,
  openCrateBodySchema,
  openCrateParamsSchema,
  openCrateResponseSchema,
  crateHistoryQuerySchema,
  crateHistoryResponseSchema,
  crateIntentBodySchema,
  crateIntentResponseSchema,
  cratePendingResponseSchema,
  coinBundleParamsSchema,
  coinBundlePurchaseBodySchema,
  coinBundlePurchaseResponseSchema,
  coinBundlesResponseSchema,
} from './store.schemas.js';
import { earnItemsResponseSchema } from '../items/items.controller.js';

export function registerStoreOpenApi(registry: OpenAPIRegistry): void {
  registry.register('StoreProductsResponse', storeProductsResponseSchema);
  registry.register('EarnItemsResponse', earnItemsResponseSchema);
  registry.register('StoreWalletResponse', storeWalletResponseSchema);
  registry.register('StoreInventoryResponse', storeInventoryResponseSchema);
  registry.register('CreateCheckoutResponse', createCheckoutResponseSchema);
  registry.register('PurchaseWithCoinsResponse', purchaseWithCoinsResponseSchema);
  registry.register('ManualAdjustmentResponse', manualAdjustmentResponseSchema);
  registry.register('StoreTransactionLogResponse', storeTransactionLogResponseSchema);
  registry.register('ListStoreTransactionsResponse', listStoreTransactionsResponseSchema);

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/products',
    summary: 'List active store products',
    tags: ['Store'],
    responses: {
      200: { description: 'Active store products', schema: storeProductsResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/earn',
    summary: 'Season 3: items earned, not bought (path, your progress, owned share)',
    tags: ['Store'],
    responses: {
      200: { description: 'Earn-only items (empty while Season 3 items are off)', schema: earnItemsResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/checkout',
    summary: 'Create Stripe checkout session',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    body: createCheckoutBodySchema,
    responses: {
      200: { description: 'Checkout URL created (Season 3: with the quote it charges for)', schema: createCheckoutResponseSchema },
      400: { description: 'Season 3 product without quoteHash, or without a valid pick (choice)', schema: errorResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Guests cannot buy (CAPABILITY_REQUIRED); the cash switch is off (feature_disabled)', schema: errorResponseSchema },
      404: { description: 'Product not found', schema: errorResponseSchema },
      409: { description: 'The quote changed (price_changed, details.quote), the item is unavailable, or a once-only bundle was already bought (already_claimed)', schema: errorResponseSchema },
      502: { description: 'Stripe checkout creation failed', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/real-money/offers',
    summary: "Season 3 coin packs and bundles in the request country's price tier, with what each gives this account now",
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    query: realMoneyOffersQuerySchema,
    responses: {
      200: { description: 'Offers with their quotes', schema: realMoneyOffersResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'The cash switch is off (feature_disabled)', schema: errorResponseSchema },
      404: { description: 'Season 3 items are off', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/real-money/purchases/{sessionId}',
    summary: "The caller's Season 3 purchase by its Checkout session id",
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    pathParams: realMoneyPurchaseParamsSchema,
    responses: {
      200: { description: 'Purchase status, its quote and (once paid) what was granted', schema: realMoneyPurchaseStatusResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'No such purchase for this account', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/purchase-coins',
    summary: 'Purchase non-coin-pack products with coin balance',
    description: 'Game items (helpline, helpline_pack, cosmetic, cosmetic_bundle) require requestId: a retry with the same id returns the first receipt (replayed: true) and never charges twice. Legacy types ignore requestId.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    body: purchaseWithCoinsBodySchema,
    responses: {
      200: { description: 'Product purchased with coins', schema: purchaseWithCoinsResponseSchema },
      400: { description: 'Insufficient coins or invalid product type', schema: errorResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Product not found', schema: errorResponseSchema },
      409: { description: 'Game items: already_owned, item_unavailable, price_changed (above maxPrice), request_id_reused. Season 3 avatar parts: already_owned, price_changed (above maxPrice)', schema: errorResponseSchema },
    },
  });

  registry.register('CoinBundlesResponse', coinBundlesResponseSchema);
  registry.register('CoinBundlePurchaseResponse', coinBundlePurchaseResponseSchema);

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/bundles',
    summary: 'Season 3 coin bundles with this member\'s price',
    description: 'Each bundle\'s list price, its lines (fixed, then the options on offer) with what the member owns, and the price for this member: floor(listPrice × value of the lines not owned / value of every line). A bundle with a pick has one quote per option (choices); quote is the option the member owns least of. price is null when every line is owned (not sold). claimed: a once-only bundle already had (cash or coins); checkoutOpen: a cash checkout of it is still open.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Coin bundles for this member', schema: coinBundlesResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Season 3 items are off (feature_disabled)', schema: errorResponseSchema },
      409: { description: 'Another account is signed in (account_mismatch)', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/bundles/{slug}/purchase',
    summary: 'Buy a coin bundle (one charge per requestId)',
    description: 'Under the member\'s wallet lock: a known requestId returns its first receipt (replayed: true; the same slug and choice only). Otherwise every check runs before anything is written, so a refusal charges nothing and the same requestId may be sent again. Only the lines not owned are charged and granted; coins are never paid out. Once-only bundles share their claim with the cash bundle of the same id.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    pathParams: coinBundleParamsSchema,
    body: coinBundlePurchaseBodySchema,
    responses: {
      200: { description: 'The receipt and the wallet after it', schema: coinBundlePurchaseResponseSchema },
      400: { description: 'Not enough coins (not_enough_coins); pick missing, not an option, or given for a bundle without one (VALIDATION_ERROR)', schema: errorResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Guests cannot buy (CAPABILITY_REQUIRED)', schema: errorResponseSchema },
      404: { description: 'Season 3 items are off (feature_disabled), or no such bundle', schema: errorResponseSchema },
      409: { description: 'Everything owned (already_owned), once-only bundle already had (already_claimed), a cash checkout of it still open (CONFLICT, details.reason checkout_open), price above maxPrice (price_changed, details.price), a line off sale (item_unavailable) or earned (earn_only), requestId used for another purchase (request_id_reused), another account signed in (account_mismatch)', schema: errorResponseSchema },
    },
  });

  registry.register('CratesListResponse', cratesListResponseSchema);
  registry.register('OpenCrateResponse', openCrateResponseSchema);
  registry.register('CrateHistoryResponse', crateHistoryResponseSchema);
  registry.register('CrateIntentResponse', crateIntentResponseSchema);
  registry.register('CratePendingResponse', cratePendingResponseSchema);

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/crates',
    summary: 'Season 3 crates: what each can give and its tier odds, for this member',
    description: 'Items are listed common to epic; the legendary tier is never named (special: its chance and count only). Where crates are refused (account or trusted request country blocked, or neither known) blocked is true and crates is empty.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Crates for this member', schema: cratesListResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Crates are off: flag or runtime switch (feature_disabled)', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/crates/history',
    summary: "The member's own crate opens, newest first",
    description: 'Readable while the runtime switch is off or the country is refused.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    query: crateHistoryQuerySchema,
    responses: {
      200: { description: 'Receipts (prize as it was when opened)', schema: crateHistoryResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Crates are off (feature_disabled)', schema: errorResponseSchema },
      422: { description: 'Invalid limit (1-50)', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/crates/pending',
    summary: "The member's confirmed crate opens that have not settled",
    description: 'For recovery after a lost reply. Readable while the runtime switch is off or the country is refused; an open of a pending intent is then refused (and the refusal stored), never charged.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Pending intents, oldest first', schema: cratePendingResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Crates are off (feature_disabled)', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/crates/{crateId}/intent',
    summary: 'Start a crate open: the requestId to open it with',
    description: "Returns the member's pending intent for this crate, or makes one (at most one pending per member and crate, served under the member's wallet lock, so every tab and device gets the same requestId). Same checks as an open except funds; no coins move. Once an open settles it (opened or refused), the next call makes a new one.",
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    pathParams: openCrateParamsSchema,
    body: crateIntentBodySchema,
    responses: {
      200: { description: 'The pending intent', schema: crateIntentResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Guests cannot buy (CAPABILITY_REQUIRED); refused in this country (item_unavailable, details.reason country_blocked | country_unknown)', schema: errorResponseSchema },
      404: { description: 'Crates are off (feature_disabled), or no such crate', schema: errorResponseSchema },
      409: { description: 'Stale version (price_changed, details.version), crate unavailable (item_unavailable)', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/crates/{crateId}/open',
    summary: 'Open a crate for an intent (server-side draw, one charge per requestId)',
    description: "requestId must come from POST /intent for this crate. Each intent settles once, under the wallet lock: a retry returns the first receipt (replayed: true), even after the crate changed or was switched off, or the same refusal again (details.intent = 'refused'; that requestId is spent, get a new intent). The intent's version is the one opened. replayOnly: never runs a pending intent (409, details.reason intent_pending). An intent for a crate that no longer exists is refused (item_unavailable) on any call. coinsBack is what reached the wallet; coinsToDebt what repaid coin debt.",
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    pathParams: openCrateParamsSchema,
    body: openCrateBodySchema,
    responses: {
      200: { description: 'The receipt and the wallet after it', schema: openCrateResponseSchema },
      400: { description: 'Not enough coins (not_enough_coins)', schema: errorResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Guests cannot buy (CAPABILITY_REQUIRED); refused in this country (item_unavailable, details.reason country_blocked | country_unknown)', schema: errorResponseSchema },
      404: { description: 'Crates are off (feature_disabled), or no such crate', schema: errorResponseSchema },
      409: { description: 'Unknown requestId (CONFLICT, details.reason intent_required), pending with replayOnly (CONFLICT, details.reason intent_pending), stale version (price_changed, details.version), crate unavailable (item_unavailable), or requestId used for another crate (request_id_reused)', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/wallet',
    summary: 'Get authenticated wallet balances',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Wallet balances', schema: storeWalletResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/inventory',
    summary: 'Get authenticated user inventory',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'User inventory', schema: storeInventoryResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/dev/grant-self',
    summary: 'Development-only self wallet grant',
    description: 'Local development helper for quickly granting coins/tickets to the authenticated user.',
    tags: ['Store'],
    security: [{ bearerAuth: [] }],
    body: devGrantSelfBodySchema,
    responses: {
      200: { description: 'Updated wallet after grant', schema: devGrantSelfResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Not available outside local environment', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/admin/adjustments',
    summary: 'Apply manual admin adjustment',
    description: 'Requires admin role',
    tags: ['Store Admin'],
    security: [{ bearerAuth: [] }],
    body: manualAdjustmentBodySchema,
    responses: {
      200: { description: 'Adjustment result', schema: manualAdjustmentResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Insufficient permissions', schema: errorResponseSchema },
      400: { description: 'Invalid adjustment request', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/store/admin/transactions',
    summary: 'List store transaction logs',
    description: 'Requires admin role',
    tags: ['Store Admin'],
    security: [{ bearerAuth: [] }],
    query: listStoreTransactionsQuerySchema,
    responses: {
      200: { description: 'Paginated store transaction logs', schema: listStoreTransactionsResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Insufficient permissions', schema: errorResponseSchema },
    },
  });

  const resetTicketWindowResponseOpenApi = resetTicketWindowResponseSchema.openapi('ResetTicketWindowResponse');
  registry.register('ResetTicketWindowResponse', resetTicketWindowResponseOpenApi);

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/store/admin/reset-ticket-window',
    summary: 'Reset a user ticket-purchase window',
    description: "Requires admin role. Voids the user's completed ticket-pack purchases inside the rolling 24h window so the per-day purchase cap no longer blocks them.",
    tags: ['Store Admin'],
    security: [{ bearerAuth: [] }],
    body: resetTicketWindowBodySchema,
    responses: {
      200: { description: 'Reset result with refreshed wallet', schema: resetTicketWindowResponseOpenApi },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Insufficient permissions', schema: errorResponseSchema },
      404: { description: 'User not found', schema: errorResponseSchema },
    },
  });
}

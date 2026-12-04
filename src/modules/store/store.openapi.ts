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

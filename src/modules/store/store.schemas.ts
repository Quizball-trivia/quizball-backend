import { z } from 'zod';
import { CHECKOUT_LOCALES } from './checkout-locales.js';
import { AVATAR_SLOTS } from '../users/avatar-customization.js';
import {
  COSMETIC_RARITIES,
  COSMETIC_SLOTS,
  PROFILE_COSMETIC_SLOTS,
  PROFILE_ITEMS_GAME,
  STORE_PRODUCT_TYPES,
  STORE_TX_EVENT_TYPES,
  STORE_TX_OUTCOMES,
  ZONE_MATCH_GAME,
} from './store.types.js';

export const i18nMapSchema = z.record(z.string(), z.string()).default({});
export const nullableJsonObjectSchema = z.record(z.string(), z.unknown()).nullable();

export const coinPackMetadataSchema = z.object({
  coins: z.number().int().positive(),
  bonusPercent: z.number().int().min(0).max(100).optional(),
});

export const avatarMetadataSchema = z
  .object({
    avatarKey: z.string().min(1).optional(),
    avatarPartId: z.string().min(1).optional(),
    slot: z.enum(AVATAR_SLOTS).optional(),
    assetUrl: z.string().min(1),
  })
  .refine((metadata) => metadata.avatarKey || metadata.avatarPartId, {
    message: 'Avatar metadata requires avatarKey or avatarPartId',
  })
  .transform((metadata) => ({
    avatarKey: metadata.avatarKey ?? metadata.avatarPartId!,
    avatarPartId: metadata.avatarPartId,
    slot: metadata.slot,
    assetUrl: metadata.assetUrl,
  }));

export const chanceCardMetadataSchema = z.object({
  effect: z.literal('fifty_fifty'),
});

const itemIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

/** A Quiz Match cosmetic (game zone_match) or a profile-wide one (game profile, e.g. card animations). */
export const cosmeticMetadataSchema = z.discriminatedUnion('game', [
  z.object({
    game: z.literal(ZONE_MATCH_GAME),
    slot: z.enum(COSMETIC_SLOTS),
    itemId: itemIdSchema,
    rarity: z.enum(COSMETIC_RARITIES),
  }),
  z.object({
    game: z.literal(PROFILE_ITEMS_GAME),
    slot: z.enum(PROFILE_COSMETIC_SLOTS),
    itemId: itemIdSchema,
    rarity: z.enum(COSMETIC_RARITIES),
  }),
]);

const bundleItemsSchema = z.array(z.string().min(1).max(120)).min(2).max(20);
const discountPercentSchema = z.number().int().min(1).max(90);

export const cosmeticBundleMetadataSchema = z.discriminatedUnion('game', [
  z.object({
    game: z.literal(ZONE_MATCH_GAME),
    bundleId: itemIdSchema,
    slot: z.enum(COSMETIC_SLOTS),
    items: bundleItemsSchema,
    discountPercent: discountPercentSchema,
  }),
  z.object({
    game: z.literal(PROFILE_ITEMS_GAME),
    bundleId: itemIdSchema,
    slot: z.enum(PROFILE_COSMETIC_SLOTS),
    items: bundleItemsSchema,
    discountPercent: discountPercentSchema,
  }),
]);

export const createCheckoutBodySchema = z.object({
  productSlug: z.string().min(1).max(120),
  /** Season 3 packs/bundles: the quote the buyer saw; a different one now refuses (409 price_changed) before Stripe. */
  quoteHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Season 3: 'standard' asks for the standard price whatever the request's country (a card from a standard country). */
  tier: z.enum(['standard']).optional(),
  /** Season 3 bundle with a pick (the Fan Kit's shirt versions): the offer's choice slug. */
  choice: z.string().min(1).max(160).optional(),
  /** Season 3: the buyer's language, for Stripe's page and the withdrawal-waiver line above its pay button. */
  locale: z.enum(CHECKOUT_LOCALES).optional(),
  /** Ignored (the waiver is shown on Stripe's page and recorded when the payment completes); kept for older clients. */
  withdrawalWaiver: z.boolean().optional(),
  /** Auction packs: the open checkouts the page saw before Buy (GET /auction/packs/mine); only these may be replaced. */
  replaces: z.array(z.string().uuid()).max(50).optional(),
});

export const realMoneyOffersQuerySchema = z.object({
  tier: z.enum(['standard']).optional(),
});

/** Start a crate open: the crate version the player was shown and confirmed. */
export const crateIntentBodySchema = z.object({ version: z.number().int().positive() });
/**
 * Open a store crate for a request id from POST /intent (a retry never opens twice). `replayOnly` never runs a pending
 * intent: recovery uses it to fetch the receipt of an open that may have been paid.
 */
export const openCrateBodySchema = z.object({
  requestId: z.string().uuid().transform((value) => value.toLowerCase()),
  version: z.number().int().positive(),
  replayOnly: z.boolean().optional(),
});
export const openCrateParamsSchema = z.object({ crateId: z.string().min(1).max(40) });
export const crateHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const purchaseWithCoinsBodySchema = z.object({
  productSlug: z.string().min(1).max(120),
  /** Purchase intent, game items and Star Packs (required there; ignored for the legacy types): the same id never charges twice. */
  requestId: z.string().uuid().transform((value) => value.toLowerCase()).optional(),
  /** Game items, Star Packs and Season 3 avatar parts: refuse (409 price_changed) instead of charging more than this, e.g. the price the player saw. */
  maxPrice: z.number().int().positive().optional(),
});

export const storeProductTypeSchema = z.enum(STORE_PRODUCT_TYPES);

export const storeTxEventTypeSchema = z.enum(STORE_TX_EVENT_TYPES);

export const storeTxOutcomeSchema = z.enum(STORE_TX_OUTCOMES);

export const storeProductResponseSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  type: storeProductTypeSchema,
  name: i18nMapSchema,
  description: i18nMapSchema,
  priceCents: z.number().int().positive(),
  currency: z.string(),
  metadata: nullableJsonObjectSchema,
});

export const storeProductsResponseSchema = z.object({
  items: z.array(storeProductResponseSchema),
});

export const storeWalletResponseSchema = z.object({
  coins: z.number().finite().nonnegative(),
  // Season 3 only; also absent on a replayed manual adjustment written with Season 3 items off.
  coinDebt: z.number().finite().nonnegative().optional(),
  tickets: z.number().int().nonnegative()
    .describe('Deprecated: always 5. Kept only for clients cached before tickets were removed.'),
  ticketPurchaseCooldown: z.object({
    canBuy: z.boolean(),
    nextAvailableAt: z.string().datetime().nullable(),
    remainingSeconds: z.number().int().nonnegative(),
    ticketsRemainingInWindow: z.number().int().nonnegative(),
  }).describe('Deprecated: never buyable. Kept only for clients cached before tickets were removed.'),
  ticketsEnabled: z.literal(false)
    .describe('Deprecated: always false. Tells clients cached before tickets were removed to hide every ticket surface.'),
});

export const storeInventoryItemSchema = z.object({
  inventoryId: z.string().uuid(),
  productId: z.string().uuid(),
  slug: z.string(),
  type: storeProductTypeSchema,
  name: i18nMapSchema,
  description: i18nMapSchema,
  metadata: nullableJsonObjectSchema,
  quantity: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
});

export const storeInventoryResponseSchema = z.object({
  items: z.array(storeInventoryItemSchema),
});

const realMoneyQuoteItemResponseSchema = z.object({
  slug: z.string(),
  productId: z.string().uuid(),
  // A bundle line: a game cosmetic or an avatar jersey.
  type: z.enum(['cosmetic', 'avatar']),
  quantity: z.number().int().positive(),
  from: z.string(),
  value: z.number().int().nonnegative(),
});

export const realMoneyQuoteResponseSchema = z.object({
  v: z.literal(2),
  kind: z.enum(['coin_pack', 'chest', 'season_pass', 'freeze_pack', 'auction_pack']),
  productSlug: z.string(),
  productId: z.string().uuid(),
  tier: z.enum(['standard', 'reduced']),
  priceCents: z.number().int().positive(),
  currency: z.string(),
  coins: z.number().int().nonnegative(),
  choice: z.string().nullable(),
  items: z.array(realMoneyQuoteItemResponseSchema),
  converted: z.array(z.object({ slug: z.string(), productId: z.string().uuid(), coins: z.number().int().positive() })),
  totalCoins: z.number().int().nonnegative(),
  /** Auction packs: the packs this purchase unlocks. */
  packs: z.array(z.string()).optional(),
  /** Fan Kit: whose it is (canonical club id, country code). */
  kit: z.object({ claim: z.string(), club: z.string().nullable(), country: z.string().nullable() }).optional(),
});

export const createCheckoutResponseSchema = z.object({
  url: z.string().url(),
  quote: realMoneyQuoteResponseSchema.optional(),
  quoteHash: z.string().optional(),
  /** Quoted purchases: the Stripe session, so a page that opened checkout in a new tab can follow the payment. */
  sessionId: z.string().optional(),
});

export const realMoneyOffersResponseSchema = z.object({
  /** The price tier shown: the request country's, or standard when asked for. */
  tier: z.enum(['standard', 'reduced']),
  offers: z.array(z.object({
    slug: z.string(),
    quote: realMoneyQuoteResponseSchema,
    quoteHash: z.string(),
    standardPriceCents: z.number().int().positive(),
    /** Bundles: the coin value of everything inside, and about what those coins cost in this tier (USD cents). */
    storeValue: z.number().int().nonnegative().nullable(),
    storeValueCents: z.number().int().nonnegative().nullable(),
    /** Once-only bundles: per account, per season, or per favourite club (Fan Kit); claimed once paid, a refund included. */
    limit: z.enum(['account', 'season', 'club']).nullable(),
    claimed: z.boolean(),
    /** The once-only purchase behind `claimed` was refunded in full (a refunded Season Pass is no longer held). */
    claimRefunded: z.boolean(),
    /** A bundle with a pick: one quote per option. */
    choices: z.array(z.object({ slug: z.string(), quote: realMoneyQuoteResponseSchema, quoteHash: z.string() })).nullable(),
    /** Bundles: how to draw each line (fixed contents, then the pick's options), catalogue-listed or not. */
    contents: z.array(z.object({
      slug: z.string(),
      line: z.enum(['fixed', 'option']),
      type: z.string(),
      name: z.record(z.string()),
      game: z.string().nullable(),
      slot: z.string().nullable(),
      itemId: z.string().nullable(),
      rarity: z.string().nullable(),
    })).nullable(),
    /** The quote's price is a launch price until then; afterwards it costs `thenPriceCents` in this tier. */
    launch: z.object({ until: z.string().datetime(), thenPriceCents: z.number().int().positive() }).optional(),
    /** The Fan Kit's shirts for this buyer; a choice's slug joins the picked version of each shirt that has several with '+'. */
    fanKit: z.object({
      kind: z.enum(['full', 'club', 'nation', 'classics']),
      club: z.string().nullable(),
      country: z.string().nullable(),
      slots: z.array(z.object({
        key: z.string(),
        kind: z.enum(['club', 'nation', 'classic']),
        code: z.string().nullable(),
        options: z.array(z.object({ era: z.enum(['current', 'alt', 'retro']), slug: z.string(), owned: z.boolean() })),
      })),
    }).optional(),
  })),
});

export const starPacksResponseSchema = z.object({
  tier: z.enum(['standard', 'reduced']),
  /** The buyer's canonical club id and country code: whose packs come first. */
  club: z.string().nullable(),
  country: z.string().nullable(),
  offers: z.array(z.object({
    slug: z.string(),
    /** In this buyer's price tier; `quoteHash` is what checkout confirms. */
    priceCents: z.number().int().positive(),
    quoteHash: z.string(),
    standardPriceCents: z.number().int().positive(),
    /** Set: it is sold for this many coins (`purchase-coins`), and the prices in money above are not for sale. */
    coinPrice: z.number().int().positive().nullable(),
    /** Bought once already, a refunded purchase included: never sold again. */
    claimed: z.boolean(),
    claimRefunded: z.boolean(),
  })),
});

export const realMoneyPurchaseParamsSchema = z.object({
  sessionId: z.string().regex(/^cs_[A-Za-z0-9_]{1,250}$/),
});

export const realMoneyPurchaseStatusResponseSchema = z.object({
  status: z.enum(['pending', 'completed', 'failed', 'refunded']),
  productSlug: z.string(),
  productType: z.enum(STORE_PRODUCT_TYPES),
  quote: realMoneyQuoteResponseSchema,
  result: z.object({
    freezes: z.number().int().positive().optional(),
    nothingLeft: z.boolean().optional(),
    coins: z.number().int().nonnegative(),
    items: z.array(realMoneyQuoteItemResponseSchema.omit({ from: true, value: true })),
    converted: z.array(z.object({ slug: z.string(), productId: z.string().uuid(), coins: z.number().int().positive(), late: z.boolean() })),
    totalCoins: z.number().int().nonnegative(),
    /** This once-only bundle was already granted to another purchase: nothing granted, this charge is refunded. */
    duplicateOf: z.string().uuid().optional(),
    /** Season Pass items the member already held when the payment landed (not granted twice). */
    skipped: z.array(z.string()).optional(),
    /** Auction packs unlocked by this purchase. */
    packs: z.array(z.string()).optional(),
    /** Bought while another purchase's packs were taken back, which then came back: this charge is refunded. */
    redundantOf: z.string().uuid().optional(),
  }).nullable(),
  /** A refund still pending or a dispute still open on it: not settled either way yet. */
  reversalOpen: z.boolean().optional(),
  /** A reduced-price hold that was voided (never charged), e.g. the card is from a standard-price country. */
  voided: z.object({
    reason: z.enum(['tier_mismatch', 'quote_mismatch', 'claim_taken', 'authorization_lost']),
    cardCountry: z.string().nullable(),
  }).nullable(),
  wallet: storeWalletResponseSchema,
});

export const storePurchaseReceiptSchema = z.object({
  purchaseId: z.string().uuid(),
  requestId: z.string().uuid(),
  productSlug: z.string(),
  productType: storeProductTypeSchema,
  coinsSpent: z.number().int().nonnegative(),
  granted: z.record(z.string(), z.number().int()),
  replayed: z.boolean(),
});

export const purchaseWithCoinsResponseSchema = z.object({
  wallet: storeWalletResponseSchema,
  receipt: storePurchaseReceiptSchema.optional(),
});

// Old CMS/dev callers may still send it: 0 is accepted, anything else is rejected instead of silently granting coins only.
const removedTicketsDeltaSchema = z
  .literal(0, { errorMap: () => ({ message: 'Tickets were removed; ticketsDelta must be 0 or omitted' }) })
  .optional()
  .describe('Deprecated: tickets were removed. Only 0 is accepted.');

export const devGrantSelfBodySchema = z.object({
  coinsDelta: z.number().int().min(1).max(100000),
  ticketsDelta: removedTicketsDeltaSchema,
});

export const devGrantSelfResponseSchema = z.object({
  wallet: storeWalletResponseSchema,
});

export const manualInventoryGrantSchema = z.object({
  productSlug: z.string().min(1).max(120),
  quantity: z.number().int().positive().max(999).default(1),
});

export const manualAdjustmentBodySchema = z
  .object({
    userId: z.string().uuid(),
    coinsDelta: z.number().int().optional(),
    ticketsDelta: removedTicketsDeltaSchema,
    inventoryGrants: z.array(manualInventoryGrantSchema).optional(),
    reason: z.string().min(3).max(500),
    idempotencyKey: z.string().min(3).max(200).optional(),
    // When true, notify the user about coins they received. Default
    // false so existing callers (webhooks, fulfilment) stay silent.
    notify: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    const hasCoins = typeof value.coinsDelta === 'number' && value.coinsDelta !== 0;
    const hasInventory = Array.isArray(value.inventoryGrants) && value.inventoryGrants.length > 0;

    if (!hasCoins && !hasInventory) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one adjustment is required',
      });
    }
  });

export const manualAdjustmentResponseSchema = z.object({
  applied: z.boolean(),
  wallet: storeWalletResponseSchema,
  inventoryApplied: z.array(manualInventoryGrantSchema),
});

export const listStoreTransactionsQuerySchema = z.object({
  userId: z.string().uuid().optional(),
  purchaseId: z.string().uuid().optional(),
  eventType: storeTxEventTypeSchema.optional(),
  outcome: storeTxOutcomeSchema.optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export const storeTransactionLogResponseSchema = z.object({
  id: z.string().uuid(),
  eventType: storeTxEventTypeSchema,
  outcome: storeTxOutcomeSchema,
  purchaseId: z.string().uuid().nullable(),
  userId: z.string().uuid().nullable(),
  actorUserId: z.string().uuid().nullable(),
  productId: z.string().uuid().nullable(),
  stripeCheckoutId: z.string().nullable(),
  stripePaymentIntent: z.string().nullable(),
  coinsDelta: z.number().int(),
  coinsDeltaMinor: z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  coinsDeltaExact: z.number().finite().multipleOf(0.01),
  /** Historical rows only; always 0 since tickets were removed. */
  ticketsDelta: z.number().int(),
  inventoryDelta: nullableJsonObjectSchema,
  reason: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  requestId: z.string().nullable(),
  metadata: nullableJsonObjectSchema,
  idempotencyKey: z.string().nullable(),
  createdAt: z.string().datetime(),
});

export const listStoreTransactionsResponseSchema = z.object({
  items: z.array(storeTransactionLogResponseSchema),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
});

export type CreateCheckoutBody = z.infer<typeof createCheckoutBodySchema>;
export type RealMoneyPurchaseParams = z.infer<typeof realMoneyPurchaseParamsSchema>;
export type RealMoneyOffersQuery = z.infer<typeof realMoneyOffersQuerySchema>;
export type PurchaseWithCoinsBody = z.infer<typeof purchaseWithCoinsBodySchema>;
export type DevGrantSelfBody = z.infer<typeof devGrantSelfBodySchema>;
export type ManualAdjustmentBody = z.infer<typeof manualAdjustmentBodySchema>;
export type ListStoreTransactionsQuery = z.infer<typeof listStoreTransactionsQuerySchema>;

// ---- Store crates (Season 3 + SEASON3_CRATES_ENABLED) ----

export const crateRaritySchema = z.enum(['common', 'rare', 'epic', 'legendary']);
const crateOddsSchema = z.object({ common: z.number(), rare: z.number(), epic: z.number(), legendary: z.number() });

/** A crate item, shaped like a Collection entry; `chance` in percent (0 on a receipt). */
export const crateItemSchema = z.object({
  key: z.string(),
  kind: z.literal('item'),
  slot: z.enum(['frame', 'jersey', 'kit', 'ball', 'celebration', 'card_animation', 'tifo', 'stadium']),
  part: z.string(),
  itemId: z.string(),
  name: z.record(z.string(), z.string()),
  rarity: crateRaritySchema,
  earnedOnly: z.literal(false),
  acquire: z.literal('buy'),
  owned: z.boolean(),
  chance: z.number(),
});

export const crateSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  name: z.record(z.string(), z.string()),
  price: z.number().int().positive(),
  odds: crateOddsSchema,
  duplicateCoins: z.number().int().nonnegative(),
  available: z.boolean(),
  duplicateChance: z.number(),
  /** Common to epic only: the legendary tier is never named before it drops. */
  items: z.array(crateItemSchema),
  special: z.object({ chance: z.number(), count: z.number().int().positive() }).nullable(),
});

export const cratesListResponseSchema = z.object({
  /** True where crates are refused (account or request country blocked, or neither known); `crates` is then empty. */
  blocked: z.boolean(),
  crates: z.array(crateSchema),
});

export const crateReceiptSchema = z.object({
  requestId: z.string().uuid(),
  crateId: z.string(),
  version: z.number().int().positive(),
  prize: crateItemSchema,
  duplicate: z.boolean(),
  coinsSpent: z.number().int().positive(),
  /** Duplicate coins that reached the wallet. */
  coinsBack: z.number().nonnegative(),
  /** Duplicate coins that repaid the member's coin debt instead. */
  coinsToDebt: z.number().nonnegative(),
  replayed: z.boolean(),
});

export const openCrateResponseSchema = z.object({
  wallet: storeWalletResponseSchema,
  receipt: crateReceiptSchema,
});

export const crateHistoryEntrySchema = crateReceiptSchema.omit({ replayed: true }).extend({ openedAt: z.string().datetime() });
export const crateHistoryResponseSchema = z.object({ opens: z.array(crateHistoryEntrySchema) });

export const crateIntentResponseSchema = z.object({
  requestId: z.string().uuid(),
  crateId: z.string(),
  /** The version this intent opens (the one confirmed when it was made). */
  version: z.number().int().positive(),
  /** False when the member's existing pending intent for this crate was returned. */
  created: z.boolean(),
});
export const cratePendingResponseSchema = z.object({
  pending: z.array(z.object({ requestId: z.string().uuid(), crateId: z.string(), version: z.number().int().positive(), createdAt: z.string().datetime() })),
});

export type CrateIntentBody = z.infer<typeof crateIntentBodySchema>;
export type OpenCrateBody = z.infer<typeof openCrateBodySchema>;
export type OpenCrateParams = z.infer<typeof openCrateParamsSchema>;
export type CrateHistoryQuery = z.infer<typeof crateHistoryQuerySchema>;

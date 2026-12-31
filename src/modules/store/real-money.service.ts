import { checkoutConfigured, verifyStripeAccount } from './stripe-mode.js';
import { isRewardsEnabled } from '../rewards/rewards.service.js';
import { STREAK_FREEZE_CAP } from '../rewards/streak.rules.js';
import type Stripe from 'stripe';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { config } from '../../core/config.js';
import { AppError, BadRequestError, ConflictError, ErrorCode, ExternalServiceError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { assertCapability, type GuestClassifiable } from '../users/capabilities.js';
import { isSeason3ItemsEnabled } from './game-items.js';
import { realMoneyRepo, type RealMoneyPurchaseRow } from './real-money.repo.js';
import {
  REFERENCE_PACK_SLUG,
  STRIPE_CHECKOUT_LOCALE,
  WITHDRAWAL_WAIVER_TEXT,
  buildChestQuote,
  buildChestQuoteInTx,
  chestLinesOf,
  buildCoinPackQuote,
  buildSeasonPassQuoteInTx,
  chestStoreValueInTx,
  launchOf,
  nothingInside,
  claimKeyOf, buildFreezePackQuote, FREEZE_PACK, PACK_SIZE,
  describeQuote,
  isSeason3RealMoneyRow,
  isSeasonPassRow, isSeason3CashOffer,
  limitOf,
  parseChest,
  quoteHash,
  realMoneyGrantResultSchema,
  realMoneyQuoteSchema,
  roadProductsInTx,
  tierPriceCents,
  type QuoteItem,
  type RealMoneyGrantResult,
  type RealMoneyQuote,
  buildAuctionPackQuote,
  isAuctionPackRow,
  buildFanKitQuote,
  claimKeyFor,
  isFanKitRow,
  isStarPackRow,
  starPackCoinPrice,
} from './real-money.js';
import { clubAndCountryInTx, fanKitOfUserInTx, fanKitStockInTx, picksOf, type FanKit, type FanKitStock } from './fan-kit.js';
import { cardMayPayReduced, priceTierForCountry, type PriceTier } from './price-tier.js';
import type { CheckoutLocale } from './checkout-locales.js';
import { storeRepo } from './store.repo.js';
import { avatarMetadataSchema } from './store.schemas.js';
import { itemMetaOf } from '../items/items.meta.js';
import { roadItemsLive } from '../season-road/season-road.flags.js';
import { COIN_MINOR_SCALE, coinPartsToMinor, wholeCoinsToMinor } from './coin-amount.js';
import { stripe as defaultStripe } from './stripe.js';
import { announceAuctionPacksChanged, auctionPackCatalogue, auctionPackEntitlementsRepo, auctionPacksOnSale, isFreeAuctionPack, type AuctionPackCatalogue } from '../auction/v2/auction2.pack-access.js';
import { invalidateByUserId } from '../users/user-cache.js';
import type { StoreProductRow } from './store.types.js';

/** Stripe's minimum is 30 minutes; a short window keeps a bundle quote (what you own) fresh. */
const SESSION_TTL_SECONDS = 60 * 60;
/**
 * A pending purchase with no session id may still have a payable Stripe session (its create response was lost, or
 * attaching the id failed): it keeps a once-only claim until that session would have expired.
 */
export const UNATTACHED_HOLD_MS = (SESSION_TTL_SECONDS + 5 * 60) * 1000;

type StripeClient = Pick<Stripe, 'accounts' | 'checkout' | 'paymentIntents' | 'disputes' | 'refunds'>;
let stripeClient: StripeClient | null = defaultStripe;

/** Tests swap the Stripe client. */
export function setRealMoneyStripeClientForTests(client: StripeClient | null): void {
  stripeClient = client;
}

/** The one cash switch (REAL_MONEY_ENABLED): off, nothing is listed or sold for money. Webhooks still apply. */
export function isRealMoneyEnabled(): boolean {
  return config.REAL_MONEY_ENABLED && checkoutConfigured();
}

export function assertRealMoneyEnabled(): void {
  if (!isRealMoneyEnabled()) throw new AppError('Purchases with money are switched off', 403, ErrorCode.FEATURE_DISABLED);
}

function alreadyClaimed(product: StoreProductRow): AppError {
  return new AppError('This can be bought once', 409, ErrorCode.ALREADY_CLAIMED, { slug: product.slug, limit: limitOf(product) });
}

function requireStripe(): StripeClient {
  if (!stripeClient) throw new ExternalServiceError('Stripe is not configured');
  return stripeClient;
}

function asJson<T>(value: unknown): T {
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

function parseQuote(raw: unknown): RealMoneyQuote {
  return realMoneyQuoteSchema.parse(asJson(raw)) as RealMoneyQuote;
}

function parseResult(raw: unknown): RealMoneyGrantResult {
  return realMoneyGrantResultSchema.parse(asJson(raw));
}

/**
 * store_purchases.clawback: what refunds and disputes have taken back, reconciled against Stripe's current state (never
 * against one event's snapshot, so events may arrive in any order or repeat). A partial reversal takes back that share
 * of the coins the purchase granted; a full one also takes its items. Coins the wallet no longer holds become a debt
 * (store_coin_debts, users.coin_debt_minor) that the member's next coins repay first.
 */
interface ReversalState {
  v: 2;
  /** When the Stripe state behind this was read (ms): an older read never overwrites a newer one. */
  readAt: number;
  receivedCents: number;
  currency: string;
  refundedCents: number;
  disputedCents: number;
  /** Refunds counted (pending or succeeded) and disputes counted (open or lost). */
  refundIds: string[];
  disputeIds: string[];
  full: boolean;
  /** Coins owed back, minor units: taken from the wallet, plus `debtMinor` still owed as a debt. */
  owedMinor: number;
  debtMinor: number;
  coinsTaken: number;
  items: Array<{ slug: string; productId: string; quantity: number }>;
  itemsShortfall: Record<string, number>;
  /** Items kept because the member also earned them (an earn receipt): a refund takes back only what it paid for. */
  itemsRetained: string[];
  lastEventId: string;
  /**
   * Items given back as their quoted coins because the member owned them again by then (bought for coins meanwhile):
   * a later full reversal leaves those copies alone and takes these coins back instead.
   */
  convertedOnRestore?: Array<{ slug: string; productId: string; coinsMinor: number }>;
  /** Some counted refund is still pending or a counted dispute still open: the reversal may yet be undone. */
  provisional?: boolean;
  /** Other purchases covering the same packs at restoration, including partial bundle overlaps for support. */
  paidTwiceWith?: string[];
  /** Overlapping purchases still to compare with this one for a full refund of the later grant. */
  redundantPending?: string[];
  /** A duplicate once-only charge: the last refund issued for it. */
  freezesTaken?: number;
  duplicateRefundId?: string;
}

function reversalStateOf(raw: unknown): ReversalState | null {
  if (raw == null) return null;
  const value = asJson<Record<string, unknown>>(raw);
  if (value.v === 2) return value as unknown as ReversalState;
  // Written before reconciliation (never deployed; local rows only): a full claw-back.
  const owed = typeof value.coinsTakenMinor === 'number' ? value.coinsTakenMinor : wholeCoinsToMinor(Number(value.coinsTaken ?? 0));
  return {
    v: 2, readAt: 0, receivedCents: 0, currency: '', refundedCents: 0, disputedCents: 0, refundIds: [], disputeIds: [],
    full: !value.restoredBy, owedMinor: value.restoredBy ? 0 : owed, debtMinor: 0, coinsTaken: 0,
    items: value.restoredBy ? [] : ((value.items as ReversalState['items']) ?? []), itemsShortfall: {}, itemsRetained: [], lastEventId: String(value.eventId ?? ''),
  };
}

function emptyReversal(): ReversalState {
  return {
    v: 2, readAt: 0, receivedCents: 0, currency: '', refundedCents: 0, disputedCents: 0, refundIds: [], disputeIds: [],
    full: false, owedMinor: 0, debtMinor: 0, coinsTaken: 0, items: [], itemsShortfall: {}, itemsRetained: [], lastEventId: '',
  };
}

const COUNTED_REFUND = new Set(['pending', 'requires_action', 'succeeded']);
const COUNTED_DISPUTE = new Set(['needs_response', 'under_review', 'lost']);

/** Stripe's current reversals of a payment, read outside any transaction. */
export interface ReversalSnapshot {
  /** The database clock (µs) when the read started: one clock for every replica. */
  readAt: number;
  receivedCents: number;
  currency: string;
  refundedCents: number;
  disputedCents: number;
  refundIds: string[];
  disputeIds: string[];
  /** Refunds that failed or were canceled (a duplicate charge's refund is retried under a new key after each). */
  failedRefunds: number;
  /** A counted refund not yet succeeded, or a counted dispute not yet lost. */
  provisional?: boolean;
}

/** Every item of a Stripe list (auto-pagination), not just its first page. */
async function listAll<T>(list: unknown): Promise<T[]> {
  const paged = list as { autoPagingToArray?: (options: { limit: number }) => Promise<T[]> };
  if (typeof paged.autoPagingToArray === 'function') return paged.autoPagingToArray({ limit: 10_000 });
  return ((await (list as Promise<{ data: T[] }>)).data);
}

/** The card check of a reduced-tier checkout, kept on the purchase (store_purchases.tier_check). */
export interface TierCheck {
  /** 'refunded': captured outside the webhook for a card or session that doesn't qualify, then refunded. */
  outcome: 'captured' | 'voided' | 'refunded';
  /** Why a hold was voided: the card is from a standard-tier country, or the session no longer matches its purchase. */
  reason?: 'tier_mismatch' | 'quote_mismatch' | 'claim_taken' | 'authorization_lost';
  cardCountry: string | null;
  eventId?: string;
  /** 'refunded': the captured payment that is owed back. */
  paymentIntentId?: string;
}

/** What Stripe actually received for a payment, read from its PaymentIntent (outside any transaction). */
export interface PaymentReceived {
  paymentIntentId: string;
  status: string;
  /** In the PaymentIntent's (presentment) currency, minor units. */
  amountReceived: number;
  currency: string;
}

/** A reduced-tier payment the webhook captured itself (its session still reads "unpaid"). */
export interface CapturedPayment extends PaymentReceived {
  cardCountry: string | null;
}

const isCaptured = (payment: PaymentReceived | null): payment is CapturedPayment => payment !== null && 'cardCountry' in payment;

function receivedOf(intent: Stripe.PaymentIntent): PaymentReceived {
  return { paymentIntentId: intent.id, status: intent.status, amountReceived: intent.amount_received ?? 0, currency: (intent.currency ?? '').toLowerCase() };
}

/** Stripe errors that prove the request was not applied (a session can't exist); anything else is indeterminate. */
function definitelyNotCreated(error: unknown): boolean {
  const type = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
  return type === 'StripeInvalidRequestError' || type === 'StripeAuthenticationError' || type === 'StripePermissionError'
    || type === 'StripeIdempotencyError' || error instanceof ExternalServiceError;
}

function nameIn(locale: string, row: Pick<StoreProductRow, 'name' | 'slug'>): string {
  const name = asJson<Record<string, unknown> | null>(row.name);
  return typeof name?.[locale] === 'string' ? name[locale] : typeof name?.en === 'string' ? name.en : row.slug;
}
const englishName = (row: Pick<StoreProductRow, 'name' | 'slug'>): string => nameIn('en', row);

/** STRIPE_SUCCESS_URL with purchase=success&session={CHECKOUT_SESSION_ID} (the placeholder kept literal for Stripe). */
export function realMoneySuccessUrl(base: string): string {
  const url = new URL(base);
  url.searchParams.set('purchase', 'success');
  url.searchParams.delete('session_id');
  url.searchParams.set('session', 'CHECKOUT_SESSION_ID_PLACEHOLDER');
  return url.toString().replace('CHECKOUT_SESSION_ID_PLACEHOLDER', '{CHECKOUT_SESSION_ID}');
}

const byProductId = <T extends { productId: string }>(list: T[]): T[] =>
  [...list].sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));

/**
 * Season Road items of the pass's season its quote does not list (added to the Road after the checkout): only while the
 * Road is live. The signed quote itself is always fulfilled.
 */
async function passExtrasInTx(tx: TransactionSql, product: StoreProductRow, listed: string[]): Promise<QuoteItem[]> {
  if (!roadItemsLive()) return [];
  const known = new Set(listed);
  return (await roadProductsInTx(tx, parseChest(product).season))
    .filter((row) => !known.has(row.id))
    .map((row) => ({ slug: row.slug, productId: row.id, type: 'cosmetic' as const, quantity: 1, from: 'road', value: 0 }));
}

const passFullyReversed = (purchase: RealMoneyPurchaseRow): boolean =>
  Boolean(purchase.clawback && typeof purchase.clawback === 'object' && (purchase.clawback as { full?: unknown }).full === true);

const idOf = (value: string | { id: string } | null | undefined): string | null =>
  typeof value === 'string' ? value : value?.id ?? null;

interface CheckoutUser extends GuestClassifiable {
  id: string;
  email?: string | null;
}

/** Which prices the buyer sees: the request country's tier, or standard on request (a card from a standard country). */
export interface PricingInput {
  country: string | null;
  standard?: boolean;
}

export function pricingTier(input: PricingInput): PriceTier {
  return input.standard ? 'standard' : priceTierForCountry(input.country);
}

export interface AuctionPackOffer {
  slug: string;
  packs: string[];
  quote: RealMoneyQuote;
  quoteHash: string;
}

export interface RealMoneyOffer {
  slug: string;
  quote: RealMoneyQuote;
  quoteHash: string;
  /** This product at the standard price (equal to quote.priceCents in the standard tier). */
  standardPriceCents: number;
  /** Bundles: everything inside at today's store prices, and that many coins at the reference pack's rate in this tier. */
  storeValue: number | null;
  storeValueCents: number | null;
  /** Once-only bundles: 'account' (Starter Kit), 'season' (Season Set) or 'club' (Fan Kit); `claimed` once paid, refunded or not. */
  limit: 'account' | 'season' | 'club' | null;
  claimed: boolean;
  /** The once-only purchase that used the claim was refunded in full (a refunded Season Pass is no longer held). */
  claimRefunded: boolean;
  /** A bundle with a pick: one quote per option (the top-level quote is the first option's). */
  choices: Array<{ slug: string; quote: RealMoneyQuote; quoteHash: string }> | null;
  /**
   * Bundles: how to draw each line (fixed contents, then the pick's options), so a client can render the bundle even
   * when a line is not in the standalone catalogue (the Season Set's ball is sold only inside it). Null for coin packs.
   */
  contents: RealMoneyOfferLine[] | null;
  /** The quote's price is a launch price: when it ends, and what this costs then. Absent when there is none. */
  launch?: { until: string; thenPriceCents: number };
  /**
   * The Fan Kit as this buyer gets it: its shirts and their versions. A choice's slug joins the picked version of every
   * shirt that has several with '+', in this order. Absent for every other product.
   */
  fanKit?: Omit<FanKit, 'claim' | 'slots'> & { slots: Array<Omit<FanKit['slots'][number], 'options'> & { options: Array<FanKit['slots'][number]['options'][number] & { owned: boolean }> }> };
}

/** One Star Pack for one buyer. What it holds and looks like is the web's to draw: this is its price and the quote to confirm. */
export interface StarPackOffer {
  slug: string;
  priceCents: number;
  quoteHash: string;
  standardPriceCents: number;
  /** Set: sold for coins, not for the prices above. */
  coinPrice: number | null;
  claimed: boolean;
  claimRefunded: boolean;
}

export interface RealMoneyOfferLine {
  slug: string;
  line: 'fixed' | 'option';
  type: string;
  name: Record<string, string>;
  game: string | null;
  slot: string | null;
  itemId: string | null;
  rarity: string | null;
}

/** An avatar part no longer owned comes off the avatar (nothing for a game cosmetic: those are equipped by ownership). */
async function unequipIfAvatarPartInTx(tx: TransactionSql, userId: string, productId: string): Promise<void> {
  const product = await storeRepo.getProductByIdInTx(tx, productId);
  if (product?.type !== 'avatar') return;
  const parsed = avatarMetadataSchema.safeParse(product.metadata);
  if (!parsed.success || !parsed.data.slot || !parsed.data.avatarPartId) return;
  await realMoneyRepo.unequipAvatarPartInTx(tx, userId, parsed.data.slot, parsed.data.avatarPartId);
}

function launchFields(product: StoreProductRow, tier: PriceTier): Pick<RealMoneyOffer, 'launch'> {
  const launch = launchOf(product, tier);
  return launch ? { launch: { until: launch.until, thenPriceCents: launch.thenPriceCents } } : {};
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

async function offerLinesInTx(tx: TransactionSql, product: StoreProductRow, options: string[]): Promise<RealMoneyOfferLine[]> {
  const metadata = parseChest(product);
  const lines = [
    ...metadata.contents.map((entry) => ({ slug: entry.slug, line: 'fixed' as const })),
    ...options.map((slug) => ({ slug, line: 'option' as const })),
  ];
  const rows = new Map((await storeRepo.getProductsBySlugsInTx(tx, lines.map((entry) => entry.slug))).map((row) => [row.slug, row]));
  return offerLines(lines, rows);
}

function offerLines(lines: Array<{ slug: string; line: 'fixed' | 'option' }>, rows: ReadonlyMap<string, StoreProductRow>): RealMoneyOfferLine[] {
  return lines.flatMap(({ slug, line }) => {
    const row = rows.get(slug);
    if (!row) return [];
    const meta = asJson<Record<string, unknown> | null>(row.metadata) ?? {};
    const name = asJson<Record<string, unknown> | null>(row.name) ?? {};
    return [{
      slug,
      line,
      type: row.type,
      name: Object.fromEntries(Object.entries(name).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      game: textOrNull(meta.game),
      slot: textOrNull(meta.slot),
      itemId: textOrNull(meta.itemId) ?? textOrNull(meta.avatarPartId),
      rarity: itemMetaOf(meta).rarity,
    }];
  });
}

/**
 * The Fan Kit's offer for one buyer: a quote per pick on sale, the one that gives most new shirts first (so the version
 * the buyer doesn't own is what they see), and every version of every shirt as a line.
 */
function fanKitOffer(product: StoreProductRow, tier: PriceTier, stock: FanKitStock, claims: ReadonlyMap<string, boolean>, reference: RealMoneyQuote | null): RealMoneyOffer {
  const { kit, owned, shirts } = stock;
  const picks = picksOf(kit);
  const quotes = (picks.length > 0 ? picks : [null])
    .flatMap((pick) => {
      try {
        return [{ slug: pick, quote: buildFanKitQuote(product, tier, stock, pick) }];
      } catch (error) {
        if (error instanceof AppError && error.code === ErrorCode.ITEM_UNAVAILABLE) return [];
        throw error;
      }
    })
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => b.quote.items.length - a.quote.items.length || a.index - b.index);
  const best = quotes[0];
  if (!best) throw new AppError('No version on sale', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug });
  const extras = [stock.celebration, stock.cardAnimation].filter((row): row is StoreProductRow => row !== null);
  const rows = new Map([...shirts, ...extras.map((row) => [row.slug, row] as const)]);
  const lines = [
    ...kit.slots.flatMap((slot) => slot.options.map((option) => ({ slug: option.slug, line: slot.options.length > 1 ? 'option' as const : 'fixed' as const }))),
    ...extras.map((row) => ({ slug: row.slug, line: 'fixed' as const })),
  ];
  // Only what the buyer gets: a shirt they already own adds nothing.
  const storeValue = best.quote.totalCoins + best.quote.items.reduce((sum, item) => sum + rows.get(item.slug)!.price_cents, 0);
  return {
    slug: product.slug,
    quote: best.quote,
    quoteHash: quoteHash(best.quote),
    standardPriceCents: tierPriceCents(product, 'standard'),
    storeValue,
    storeValueCents: reference ? Math.round((storeValue * reference.priceCents) / reference.coins) : null,
    limit: limitOf(product),
    claimed: claims.has(kit.claim),
    claimRefunded: claims.get(kit.claim) === true,
    choices: picks.length > 0 ? quotes.map(({ slug, quote }) => ({ slug: slug!, quote, quoteHash: quoteHash(quote) })) : null,
    ...launchFields(product, tier),
    contents: offerLines(lines, rows),
    fanKit: {
      kind: kit.kind,
      club: kit.club,
      country: kit.country,
      slots: kit.slots.map((slot) => ({ ...slot, options: slot.options.map((option) => ({ ...option, owned: owned.has(shirts.get(option.slug)?.id ?? '') })) })),
    },
  };
}

/** The Season Pass's lines: every Season Road item of its season, held or not. */
async function passLinesInTx(tx: TransactionSql, product: StoreProductRow): Promise<RealMoneyOfferLine[]> {
  return (await roadProductsInTx(tx, parseChest(product).season)).map((row) => {
    const meta = asJson<Record<string, unknown> | null>(row.metadata) ?? {};
    const name = asJson<Record<string, unknown> | null>(row.name) ?? {};
    return {
      slug: row.slug,
      line: 'fixed' as const,
      type: row.type,
      name: Object.fromEntries(Object.entries(name).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      game: textOrNull(meta.game),
      slot: textOrNull(meta.slot),
      itemId: textOrNull(meta.itemId),
      rarity: itemMetaOf(meta).rarity,
    };
  });
}

// Purchase fulfilment and reversals already hold the wallet lock, as do streak purchases.
async function changeFreezes(tx: TransactionSql, userId: string, delta: number, key: string, enforceCap = false): Promise<number> {
  const [row] = await tx.unsafe<Array<{ applied: number }>>(`
    WITH prior AS (
      SELECT user_id, freezes FROM streak_profiles WHERE user_id = $1 FOR UPDATE
    )
    UPDATE streak_profiles s SET freezes = greatest(0, prior.freezes + $2::int), updated_at = now()
    FROM prior WHERE s.user_id = prior.user_id AND (NOT $3::boolean OR prior.freezes + $2::int <= $4)
    RETURNING s.freezes - prior.freezes AS applied`, [userId, delta, enforceCap, STREAK_FREEZE_CAP]);
  if (!row?.applied) return 0;
  await tx.unsafe('INSERT INTO streak_ledger (key, user_id, kind, freezes_delta) VALUES ($1, $2, $3, $4)',
    [key, userId, enforceCap ? 'buy' : 'refund', row.applied]);
  return row.applied;
}

async function quoteInTx(
  tx: TransactionSql,
  userId: string | null,
  product: StoreProductRow,
  tier: PriceTier,
  choice: string | null,
  sale?: AuctionPackSale
): Promise<RealMoneyQuote> {
  if (product.slug === FREEZE_PACK) {
    if (!isRewardsEnabled() || choice) throw new NotFoundError('Store product not found');
    return buildFreezePackQuote(product);
  }
  if (isSeasonPassRow(product)) {
    if (choice) throw new AppError('This product has no options', 400, ErrorCode.VALIDATION_ERROR, { slug: product.slug });
    return buildSeasonPassQuoteInTx(tx, userId, product, tier);
  }
  if (isAuctionPackRow(product)) {
    if (choice) throw new AppError('This product has no options', 400, ErrorCode.VALIDATION_ERROR, { slug: product.slug });
    const quote = sellableAuctionPackQuote(product, sale ?? (await auctionPackSale()));
    if (!quote) throw new NotFoundError('Store product not found');
    return quote;
  }
  if (isFanKitRow(product)) return buildFanKitQuote(product, tier, await fanKitStockInTx(tx, userId), choice);
  return product.type === 'chest' ? buildChestQuoteInTx(tx, userId, product, tier, choice) : buildCoinPackQuote(product, tier);
}

interface AuctionPackSale {
  playable: ReadonlySet<string>;
  catalogue: AuctionPackCatalogue;
}

async function auctionPackSale(): Promise<AuctionPackSale> {
  const [playable, catalogue] = await Promise.all([playableAuctionPacks(), auctionPackCatalogue()]);
  return { playable, catalogue };
}

/**
 * Sold only as the catalogue lists it (its fixed price; the bundle only as every paid pack) and while a room can play
 * every pack it names: the bundle promises all of them, so one missing pack pulls it.
 */
function sellableAuctionPackQuote(product: StoreProductRow, sale: AuctionPackSale): RealMoneyQuote | null {
  const quote = buildAuctionPackQuote(product);
  const packs = quote.packs ?? [];
  const listed = sale.catalogue.bundle?.productSlug === product.slug
    ? sale.catalogue.bundle.priceCents === product.price_cents && sale.catalogue.bundle.packs.length === packs.length
    : packs.length === 1 && sale.catalogue.singles.get(packs[0]!)?.productSlug === product.slug;
  return listed && packs.length > 0 && packs.every((slug) => sale.playable.has(slug)) ? quote : null;
}

/** The Auction 2.0 packs a friendly room can play now (none while Auction 2.0 is off). */
async function playableAuctionPacks(): Promise<Set<string>> {
  if (!config.AUCTION_V2_ENABLED) return new Set();
  // Loaded on first use: the Auction content modules build SQL at import, which the store must not need.
  const { auction2ContentService } = await import('../auction/v2/auction2-content.service.js');
  return new Set((await auction2ContentService.listFriendlyPacks()).map(({ pack }) => pack.slug));
}

/** Each pack this quote names is already the buyer's (held, or free for everyone). */
function quotedPacksOf(quote: Json | null): string[] {
  const packs = (quote as { packs?: unknown } | null)?.packs;
  return Array.isArray(packs) ? packs.filter((slug): slug is string => typeof slug === 'string') : [];
}

function packsAllHeld(packs: readonly string[] | undefined, held: ReadonlySet<string>): boolean {
  return (packs ?? []).every((slug) => held.has(slug) || isFreeAuctionPack(slug));
}

/** STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL moved to the Season Road page (the pass is bought and opened there). */
export function seasonRoadReturnUrl(base: string): string {
  const url = new URL(base);
  url.pathname = '/store/road';
  return url.toString();
}

/**
 * Where Stripe sends the buyer back: the page that opens what was bought, whatever path STRIPE_SUCCESS_URL /
 * STRIPE_CANCEL_URL name (staging's is the profile, which opens nothing). An Auction pack is paid in its own tab, opened
 * from the room; everything else is opened by the store.
 */
export function returnUrlFor(kind: RealMoneyQuote['kind'], base: string): string {
  if (kind === 'season_pass') return seasonRoadReturnUrl(base);
  const url = new URL(base);
  url.pathname = kind === 'auction_pack' ? '/auction-packs/done' : '/store';
  return url.toString();
}

/**
 * Whether a once-only claim held by `holder` (an older checkout) can move to a new one. Its Stripe session is expired
 * first, so it can never be paid afterwards; a session Stripe reports complete keeps the claim (its webhook grants it).
 */
function mayFreeReservation(holder: RealMoneyPurchaseRow): boolean {
  if (holder.status === 'completed' || holder.status === 'refunded') return false;
  if (holder.status === 'pending' && !holder.stripe_checkout_id) return Date.now() - new Date(holder.created_at).getTime() >= UNATTACHED_HOLD_MS;
  return true;
}

/**
 * Outside any transaction: makes sure the older checkout's Stripe session can never be paid (expires it). True when
 * it can't be paid any more; false when Stripe reports it paid (its webhook grants it, so it keeps the claim).
 */
async function expireOlderSession(holder: RealMoneyPurchaseRow): Promise<boolean> {
  const client = requireStripe();
  try {
    await client.checkout.sessions.expire(holder.stripe_checkout_id!);
    return true;
  } catch (error) {
    const session = await client.checkout.sessions.retrieve(holder.stripe_checkout_id!).catch(() => null);
    if (!session) throw error;
    if (session.status === 'expired') return true;
    if (session.status !== 'complete') throw error;
    // A reduced-tier session only authorized: a hold that was voided or lapsed (its webhook lost) was never paid.
    const intentId = idOf(session.payment_intent);
    if (holder.grant_quote == null || parseQuote(holder.grant_quote).tier !== 'reduced' || !intentId) return false;
    return (await client.paymentIntents.retrieve(intentId)).status === 'canceled';
  }
}

/** The charged amount in the catalogue currency (Adaptive Pricing presents another currency and converts). */
function chargedInSourceCurrency(session: Stripe.Checkout.Session): { amount: number | null; currency: string | null } {
  const conversion = session.currency_conversion;
  if (conversion) return { amount: conversion.amount_total, currency: conversion.source_currency?.toLowerCase() ?? null };
  return { amount: session.amount_total, currency: session.currency?.toLowerCase() ?? null };
}

/** The signed session belongs to this purchase and asks exactly its quoted price. */
function sessionMatches(session: Stripe.Checkout.Session, purchase: RealMoneyPurchaseRow, quote: RealMoneyQuote): boolean {
  const charged = chargedInSourceCurrency(session);
  return session.mode === 'payment'
    && session.metadata?.purchaseId === purchase.id
    && session.metadata?.quoteHash === quoteHash(quote)
    && charged.amount === quote.priceCents
    && charged.currency === quote.currency;
}

function cardCountryOf(intent: Stripe.PaymentIntent): string | null {
  const charge = intent.latest_charge;
  const country = typeof charge === 'object' && charge ? charge.payment_method_details?.card?.country : null;
  return typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : null;
}

export const realMoneyService = {
  isSeason3RealMoneyRow,

  /** Every Season 3 pack and bundle with what it gives this user now (owned bundle items as coins), in one price tier. */
  async listOffers(userId: string, pricing: PricingInput = { country: null }, nativeCatalogue?: ReadonlySet<string>): Promise<{ tier: PriceTier; offers: RealMoneyOffer[] }> {
    if (!isSeason3ItemsEnabled()) throw new NotFoundError('Store product not found');
    if (!nativeCatalogue || !config.REAL_MONEY_ENABLED || !config.NATIVE_IAP_ENABLED) assertRealMoneyEnabled();
    const tier = pricingTier(pricing);
    // One read: a claim and whether its purchase was refunded never disagree.
    const claims = await realMoneyRepo.claimStates(userId);
    const products = (await storeRepo.listActiveProducts()).filter(
      (product) => isSeason3CashOffer(product) && !isStarPackRow(product) && (!nativeCatalogue || nativeCatalogue.has(product.slug))
    );
    const reference = products.find((product) => product.slug === REFERENCE_PACK_SLUG);
    const offers = await sql.begin(async (tx) => {
      const referenceQuote = reference ? buildCoinPackQuote(reference, tier) : null;
      const list: RealMoneyOffer[] = [];
      for (const product of products) {
        try {
          if (product.slug === FREEZE_PACK && !isRewardsEnabled()) continue;
          if (isFanKitRow(product)) {
            list.push(fanKitOffer(product, tier, await fanKitStockInTx(tx, userId), claims, referenceQuote));
            continue;
          }
          const pass = isSeasonPassRow(product);
          const options = product.type === 'chest' ? parseChest(product).choice?.options ?? [] : [];
          // Quoted one by one: an option off sale is left out, the others stay on offer.
          const choices: NonNullable<RealMoneyOffer['choices']> = [];
          for (const slug of options) {
            const choiceQuote = await quoteInTx(tx, userId, product, tier, slug).catch((error) => {
              if (error instanceof AppError && error.code === ErrorCode.ITEM_UNAVAILABLE) return null;
              throw error;
            });
            if (choiceQuote) choices.push({ slug, quote: choiceQuote, quoteHash: quoteHash(choiceQuote) });
          }
          if (options.length > 0 && choices.length === 0) throw new AppError('No option on sale', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug });
          const quote = options.length > 0 ? choices[0].quote : await quoteInTx(tx, userId, product, tier, null);
          const onOffer = choices.map((choice) => choice.slug);
          const storeValue = product.type === 'chest' && !pass && quote.kind !== 'freeze_pack' ? await chestStoreValueInTx(tx, product, options.length > 0 ? onOffer : undefined, quote) : null;
          const key = claimKeyOf(product);
          list.push({
            slug: product.slug,
            quote,
            quoteHash: quoteHash(quote),
            standardPriceCents: tierPriceCents(product, 'standard'),
            storeValue,
            storeValueCents: storeValue != null && referenceQuote ? Math.round((storeValue * referenceQuote.priceCents) / referenceQuote.coins) : null,
            limit: limitOf(product),
            // Everything in it already the buyer's own: as good as bought.
            claimed: (key !== null && claims.has(key)) || nothingInside(quote),
            claimRefunded: key !== null && claims.get(key) === true,
            choices: options.length > 0 ? choices : null,
            ...launchFields(product, tier),
            contents: quote.kind === 'freeze_pack' ? null : pass ? await passLinesInTx(tx, product) : product.type === 'chest' ? await offerLinesInTx(tx, product, onOffer) : null,
          });
        } catch (error) {
          logger.warn({ err: error, slug: product.slug }, 'Skipping real-money offer that cannot be quoted');
        }
      }
      return list;
    });
    return { tier, offers };
  },

  /**
   * The Star Packs on sale for this buyer, and the club and country the page puts first. Apart from `listOffers`: there
   * are dozens, so their items and the buyer's inventory are read once for all of them. One with a coin price is bought
   * with `storeService.purchaseWithCoins`, whether or not anything is sold for money.
   */
  async listStarPacks(userId: string, pricing: PricingInput = { country: null }): Promise<{ tier: PriceTier; club: string | null; country: string | null; offers: StarPackOffer[] }> {
    if (!isSeason3ItemsEnabled()) throw new NotFoundError('Store product not found');
    const forMoney = isRealMoneyEnabled();
    const tier = pricingTier(pricing);
    // One row that does not parse is left out; the others are still for sale.
    const products = (await storeRepo.listActiveProducts()).filter(isStarPackRow).filter((product) => {
      try {
        parseChest(product);
        return forMoney || starPackCoinPrice(product) !== null;
      } catch (error) {
        logger.warn({ err: error, slug: product.slug }, 'Skipping a Star Pack whose row does not parse');
        return false;
      }
    });
    if (products.length === 0) return { tier, club: null, country: null, offers: [] };
    const claims = await realMoneyRepo.claimStates(userId);
    return sql.begin(async (tx) => {
      const rows = await storeRepo.getProductsForQuoteInTx(tx, products.flatMap(chestLinesOf));
      const bySlug = new Map(rows.map((row) => [row.slug, row]));
      const owned = await storeRepo.getInventoryQuantitiesInTx(tx, userId, rows.map((row) => row.id));
      const offers = products.flatMap((product): StarPackOffer[] => {
        try {
          const quote = buildChestQuote(product, tier, null, bySlug, owned);
          const key = claimKeyOf(product)!;
          return [{ slug: product.slug, priceCents: quote.priceCents, quoteHash: quoteHash(quote), standardPriceCents: tierPriceCents(product, 'standard'), coinPrice: starPackCoinPrice(product), claimed: claims.has(key) || nothingInside(quote), claimRefunded: claims.get(key) === true }];
        } catch (error) {
          logger.warn({ err: error, slug: product.slug }, 'Skipping a Star Pack that cannot be quoted');
          return [];
        }
      });
      return { tier, ...(await clubAndCountryInTx(tx, userId)), offers };
    });
  },

  /** The Auction packs this user holds, and each pack or bundle still worth buying with the quote checkout expects. */
  async listAuctionPackOffers(userId: string): Promise<{ held: string[]; onHold: string[]; offers: AuctionPackOffer[]; openCheckouts: string[] }> {
    if (!auctionPacksOnSale()) return { held: [...(await auctionPackEntitlementsRepo.heldBy(userId))], onHold: [], offers: [], openCheckouts: [] };
    const products = (await storeRepo.listActiveProducts()).filter(isAuctionPackRow);
    const sale = await auctionPackSale();
    const { held, notForSale } = await auctionPackEntitlementsRepo.packStatesOf(userId);
    const offers: AuctionPackOffer[] = [];
    for (const product of products) {
      try {
        const quote = sellableAuctionPackQuote(product, sale);
        if (!quote) continue;
        const packs = quote.packs ?? [];
        if (packsAllHeld(packs, notForSale)) continue;
        offers.push({ slug: product.slug, packs, quote, quoteHash: quoteHash(quote) });
      } catch (error) {
        logger.warn({ err: error, slug: product.slug }, 'Skipping Auction pack offer that cannot be quoted');
      }
    }
    // The buyer's open pack checkouts as of this read: a Buy from this page may replace these, and only these.
    const openCheckouts = (await realMoneyRepo.pendingAuctionPackPurchasesInTx(sql as never, userId, false)).map((row) => row.id);
    // Taken back by a refund or dispute still open: not held, not on sale until it settles.
    return { held: [...held], onHold: [...notForSale].filter((slug) => !held.has(slug)).sort(), offers, openCheckouts };
  },

  /**
   * Stripe Checkout for a Season 3 pack or bundle. The purchase (with its quote) and any once-only claim commit first;
   * the Stripe session is created after, with the purchase id as its idempotency key and in its metadata, so the
   * webhook finds the purchase even if attaching the session id never commits. `expectedQuoteHash` is the quote the
   * buyer confirmed (tier, price, pick, owned items): anything else is refused before Stripe. A reduced-tier session
   * only authorizes the card: the webhook captures it, or voids it for a card `cardMayPayReduced` refuses.
   */
  async createCheckout(
    user: CheckoutUser,
    productSlug: string,
    expectedQuoteHash: string | undefined,
    input: PricingInput & { choice?: string | null; locale?: CheckoutLocale; replaces?: readonly string[] } = { country: null }
  ): Promise<{ url: string; quote: RealMoneyQuote; quoteHash: string; sessionId: string }> {
    // Only the open checkouts the buyer's page saw before pressing Buy may be replaced: one opened after (another
    // tab, a later Buy while this request stalled) is never expired by it.
    const replaceable = new Set(input.replaces ?? []);
    if (!isSeason3ItemsEnabled() && !auctionPacksOnSale()) throw new NotFoundError('Store product not found');
    assertRealMoneyEnabled();
    if (!config.STRIPE_SUCCESS_URL || !config.STRIPE_CANCEL_URL) throw new ExternalServiceError('Stripe is not configured');
    const client = requireStripe();
    assertCapability(user, 'wallet');
    await verifyStripeAccount(client);
    if (!expectedQuoteHash) throw new BadRequestError('quoteHash is required for this product');
    const locale: CheckoutLocale = input.locale ?? 'en';
    const tier = pricingTier(input);

    let productForLog: StoreProductRow | null = null;
    let purchaseForLog: RealMoneyPurchaseRow | null = null;
    try {
      // An older checkout's session is expired between two transactions (never with rows locked while Stripe
      // answers), then the claim is re-checked: it moves only if the same older checkout still holds it. A bundle may
      // overlap several open single-pack checkouts: each is expired in turn, every one of them seen on the first pass.
      const expired = new Set<string>();
      let firstPackCheckouts: Set<string> | null = null;
      // Read before the transaction: the pool lookup takes its own connection, never one while the wallet is locked.
      const listed = await storeRepo.getProductBySlug(productSlug, true);
      const sale = listed && isAuctionPackRow(listed) && auctionPacksOnSale() ? await auctionPackSale() : undefined;
      type Prepared = { product: StoreProductRow; purchase: RealMoneyPurchaseRow; quote: RealMoneyQuote; hash: string; title: string; description: string };
      let prepared: Prepared | null = null;
      for (let attempt = 0; attempt < 16 && !prepared; attempt += 1) {
        const step = await sql.begin(async (tx): Promise<{ expire: RealMoneyPurchaseRow; otherKit?: boolean } | { prepared: Prepared }> => {
          const product = await storeRepo.getProductBySlugInTx(tx, productSlug);
          if (!product || !product.is_active || !(isSeason3CashOffer(product) || isAuctionPackRow(product))) throw new NotFoundError('Store product not found');
          if (isAuctionPackRow(product) && !auctionPacksOnSale()) throw new NotFoundError('Store product not found');
          if (!isAuctionPackRow(product) && !isSeason3ItemsEnabled()) throw new NotFoundError('Store product not found');
          productForLog = product;

          // Lock order as in fulfilment: the claim holder's purchase row, then the wallet row, then the claim row.
          const claimKey = isFanKitRow(product) ? (await fanKitOfUserInTx(tx, user.id)).claim : claimKeyOf(product);
          const openKits = isFanKitRow(product) ? await realMoneyRepo.lockOpenFanKitsInTx(tx, user.id) : [];
          let holder: RealMoneyPurchaseRow | null = null;
          if (claimKey) {
            const seen = await realMoneyRepo.getChestClaimInTx(tx, user.id, claimKey);
            if (seen?.status === 'granted') throw alreadyClaimed(product);
            if (seen?.status === 'reserved') holder = await realMoneyRepo.getPurchaseForUpdateInTx(tx, seen.purchase_id);
          }
          const lockedPackCheckouts = isAuctionPackRow(product)
            ? new Set((await realMoneyRepo.pendingAuctionPackPurchasesInTx(tx, user.id, true)).map((row) => row.id))
            : null;
          firstPackCheckouts ??= lockedPackCheckouts;
          if (!(await storeRepo.getWalletForUpdateInTx(tx, user.id))) throw new NotFoundError('User not found');

          // A once-only bundle: one open checkout holds the claim; a newer one takes it once the older session can't
          // be paid. Paid once, it is used for good.
          let claimFrom: RealMoneyPurchaseRow | null = null;
          if (claimKey) {
            const claim = await realMoneyRepo.getChestClaimInTx(tx, user.id, claimKey, true);
            if (claim?.status === 'granted') throw alreadyClaimed(product);
            if (claim?.status === 'reserved') {
              if (!holder || holder.id !== claim.purchase_id) throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
              if (!mayFreeReservation(holder)) throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
              claimFrom = holder;
            }
          }

          // The quote the buyer confirmed is checked before anything is changed (an older session is expired only after).
          if (isAuctionPackRow(product) && !sale) throw new NotFoundError('Store product not found');
          const quote = await quoteInTx(tx, user.id, product, tier, input.choice ?? null, sale);
          if (quote.kind === 'freeze_pack') {
            const [eligible] = await tx.unsafe('SELECT 1 FROM streak_profiles WHERE user_id = $1 AND freezes <= $2', [user.id, STREAK_FREEZE_CAP - PACK_SIZE]);
            if (!eligible) throw new AppError('Not enough room for three freezes', 409, ErrorCode.FREEZES_FULL);
          }
          const hash = quoteHash(quote);
          if (expectedQuoteHash !== hash) {
            throw new AppError('What this purchase gives has changed', 409, ErrorCode.PRICE_CHANGED, { slug: product.slug, quote, quoteHash: hash });
          }
          // The favourite club changed between the claim lookup and the wallet lock: the claim checked is another kit's.
          if (claimKeyFor(product, quote) !== claimKey) throw new ConflictError('Checkout changed, try again');
          // A Season Pass with nothing left to unlock (every Road item already earned) is never sold.
          if (quote.kind === 'season_pass' && quote.items.length === 0) {
            throw new AppError('Every Season Road reward is already yours', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
          }
          if (nothingInside(quote)) throw new AppError('You already have everything in this', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
          // Nor an Auction pack (or bundle) whose every pack the buyer already holds.
          if (quote.kind === 'auction_pack' && packsAllHeld(quote.packs, await auctionPackEntitlementsRepo.notForSaleToInTx(tx, user.id))) {
            if (packsAllHeld(quote.packs, await auctionPackEntitlementsRepo.heldByInTx(tx, user.id))) {
              throw new AppError('You already have these packs', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
            }
            throw new AppError('A refund or dispute for these packs is still open', 409, ErrorCode.REVERSAL_PENDING, { slug: product.slug });
          }
          // One payable checkout per pack: a newer one for an overlapping pack expires the older session first (the
          // wallet lock serializes this per buyer). Duplicate payment refunds (nothingLeft) stay as the fallback.
          if (quote.kind === 'auction_pack' && lockedPackCheckouts) {
            const wanted = new Set(quote.packs ?? []);
            const overlapping = (await realMoneyRepo.pendingAuctionPackPurchasesInTx(tx, user.id, false))
              .filter((row) => quotedPacksOf(row.grant_quote).some((slug) => wanted.has(slug)));
            for (const older of overlapping) {
              // Created after this request began: a parallel click whose session may be live now.
              if (!lockedPackCheckouts.has(older.id) || !firstPackCheckouts?.has(older.id) || !replaceable.has(older.id)) {
                throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
              }
              if (expired.has(older.id) || !older.stripe_checkout_id) {
                if (!expired.has(older.id) && !mayFreeReservation(older)) throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
                await realMoneyRepo.markFailedInTx(tx, older.id);
                continue;
              }
              return { expire: older };
            }
          }
          if (claimFrom && claimFrom.status === 'pending' && claimFrom.stripe_checkout_id && !expired.has(claimFrom.id)) {
            // Another request replaced the checkout we expired meanwhile: its URL was just handed out, keep it.
            if (expired.size > 0) throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
            return { expire: claimFrom };
          }
          // Two clubs' kits share the country's shirts, and each quote is for what the buyer has now: one can be open at a time.
          const otherKits = openKits.filter((older) => older.id !== claimFrom?.id);
          for (const older of otherKits) {
            if (older.stripe_checkout_id && !expired.has(older.id)) return { expire: older, otherKit: true };
            if (!older.stripe_checkout_id && !mayFreeReservation(older)) throw new ConflictError('A checkout for this is still open', { reason: 'checkout_open', slug: product.slug });
          }
          for (const older of otherKits) {
            await realMoneyRepo.markFailedInTx(tx, older.id);
            await realMoneyRepo.releaseChestClaimInTx(tx, older.id);
          }
          if (claimFrom) await realMoneyRepo.markFailedInTx(tx, claimFrom.id);
          const purchase = await realMoneyRepo.createPendingPurchaseInTx(tx, {
            userId: user.id,
            productId: product.id,
            amountCents: quote.priceCents,
            currency: quote.currency,
            quote: quote as unknown as Json,
          });
          if (claimKey && !(await realMoneyRepo.reserveChestClaimInTx(tx, user.id, claimKey, purchase.id, claimFrom?.id ?? null))) {
            throw new ConflictError('Checkout changed, try again');
          }
          // A Star Pack is named in the buyer's language, its items without the pack's name in front of each.
          const title = isStarPackRow(product) ? nameIn(locale, product) : englishName(product);
          const itemName = (row: StoreProductRow) => (isStarPackRow(product) ? nameIn(locale, row).replace(`${title}: `, '') : englishName(row));
          const nameSlugs = [...new Set([...quote.items.map((item) => item.slug), ...quote.converted.map((entry) => entry.slug)])];
          const names = new Map((await storeRepo.getProductsBySlugsInTx(tx, nameSlugs)).map((row) => [row.slug, itemName(row)]));
          return { prepared: { product, purchase, quote, hash, title, description: describeQuote(quote, names) } };
        });
        if ('expire' in step) {
          if (!(await expireOlderSession(step.expire))) {
            const product = productForLog as unknown as StoreProductRow;
            // The older pack checkout was paid meanwhile: its webhook grants those packs.
            if (isAuctionPackRow(product)) throw new AppError('You already have these packs', 409, ErrorCode.ALREADY_OWNED, { slug: product.slug });
            // Another club's kit was paid meanwhile: what this one gives has changed with it.
            if (step.otherKit) throw new ConflictError('Checkout changed, try again', { reason: 'checkout_open', slug: product.slug });
            throw alreadyClaimed(product);
          }
          expired.add(step.expire.id);
          continue;
        }
        prepared = step.prepared;
      }
      if (!prepared) throw new ConflictError('Checkout changed, try again');
      const { product, purchase, quote, hash, title, description } = prepared;
      purchaseForLog = purchase;

      const metadata = { purchaseId: purchase.id, userId: user.id, productSlug: product.slug, productType: product.type, quoteHash: hash, tier: quote.tier, waiverLocale: locale };
      // Deterministic params (expiry from the purchase row): a replay with the same idempotency key returns the same session.
      const params: Stripe.Checkout.SessionCreateParams = {
        mode: 'payment',
        // Instant methods only: "complete" then always means paid (or, in the reduced tier, authorized).
        payment_method_types: ['card'],
        line_items: [{
          price_data: {
            currency: quote.currency,
            unit_amount: quote.priceCents,
            // Stripe refuses an empty description.
            product_data: { name: title, ...(description ? { description } : {}) },
          },
          quantity: 1,
        }],
        metadata,
        payment_intent_data: {
          metadata: { purchaseId: purchase.id, productSlug: product.slug, tier: quote.tier },
          ...(quote.tier === 'reduced' ? { capture_method: 'manual' as const } : {}),
          ...(user.email ? { receipt_email: user.email } : {}),
        },
        ...(user.email ? { customer_email: user.email } : {}),
        locale: STRIPE_CHECKOUT_LOCALE[locale],
        // Paying on Stripe's page under this line is the buyer's request for immediate delivery (withdrawal waiver).
        custom_text: { submit: { message: WITHDRAWAL_WAIVER_TEXT[locale] } },
        expires_at: Math.floor(new Date(purchase.created_at).getTime() / 1000) + SESSION_TTL_SECONDS,
        branding_settings: {
          display_name: 'Quizball',
          background_color: '#131F24',
          button_color: '#58CC02',
          font_family: 'nunito',
          border_style: 'pill',
        },
        success_url: realMoneySuccessUrl(returnUrlFor(quote.kind, config.STRIPE_SUCCESS_URL)),
        cancel_url: returnUrlFor(quote.kind, config.STRIPE_CANCEL_URL),
      };
      const create = () => client.checkout.sessions.create(params, { idempotencyKey: `qb-checkout-${purchase.id}` });
      let session: Stripe.Checkout.Session;
      try {
        session = await create().catch((error) => (definitelyNotCreated(error) ? Promise.reject(error) : create()));
        if (!session.url) throw new ExternalServiceError('Stripe checkout session did not return a URL');
      } catch (error) {
        // Only a definite "not created" frees the purchase and its claim. Otherwise a session may exist: the purchase
        // stays pending (keeping its claim until that session would have expired) and a paid one is still delivered.
        if (definitelyNotCreated(error)) {
          await sql.begin(async (tx) => {
            if (await realMoneyRepo.markFailedInTx(tx, purchase.id)) await realMoneyRepo.releaseChestClaimInTx(tx, purchase.id);
          });
        }
        throw error;
      }

      try {
        await sql.begin(async (tx) => {
          await realMoneyRepo.setCheckoutIdInTx(tx, purchase.id, session.id);
          await storeRepo.insertTransactionLogInTx(tx, {
            eventType: 'checkout_session_created',
            outcome: 'success',
            purchaseId: purchase.id,
            userId: user.id,
            productId: product.id,
            stripeCheckoutId: session.id,
            requestId: getRequestId(),
            metadata: { productSlug: product.slug, productType: product.type, quoteHash: hash, tier: quote.tier, country: input.country, waiverLocale: locale } as unknown as Json,
          });
        });
      } catch (error) {
        // A URL is handed out only for a session its purchase knows. Otherwise the session is expired (no one has its
        // URL, so nothing can pay it meanwhile) and the purchase fails; if even that can't be written, the purchase
        // stays pending without a session and the reconciler frees it once that session would have expired.
        logger.error({ err: error, purchaseId: purchase.id, sessionId: session.id }, 'Could not attach the checkout session; expiring it');
        await client.checkout.sessions.expire(session.id).catch((expireError: unknown) =>
          logger.error({ err: expireError, sessionId: session.id }, 'Could not expire an unattached checkout session'));
        await sql.begin(async (tx) => {
          if (await realMoneyRepo.markFailedInTx(tx, purchase.id)) await realMoneyRepo.releaseChestClaimInTx(tx, purchase.id);
        }).catch(() => undefined);
        throw new ExternalServiceError('Failed to create checkout session');
      }
      return { url: session.url!, quote, quoteHash: hash, sessionId: session.id };
    } catch (error) {
      const product = productForLog as StoreProductRow | null;
      const purchase = purchaseForLog as RealMoneyPurchaseRow | null;
      await storeRepo.insertTransactionLog({
        eventType: 'checkout_session_failed',
        outcome: 'failure',
        purchaseId: purchase?.id ?? null,
        userId: user.id,
        productId: product?.id ?? null,
        errorCode: error instanceof AppError ? error.code : null,
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
        requestId: getRequestId(),
        metadata: { productSlug } as unknown as Json,
      }).catch(() => undefined);
      if (error instanceof AppError) throw error;
      logger.error({ err: error, userId: user.id, productSlug }, 'Failed to create real-money checkout session');
      throw new ExternalServiceError('Failed to create checkout session');
    }
  },

  /**
   * A completed reduced-tier Checkout holds an authorization only. Captured when the card may pay the reduced price
   * (`cardMayPayReduced`) and the session still matches its purchase; otherwise the hold is voided (the buyer is never charged)
   * and the purchase fails, freeing a once-only claim. Safe to repeat: capture and void use per-purchase idempotency
   * keys, and fulfilment is deduplicated by event id. Returns the captured payment to fulfil, or null.
   */
  async settleReducedTier(event: { id: string; type: string }, session: Stripe.Checkout.Session): Promise<CapturedPayment | null> {
    const purchaseId = session.metadata?.purchaseId;
    const paymentIntentId = idOf(session.payment_intent);
    if (session.status !== 'complete' || !paymentIntentId || !purchaseId || !/^[0-9a-f-]{36}$/i.test(purchaseId)) return null;
    const client = requireStripe();
    const purchase = await realMoneyRepo.getPurchase(purchaseId);
    if (!purchase || purchase.grant_quote == null) {
      // The account (and its purchases) is gone: release the hold rather than leave it on the card for days.
      const orphan = await client.paymentIntents.retrieve(paymentIntentId);
      if (orphan.status === 'requires_capture') await client.paymentIntents.cancel(paymentIntentId, {}, { idempotencyKey: `qb-void-${paymentIntentId}` });
      logger.error({ purchaseId, sessionId: session.id }, 'Reduced-tier checkout without its purchase; hold voided');
      return null;
    }
    // Already decided and refunded: a later event never delivers it, even if the card would be accepted by now.
    if (purchase.tier_check != null && asJson<TierCheck>(purchase.tier_check).outcome === 'refunded') {
      await this.refundOwed(purchase.id);
      return null;
    }
    const quote = parseQuote(purchase.grant_quote);
    let intent = await client.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const cardCountry = cardCountryOf(intent);
    const matches = quote.tier === 'reduced' && sessionMatches(session, purchase, quote) && intent.metadata?.purchaseId === purchase.id;
    const cardFits = cardMayPayReduced(cardCountry);
    // A once-only bundle whose claim moved to another purchase meanwhile (this webhook came late) is not captured.
    const product = await storeRepo.getProductById(purchase.product_id);
    const claimKey = claimKeyFor(product, quote);
    const claim = claimKey ? await realMoneyRepo.getChestClaim(purchase.user_id, claimKey) : null;
    const claimFree = !claim || claim.purchase_id === purchase.id;

    if (intent.status === 'requires_capture') {
      if (matches && cardFits && claimFree) {
        intent = await client.paymentIntents.capture(paymentIntentId, {}, { idempotencyKey: `qb-capture-${purchase.id}` });
      } else {
        intent = await client.paymentIntents.cancel(paymentIntentId, {}, { idempotencyKey: `qb-void-${purchase.id}` });
      }
    }
    if (intent.status === 'succeeded') {
      const inFull = intent.amount_received === session.amount_total && intent.currency?.toLowerCase() === session.currency?.toLowerCase();
      if (matches && cardFits && inFull) return { ...receivedOf(intent), paymentIntentId, cardCountry };
      // Captured outside this webhook (e.g. by hand) for a card or session that doesn't qualify, or for less than the
      // quote: never granted. The purchase fails (freeing a once-only claim) and the charge is refunded until Stripe
      // shows it refunded (refundOwed: skips what support already refunded; the reconciler retries a failed refund).
      logger.error({ purchaseId, sessionId: session.id, cardCountry, matches, inFull }, 'Reduced-tier payment captured without qualifying; refunding, not granted');
      await this.failReducedTierInTx(event, session, purchase.id, paymentIntentId, {
        outcome: 'refunded', reason: !cardFits ? 'tier_mismatch' : 'quote_mismatch', cardCountry, eventId: event.id, paymentIntentId,
      });
      await this.refundOwed(purchase.id);
      return null;
    }
    if (intent.status !== 'canceled') {
      throw new AppError('Reduced-tier payment is not settled yet', 409, ErrorCode.CONFLICT, { purchaseId, status: intent.status });
    }
    const reason: TierCheck['reason'] = !cardFits ? 'tier_mismatch' : !matches ? 'quote_mismatch' : !claimFree ? 'claim_taken' : 'authorization_lost';
    await this.failReducedTierInTx(event, session, purchase.id, paymentIntentId, { outcome: 'voided', reason, cardCountry, eventId: event.id });
    return null;
  },

  /** A reduced-tier checkout that is never granted (hold voided, or a non-qualifying capture refunded): fails it. */
  async failReducedTierInTx(
    event: { id: string; type: string },
    session: Stripe.Checkout.Session,
    purchaseId: string,
    paymentIntentId: string,
    check: TierCheck
  ): Promise<void> {
    await sql.begin(async (tx) => {
      if (!(await realMoneyRepo.recordWebhookEventInTx(tx, event.id, event.type, session.id))) return;
      await this.attachSessionInTx(tx, session);
      const locked = await realMoneyRepo.getPurchaseForUpdateInTx(tx, purchaseId);
      if (!locked || (locked.status !== 'pending' && locked.status !== 'failed')) return;
      if (await realMoneyRepo.markFailedInTx(tx, locked.id)) await realMoneyRepo.releaseChestClaimInTx(tx, locked.id);
      await realMoneyRepo.setTierCheckInTx(tx, locked.id, check as unknown as Json);
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'fulfillment_failed',
        outcome: 'failure',
        purchaseId: locked.id,
        userId: locked.user_id,
        productId: locked.product_id,
        stripeCheckoutId: session.id,
        stripePaymentIntent: paymentIntentId,
        reason: `reduced_tier_${check.outcome === 'refunded' ? 'refunded_' : ''}${check.reason}`,
        requestId: getRequestId(),
        metadata: { ...check, eventType: event.type } as unknown as Json,
      });
    });
  },

  /** A Season 3 standard-tier session's payment as Stripe received it (read before the fulfilment transaction). */
  async paymentReceived(session: Pick<Stripe.Checkout.Session, 'payment_intent'>): Promise<PaymentReceived | null> {
    const intentId = idOf(session.payment_intent);
    if (!intentId) return null;
    return receivedOf(await requireStripe().paymentIntents.retrieve(intentId));
  },

  /** Before marking a Season 3 purchase paid: bind it to the session from the signed event (metadata purchase id). */
  async attachSessionInTx(tx: TransactionSql, session: Pick<Stripe.Checkout.Session, 'id' | 'metadata'>): Promise<void> {
    const purchaseId = session.metadata?.purchaseId;
    if (purchaseId && /^[0-9a-f-]{36}$/i.test(purchaseId)) await realMoneyRepo.attachCheckoutIdInTx(tx, purchaseId, session.id);
  },

  /** A Season 3 purchase that failed locally (its session response was lost) but Stripe reports paid. */
  async completeFailedPaidInTx(tx: TransactionSql, checkoutId: string, paymentIntentId: string | null): Promise<RealMoneyPurchaseRow | null> {
    return realMoneyRepo.markFailedPaidCompletedInTx(tx, checkoutId, paymentIntentId);
  },

  /**
   * Grants a paid Season 3 purchase in the fulfilment transaction (purchase row already completed and locked):
   * exactly the quote, except a bundle cosmetic owned by now (bought for coins meanwhile) is paid as its quoted coins.
   * The signed session must match the purchase, its quote hash and the amount in the catalogue currency, and Stripe
   * must have received exactly the session's amount in its currency (`payment`, read from the PaymentIntent before this
   * transaction): a standard-tier session paid, or a reduced-tier hold this webhook captured.
   * A once-only bundle already granted to another purchase grants nothing here (`duplicateOf`): that charge is
   * refunded after the transaction (refundOwed).
   */
  async grantInTx(
    tx: TransactionSql,
    purchase: RealMoneyPurchaseRow,
    session: Stripe.Checkout.Session | null,
    payment: PaymentReceived | CapturedPayment | null = null
  ): Promise<RealMoneyGrantResult> {
    const quote = parseQuote(purchase.grant_quote);
    if (!session) throw new AppError('A Season 3 purchase needs its Checkout session', 500, ErrorCode.INTERNAL_ERROR, { purchaseId: purchase.id });
    const received = payment !== null
      && payment.paymentIntentId === idOf(session.payment_intent)
      && payment.status === 'succeeded'
      && payment.amountReceived === session.amount_total
      && payment.currency === session.currency?.toLowerCase();
    const paid = received && (quote.tier === 'reduced'
      ? isCaptured(payment) && cardMayPayReduced(payment.cardCountry)
      : session.payment_status === 'paid');
    if (!paid || !sessionMatches(session, purchase, quote)) {
      throw new AppError('Checkout session does not match its purchase', 500, ErrorCode.INTERNAL_ERROR, {
        purchaseId: purchase.id,
        sessionId: session.id,
        paymentStatus: session.payment_status,
        tier: quote.tier,
        cardCountry: isCaptured(payment) ? payment.cardCountry : null,
        charged: chargedInSourceCurrency(session),
        received: payment ? { status: payment.status, amount: payment.amountReceived, currency: payment.currency } : null,
      });
    }
    return deliverPaidQuote(tx, purchase, payment);
  },

  /**
   * A granted Season Pass covers every Season Road item of its season, including those added to the catalogue after
   * it was paid: the missing ones the member doesn't hold are granted under the original purchase and appended to its
   * grant_result.items (so a full refund takes them like the rest). Not for a duplicate, an empty or a fully reversed
   * pass. Only while the Road is live (Road, Rewards and Items on). Lock order as fulfilment: purchase → wallet →
   * inventory. Safe to repeat. Returns the items added.
   */
  async catchUpSeasonPass(userId: string, roadSeason?: number): Promise<number> {
    if (!roadItemsLive()) return 0;
    const passes = await sql<Array<{ id: string }>>`
      SELECT p.id FROM store_purchases p JOIN store_products sp ON sp.id = p.product_id
      WHERE p.user_id = ${userId} AND p.status = 'completed' AND p.grant_result IS NOT NULL
        AND sp.type = 'chest' AND sp.metadata @> ${sql.json(roadSeason === undefined ? { pass: true } : { pass: true, season: roadSeason })}
        -- Read-only pre-check (no lock unless the member lacks a Road item of the pass's season).
        AND EXISTS (
          SELECT 1 FROM store_products r
          WHERE r.type = 'cosmetic' AND r.metadata->'earn'->>'source' = 'road' AND r.metadata->'earn'->>'season' = sp.metadata->>'season'
            AND r.metadata->>'acquire' = 'earn' AND r.metadata->>'buyVia' IS NULL
            AND NOT EXISTS (SELECT 1 FROM user_inventory ui WHERE ui.user_id = p.user_id AND ui.product_id = r.id))
      ORDER BY p.created_at`;
    let added = 0;
    for (const pass of passes) added += (await sql.begin((tx) => realMoneyService.catchUpSeasonPassInTx(tx, pass.id))) as number;
    return added;
  },

  async catchUpSeasonPassInTx(tx: TransactionSql, purchaseId: string): Promise<number> {
    if (!roadItemsLive()) return 0;
    const purchase = await realMoneyRepo.getPurchaseForUpdateInTx(tx, purchaseId);
    if (!purchase || purchase.status !== 'completed' || purchase.grant_result == null || passFullyReversed(purchase)) return 0;
    const result = parseResult(purchase.grant_result);
    if (result.duplicateOf || result.nothingLeft) return 0;
    const product = await storeRepo.getProductByIdInTx(tx, purchase.product_id);
    if (!product || !isSeasonPassRow(product)) return 0;
    const userId = purchase.user_id;
    if (!(await storeRepo.getWalletForUpdateInTx(tx, userId))) return 0;
    const listed = [...parseQuote(purchase.grant_quote).items.map((item) => item.productId), ...result.items.map((item) => item.productId)];
    const missing = byProductId(await passExtrasInTx(tx, product, listed));
    if (missing.length === 0) return 0;
    const owned = await realMoneyRepo.lockInventoryInTx(tx, userId, missing.map((item) => item.productId));
    const added: RealMoneyGrantResult['items'] = [];
    for (const item of missing) {
      if (owned.has(item.productId)) continue;
      await storeRepo.upsertInventoryInTx(tx, userId, item.productId, 1);
      added.push({ slug: item.slug, productId: item.productId, type: 'cosmetic', quantity: 1 });
    }
    if (added.length === 0) return 0;
    await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, { ...result, items: [...result.items, ...added] } as unknown as Json);
    await storeRepo.insertTransactionLogInTx(tx, {
      eventType: 'fulfillment_succeeded',
      outcome: 'success',
      purchaseId: purchase.id,
      userId,
      productId: purchase.product_id,
      inventoryDelta: Object.fromEntries(added.map((item) => [item.slug, 1])) as unknown as Json,
      reason: 'season_pass_catch_up',
      requestId: getRequestId(),
      metadata: { productSlug: product.slug, added: added.map((item) => item.slug) } as unknown as Json,
    });
    return added.length;
  },

  /** An unpaid session ended (expired, async payment failed): the purchase fails and lets go of a once-only claim. */
  async closeUnpaidCheckout(event: { id: string; type: string }, session: Pick<Stripe.Checkout.Session, 'id' | 'metadata'>): Promise<void> {
    const checkoutId = session.id;
    await sql.begin(async (tx) => {
      if (!(await realMoneyRepo.recordWebhookEventInTx(tx, event.id, event.type, checkoutId))) return;
      await this.attachSessionInTx(tx, session);
      const purchase = await realMoneyRepo.getPurchaseByCheckoutIdForUpdateInTx(tx, checkoutId);
      if (!purchase) return;
      if (await realMoneyRepo.markFailedInTx(tx, purchase.id)) await realMoneyRepo.releaseChestClaimInTx(tx, purchase.id);
    });
  },

  /** Refunds (pending or succeeded) and disputes (open or lost) of a payment as Stripe reports them now. */
  async readReversals(paymentIntentId: string): Promise<ReversalSnapshot> {
    const client = requireStripe();
    const [clock] = await sql<Array<{ t: string }>>`SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS t`;
    const readAt = Number(clock!.t);
    const intent = await client.paymentIntents.retrieve(paymentIntentId);
    const currency = (intent.currency ?? '').toLowerCase();
    const allRefunds = await listAll<Stripe.Refund>(client.refunds.list({ payment_intent: paymentIntentId, limit: 100 }));
    const refunds = allRefunds.filter((refund) => COUNTED_REFUND.has(refund.status ?? ''));
    const disputes = (await listAll<Stripe.Dispute>(client.disputes.list({ payment_intent: paymentIntentId, limit: 100 })))
      .filter((dispute) => COUNTED_DISPUTE.has(dispute.status));
    const received = intent.amount_received ?? 0;
    const sameCurrency = (item: { currency?: string | null; id: string }, kind: string) => {
      if (item.currency?.toLowerCase() === currency) return true;
      // Stripe states refunds and disputes in the charge's currency; anything else is left for support, never guessed.
      logger.error({ paymentIntentId, id: item.id, kind, currency: item.currency, paymentCurrency: currency }, 'Reversal in another currency than its payment; not counted');
      return false;
    };
    const countedRefunds = refunds.filter((refund) => sameCurrency(refund, 'refund'));
    const countedDisputes = disputes.filter((dispute) => sameCurrency(dispute, 'dispute'));
    return {
      readAt,
      receivedCents: received,
      currency,
      refundedCents: countedRefunds.reduce((sum, refund) => sum + refund.amount, 0),
      disputedCents: countedDisputes.reduce((sum, dispute) => sum + dispute.amount, 0),
      refundIds: countedRefunds.map((refund) => refund.id).sort(),
      disputeIds: countedDisputes.map((dispute) => dispute.id).sort(),
      failedRefunds: allRefunds.filter((refund) => refund.status === 'failed' || refund.status === 'canceled').length,
      provisional: countedRefunds.some((refund) => refund.status !== 'succeeded') || countedDisputes.some((dispute) => dispute.status !== 'lost'),
    };
  },

  /**
   * Any refund or dispute event (charge.refunded, refund.*, charge.refund.updated, charge.dispute.*): re-reads every
   * refund and dispute of the payment from Stripe (outside the transaction) and moves the purchase to that state. The
   * share reversed (refunded + disputed, of what was received) takes back that share of the granted coins; all of it
   * also takes back the items (except an item the member also earned). Coins the wallet no longer holds become a debt.
   * Less reversed than before (a refund failed, a dispute won) gives back the difference: the debt first, then coins,
   * items (a cosmetic owned again meanwhile as its quoted coins). A once-only claim stays used. A reversal of a
   * purchase not fulfilled yet is retried (Stripe redelivers; the reconciler also catches up).
   */
  async reconcileReversals(event: { id: string; type: string }, paymentIntentId: string): Promise<'applied' | 'unchanged' | 'ignored' | 'stale' | 'duplicate'> {
    let found = await realMoneyRepo.getPurchaseByPaymentIntent(paymentIntentId);
    if (!found) {
      const intent = await requireStripe().paymentIntents.retrieve(paymentIntentId);
      const purchaseId = intent.metadata?.purchaseId;
      found = purchaseId && /^[0-9a-f-]{36}$/i.test(purchaseId) ? await realMoneyRepo.getPurchase(purchaseId) : null;
    }
    if (!found || found.grant_quote == null) return 'ignored';
    // A voided reduced-tier hold was never charged: its release is not a refund of anything granted.
    if (found.tier_check != null && asJson<TierCheck>(found.tier_check).outcome !== 'captured') return 'ignored';
    if (found.status !== 'completed' && found.status !== 'refunded') {
      // Kept on the row: applied right after the fulfilment, or by the reconciler, even once Stripe stops retrying.
      if (found.status === 'pending') await realMoneyRepo.markReversalDue(found.id);
      throw new AppError('Reversal arrived before its purchase was fulfilled', 409, ErrorCode.CONFLICT, { purchaseId: found.id, eventId: event.id });
    }
    if (found.grant_result == null) {
      await realMoneyRepo.markReversalDue(found.id);
      return 'ignored';
    }
    // A read that lost the race to a newer one is simply read again (it would be at least as new).
    for (let attempt = 0; ; attempt += 1) {
      const snapshot = await this.readReversals(paymentIntentId);
      if (snapshot.receivedCents <= 0) {
        if (found.reversal_due_at) await sql.begin((tx) => realMoneyRepo.clearReversalDueInTx(tx, found.id, snapshot.readAt));
        return 'ignored';
      }
      const outcome = await this.applyReversalSnapshot(event, paymentIntentId, found.id, snapshot);
      if (outcome !== 'stale') return outcome;
      // Still older than what is stored (e.g. the database clock stepped back): fail, so Stripe delivers it again.
      if (attempt >= 2) throw new AppError('Reversal state read is older than the one applied; retry', 409, ErrorCode.CONFLICT, { purchaseId: found.id, eventId: event.id });
    }
  },

  async applyReversalSnapshot(
    event: { id: string; type: string },
    paymentIntentId: string | null,
    purchaseId: string,
    snapshot: ReversalSnapshot
  ): Promise<'applied' | 'unchanged' | 'ignored' | 'stale' | 'duplicate'> {
    let packsMovedFor = null as string | null;
    let undressed = null as string | null;
    const redundantPurchases: string[] = [];
    const outcome: 'applied' | 'unchanged' | 'ignored' | 'stale' | 'duplicate' = await sql.begin(async (tx) => {
      const purchase = await realMoneyRepo.getPurchaseForUpdateInTx(tx, purchaseId);
      if (!purchase || purchase.grant_result == null || (purchase.status !== 'completed' && purchase.status !== 'refunded')) return 'ignored';
      const before = reversalStateOf(purchase.clawback);
      if (before && before.readAt >= snapshot.readAt) return 'stale';
      if (!(await realMoneyRepo.recordWebhookEventInTx(tx, event.id, event.type, paymentIntentId ?? purchaseId))) return 'duplicate';
      // A read begun after the reversal that came before the fulfilment shows it: the marker is settled. An older read
      // (e.g. the reconciler's, taken before the fulfilment) leaves it for a fresh read.
      await realMoneyRepo.clearReversalDueInTx(tx, purchase.id, snapshot.readAt);
      const userId = purchase.user_id;
      const wallet = await storeRepo.getWalletForUpdateInTx(tx, userId);
      if (!wallet) return 'ignored';
      const outstandingDebt = await realMoneyRepo.getCoinDebtInTx(tx, userId);
      const granted = parseResult(purchase.grant_result);

      const reversedCents = Math.min(snapshot.receivedCents, snapshot.refundedCents + snapshot.disputedCents);
      const full = reversedCents >= snapshot.receivedCents;
      const grantedMinor = wholeCoinsToMinor(granted.totalCoins);
      const converted = before?.convertedOnRestore ?? [];
      const convertedMinor = converted.reduce((sum, entry) => sum + entry.coinsMinor, 0);
      const targetOwed = full ? grantedMinor + convertedMinor : Math.floor((grantedMinor * reversedCents) / snapshot.receivedCents);

      const state: ReversalState = {
        v: 2,
        readAt: snapshot.readAt,
        receivedCents: snapshot.receivedCents,
        currency: snapshot.currency,
        refundedCents: snapshot.refundedCents,
        disputedCents: snapshot.disputedCents,
        refundIds: snapshot.refundIds,
        disputeIds: snapshot.disputeIds,
        full,
        provisional: snapshot.provisional === true,
        ...(before?.paidTwiceWith ? { paidTwiceWith: before.paidTwiceWith } : {}),
        ...(before?.redundantPending?.length ? { redundantPending: before.redundantPending } : {}),
        owedMinor: before?.owedMinor ?? 0,
        // Part of a debt may have been repaid by coins earned since: only what is still outstanding can be cancelled.
        debtMinor: Math.min(before?.debtMinor ?? 0, outstandingDebt),
        coinsTaken: 0,
        items: before?.items ?? [],
        itemsShortfall: before?.itemsShortfall ?? {},
        itemsRetained: before?.itemsRetained ?? [],
        lastEventId: event.id,
        ...(converted.length > 0 ? { convertedOnRestore: converted } : {}),
        ...(before?.duplicateRefundId ? { duplicateRefundId: before.duplicateRefundId } : {}),
      };

      let coinsDeltaMinor = 0;
      const inventoryDelta: Record<string, number> = {};
      const delta = targetOwed - state.owedMinor;
      if (delta > 0) {
        const take = Math.min(coinPartsToMinor(wallet.coins, wallet.coin_fraction_minor ?? 0), delta);
        if (take > 0 && !(await storeRepo.adjustWalletMinorInTx(tx, userId, -take))) {
          throw new AppError('Failed to claw back coins', 500, ErrorCode.INTERNAL_ERROR, { purchaseId: purchase.id });
        }
        if (delta - take > 0) await realMoneyRepo.addCoinDebtInTx(tx, userId, purchase.id, delta - take, 'reversal');
        coinsDeltaMinor -= take;
        state.debtMinor += delta - take;
      } else if (delta < 0) {
        const cancel = Math.min(state.debtMinor, -delta);
        if (cancel > 0) await realMoneyRepo.addCoinDebtInTx(tx, userId, purchase.id, -cancel, 'reversal_undone');
        state.debtMinor -= cancel;
        const back = -delta - cancel;
        if (back > 0) await storeRepo.adjustWalletMinorInTx(tx, userId, back);
        coinsDeltaMinor += back;
      }
      state.owedMinor = targetOwed;
      state.debtMinor = Math.min(state.debtMinor, state.owedMinor);

      const itemsTaken = before?.full === true;
      if (granted.freezes) {
        const taken = before?.freezesTaken ?? 0;
        state.freezesTaken = taken;
        if (full !== itemsTaken) {
          const delta = full ? -granted.freezes : taken;
          if (delta) state.freezesTaken -= await changeFreezes(tx, userId, delta, `freeze-reversal:${purchase.id}:${event.id}`);
        }
      }
      if (full && !itemsTaken) {
        const kits = parseQuote(purchase.grant_quote).kit ? await realMoneyRepo.otherFanKitsInTx(tx, userId, purchase.id) : [];
        // A shirt this kit left out because another one had given it was kept for this kit if that one was refunded first.
        const keptForThis = kits.length === 0 ? [] : parseQuote(purchase.grant_quote).items
          .filter((item) => granted.skipped?.includes(item.slug) && kits.some((kit) => kit.gave.has(item.productId)))
          .map(({ slug, productId, type, quantity }) => ({ slug, productId, type, quantity }));
        const items = byProductId([...granted.items, ...keptForThis]);
        const held = await realMoneyRepo.lockInventoryInTx(tx, userId, items.map((item) => item.productId));
        const earned = await realMoneyRepo.earnedProductIdsInTx(tx, userId, items.map((item) => item.productId));
        const bought = await realMoneyRepo.boughtLookIdsInTx(tx, userId, items.map((item) => item.productId));
        state.items = [];
        state.itemsShortfall = {};
        state.itemsRetained = [];
        const paidOut = new Set(converted.map((entry) => entry.productId));
        for (const item of items) {
          // Paid out as coins on an earlier restore (its coins are owed above), or also earned: the copy held stays.
          if (paidOut.has(item.productId)) continue;
          // Bought with coins, or another kit the member paid for has it too: it stays theirs.
          if (earned.has(item.productId) || bought.has(item.productId) || kits.some((kit) => kit.live && (kit.gave.has(item.productId) || kit.skipped.has(item.slug)))) {
            state.itemsRetained.push(item.slug);
            continue;
          }
          const heldBefore = held.get(item.productId) ?? 0;
          const taken = await realMoneyRepo.takeInventoryInTx(tx, userId, item.productId, item.quantity, heldBefore);
          if (taken > 0) {
            state.items.push({ slug: item.slug, productId: item.productId, quantity: taken });
            inventoryDelta[item.slug] = -taken;
            // The last copy of an avatar part (a bundle's jersey) leaves the figure with it.
            if (taken >= heldBefore) {
              await unequipIfAvatarPartInTx(tx, userId, item.productId);
              undressed = userId;
            }
          }
          if (taken < item.quantity) state.itemsShortfall[item.slug] = item.quantity - taken;
        }
      } else if (!full && itemsTaken && before.items.length + before.itemsRetained.length > 0) {
        const quote = parseQuote(purchase.grant_quote);
        const value = new Map(quote.items.map((item) => [item.productId, item.value]));
        const kits = quote.kit ? await realMoneyRepo.otherFanKitsInTx(tx, userId, purchase.id) : [];
        // (Shirts only: a celebration or an animation two kits both drew is paid out as coins.)
        const shirts = new Set(quote.items.filter((item) => item.type === 'avatar').map((item) => item.productId));
        const sharedByLiveKit = (item: { slug: string; productId: string }) => shirts.has(item.productId) && kits.some((kit) => kit.live && (kit.gave.has(item.productId) || kit.paid.has(item.productId) || kit.skipped.has(item.slug)));
        // What stayed for another kit went with that kit if it was refunded since: this one, paid again, gives it back.
        const stayed = kits.length === 0 ? [] : quote.items.filter((item) => before.itemsRetained.includes(item.slug))
          .map(({ slug, productId, quantity }) => ({ slug, productId, quantity }));
        // (Taken with the other kit and held again: a copy they have bought since, which is not this kit's to take later.)
        const retained = new Set(stayed.filter((item) => !kits.some((kit) => kit.took.has(item.productId))).map((item) => item.productId));
        const items = byProductId([...before.items, ...stayed]);
        const owned = await realMoneyRepo.lockInventoryInTx(tx, userId, items.map((item) => item.productId));
        let valueBackMinor = 0;
        for (const item of items) {
          // Never taken from here, or theirs through another kit they have paid for: nothing to give, nothing to pay.
          if (owned.has(item.productId) && (retained.has(item.productId) || sharedByLiveKit(item))) continue;
          // Held once (a game cosmetic or an avatar jersey): a copy owned again meanwhile is paid as coins, never doubled.
          const heldType = owned.has(item.productId) ? (await storeRepo.getProductByIdInTx(tx, item.productId))?.type : undefined;
          const cosmeticOwned = heldType === 'cosmetic' || heldType === 'avatar';
          if (cosmeticOwned) {
            const coinsMinor = wholeCoinsToMinor((value.get(item.productId) ?? 0) * item.quantity);
            valueBackMinor += coinsMinor;
            state.convertedOnRestore = [...(state.convertedOnRestore ?? []), { slug: item.slug, productId: item.productId, coinsMinor }];
            continue;
          }
          await storeRepo.upsertInventoryInTx(tx, userId, item.productId, item.quantity);
          inventoryDelta[item.slug] = item.quantity;
        }
        if (valueBackMinor > 0) await storeRepo.adjustWalletMinorInTx(tx, userId, valueBackMinor);
        coinsDeltaMinor += valueBackMinor;
        state.items = [];
        state.itemsShortfall = {};
        state.itemsRetained = [];
      } else if (!full && itemsTaken) {
        state.items = [];
        state.itemsShortfall = {};
        state.itemsRetained = [];
      }
      // Auction packs follow the items: gone while the payment is fully reversed, back when the reversal is undone.
      if ((granted.packs?.length ?? 0) > 0) {
        const moved = full && !itemsTaken
          ? (await auctionPackEntitlementsRepo.revokePurchaseInTx(tx, purchase.id)).map((slug) => [slug, -1] as const)
          : !full && itemsTaken
            ? (await auctionPackEntitlementsRepo.restorePurchaseInTx(tx, purchase.id)).map((slug) => [slug, 1] as const)
            : [];
        for (const [slug, change] of moved) inventoryDelta[`auction_pack:${slug}`] = change;
        if (moved.length > 0) packsMovedFor = userId;
        // Either payment can be restored last. Persist the other ids here, then compare grant order and
        // verify full coverage after commit without locking a second purchase under the wallet lock.
        if (moved.some(([, change]) => change > 0)) {
          const overlapping = await tx.unsafe<{ id: string }[]>(
            `SELECT DISTINCT e.purchase_id AS id FROM auction_pack_entitlements e
             JOIN auction_pack_entitlements restored ON restored.purchase_id = $2 AND restored.pack_slug = e.pack_slug
             WHERE e.user_id = $1 AND e.purchase_id <> $2 AND e.revoked_at IS NULL AND restored.revoked_at IS NULL`,
            [userId, purchase.id]
          );
          redundantPurchases.push(...overlapping.map((row) => row.id));
          if (redundantPurchases.length > 0) {
            // Kept on this purchase in the same commit: marked and refunded right after, or by the sweep after a crash.
            state.redundantPending = [...new Set([...(state.redundantPending ?? []), ...redundantPurchases])];
          }
          if (overlapping.length > 0) {
            state.paidTwiceWith = [...new Set([...(state.paidTwiceWith ?? []), ...overlapping.map((row) => row.id)])];
            logger.warn({ purchaseId: purchase.id, userId, otherPurchases: state.paidTwiceWith }, 'Auction packs restored that the buyer bought again meanwhile');
          }
        }
      }
      state.coinsTaken = (state.owedMinor - state.debtMinor) / COIN_MINOR_SCALE;

      await realMoneyRepo.setReversalInTx(tx, purchase.id, full ? 'refunded' : 'completed', state as unknown as Json);
      const changed = coinsDeltaMinor !== 0 || Object.keys(inventoryDelta).length > 0 || delta !== 0;
      if (!changed) return 'unchanged';
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'refund_clawback',
        outcome: 'success',
        purchaseId: purchase.id,
        userId,
        productId: purchase.product_id,
        stripeCheckoutId: purchase.stripe_checkout_id,
        stripePaymentIntent: paymentIntentId,
        coinsDeltaMinor,
        inventoryDelta,
        reason: delta >= 0 ? (snapshot.disputedCents > 0 ? 'dispute' : 'refund') : 'reversal_undone',
        requestId: getRequestId(),
        metadata: { ...state, eventType: event.type, coinsGranted: granted.totalCoins, reversedCents } as unknown as Json,
      });
      return 'applied' as const;
    });
    // The cached account still wears what was just taken off.
    if (undressed) await invalidateByUserId(undressed).catch((error: unknown) => logger.warn({ err: error, userId: undressed }, 'Cached look not dropped after a reversal'));
    if (packsMovedFor) announceAuctionPacksChanged(packsMovedFor);
    if (redundantPurchases.length > 0) await this.settleRedundantPurchases(purchaseId);
    return outcome;
  },

  /**
   * Compare each overlap outside the restore's wallet lock. A failed comparison stays pending for the
   * reconciler. Once marked, the later purchase is eligible for the owed-refund sweep if Stripe fails.
   */
  async settleRedundantPurchases(restoringId: string): Promise<void> {
    const row = await realMoneyRepo.getPurchase(restoringId);
    const pending = reversalStateOf(row?.clawback ?? null)?.redundantPending ?? [];
    for (const id of pending) {
      try {
        const marked = await realMoneyRepo.markRedundantPackPurchase(id, restoringId);
        await realMoneyRepo.dropRedundantPending(restoringId, id);
        if (marked) await this.refundOwed(marked).catch((error: unknown) => logger.warn({ err: error, purchaseId: marked }, 'Redundant Auction pack purchase refund retried later'));
      } catch (error) {
        logger.error({ err: error, purchaseId: id, restoredBy: restoringId }, 'Redundant Auction pack purchase not settled yet; the reconciler retries');
      }
    }
  },

  /**
   * A charge owed back in full: a duplicate once-only charge (grantInTx granted nothing for it) or a reduced-tier
   * capture that never qualified. Refunds what Stripe doesn't already show refunded (pending or succeeded; support may
   * have done it), under a new idempotency key after each failed refund, then (a duplicate) reconciles so the purchase
   * reads refunded. The reconciler calls it again for weeks, so a refund that fails later without its webhook is
   * retried too. Never inside a transaction.
   */
  async refundOwed(purchaseId: string): Promise<boolean> {
    const purchase = await realMoneyRepo.getPurchase(purchaseId);
    if (!purchase) return false;
    const owedResult = purchase.grant_result == null ? null : parseResult(purchase.grant_result);
    const duplicate = owedResult !== null && Boolean(owedResult.duplicateOf || owedResult.nothingLeft || owedResult.redundantOf);
    const check = purchase.tier_check == null ? null : asJson<TierCheck>(purchase.tier_check);
    const pi = duplicate ? purchase.stripe_payment_intent : check?.outcome === 'refunded' ? check.paymentIntentId ?? null : null;
    if (!pi) return false;
    const snapshot = await this.readReversals(pi);
    let refundId: string | null = null;
    if (snapshot.receivedCents > 0 && snapshot.refundedCents + snapshot.disputedCents < snapshot.receivedCents) {
      // A prior attempt may have failed and the original grant may since have been reversed. Never
      // refund the only surviving copy. Already accepted refunds still reconcile below.
      if (owedResult?.redundantOf && !(await realMoneyRepo.recheckRedundantPackPurchase(purchaseId))) {
        await this.reconcileReversals({ id: `reconcile_coverage_${purchaseId}_${snapshot.readAt}`, type: 'reconcile.refund_owed' }, pi);
        return false;
      }
      const refund = await requireStripe().refunds.create(
        { payment_intent: pi, ...(duplicate ? { reason: 'duplicate' as const } : {}), metadata: { purchaseId } },
        { idempotencyKey: `qb-refund-owed-${purchaseId}-${snapshot.failedRefunds}` }
      );
      refundId = refund.id;
      await sql.begin(async (tx) => {
        const locked = await realMoneyRepo.getPurchaseForUpdateInTx(tx, purchaseId);
        if (!locked) return;
        // Two callers at once (the immediate refund and the sweep) get the same idempotent refund: recorded once.
        if (await realMoneyRepo.refundLoggedInTx(tx, purchaseId, refund.id)) return;
        if (duplicate) await realMoneyRepo.setClawbackInTx(tx, purchaseId, ({ ...(reversalStateOf(locked.clawback) ?? emptyReversal()), duplicateRefundId: refund.id }) as unknown as Json);
        await storeRepo.insertTransactionLogInTx(tx, {
          eventType: 'webhook_received',
          outcome: 'success',
          purchaseId,
          userId: locked.user_id,
          productId: locked.product_id,
          stripePaymentIntent: pi,
          reason: duplicate ? 'duplicate_once_only_refunded' : 'ineligible_capture_refunded',
          requestId: getRequestId(),
          metadata: { refundId: refund.id, attempt: snapshot.failedRefunds } as unknown as Json,
        });
      });
    }
    if (duplicate) await this.reconcileReversals({ id: `reconcile_owed_${refundId ?? 'check'}_${snapshot.readAt}`, type: 'reconcile.refund_owed' }, pi);
    return refundId !== null;
  },

  /** The buyer's own purchase by its Checkout session id (the success page polls this). */
  async getPurchaseStatus(userId: string, checkoutId: string) {
    const row = await realMoneyRepo.getPurchaseStatusForUser(userId, checkoutId);
    if (!row || row.grant_quote == null) throw new NotFoundError('Purchase not found');
    const check = row.tier_check == null ? null : asJson<TierCheck>(row.tier_check);
    return {
      status: row.status,
      productSlug: row.product_slug,
      productType: row.product_type,
      quote: parseQuote(row.grant_quote),
      result: row.grant_result == null ? null : parseResult(row.grant_result),
      /** A refund still pending or a dispute still open on it: not settled either way yet. */
      reversalOpen: reversalStateOf(row.clawback ?? null)?.provisional === true,
      /** A reduced-tier hold voided, never charged: the reason and the card's country. */
      voided: check && check.outcome !== 'captured' ? { reason: check.reason ?? 'tier_mismatch', cardCountry: check.cardCountry } : null,
    };
  },
};


// The two providers verify purchases independently. Only delivery of the
// already verified, immutable quote is shared. Stripe metadata stays Stripe-only.
async function deliverPaidQuote(tx: TransactionSql, purchase: RealMoneyPurchaseRow, payment: PaymentReceived | CapturedPayment | null) {
    const quote = parseQuote(purchase.grant_quote);
    const userId = purchase.user_id;
    if (!(await storeRepo.getWalletForUpdateInTx(tx, userId))) throw new NotFoundError('User not found');

    if (quote.kind === 'freeze_pack') {
      const added = await changeFreezes(tx, userId, PACK_SIZE, `freeze-pack:${purchase.id}`, true);
      if (added && payment) await realMoneyRepo.setWithdrawalWaiverInTx(tx, purchase.id);
      // A coin purchase or milestone during checkout can fill a slot. Refund rather than partially grant.
      const result: RealMoneyGrantResult = { coins: 0, totalCoins: 0, items: [], converted: [], ...(added ? { freezes: added } : { nothingLeft: true }) };
      await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, result as unknown as Json);
      return result;
    }

    if (quote.kind === 'auction_pack') {
      // The wallet row lock above serializes a buyer's fulfilments: two payments for the same packs see each other.
      const packs = quote.packs ?? [];
      // Owned rows only, never "free right now": a switch turned off after payment must not turn the purchase into a refund.
      const owned = await auctionPackEntitlementsRepo.heldByInTx(tx, userId);
      if (packs.every((slug) => owned.has(slug))) {
        logger.warn({ purchaseId: purchase.id, userId, packs }, 'Auction packs paid when every one was already held; refunding');
        const empty: RealMoneyGrantResult = { coins: 0, items: [], converted: [], totalCoins: 0, nothingLeft: true, packs: [] };
        await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, empty as unknown as Json);
        return empty;
      }
      // A row for every pack the quote names, held already or not: refunding another purchase never takes one away.
      await auctionPackEntitlementsRepo.grantInTx(tx, userId, purchase.id, packs);
      const granted: RealMoneyGrantResult = { coins: 0, items: [], converted: [], totalCoins: 0, packs: [...packs] };
      await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, granted as unknown as Json);
      if (payment) await realMoneyRepo.setWithdrawalWaiverInTx(tx, purchase.id);
      return granted;
    }

    if ((quote.kind === 'chest' || quote.kind === 'season_pass') && !(await realMoneyRepo.grantChestClaimInTx(tx, purchase.id))) {
      // No claim reserved for this purchase: a lost Stripe response, or the bundle became once-only after the quote.
      // It takes the claim unless another purchase was already granted it: then this one is a duplicate charge.
      const product = await storeRepo.getProductByIdInTx(tx, purchase.product_id);
      const claimKey = claimKeyFor(product, quote);
      if (claimKey) {
        const held = await realMoneyRepo.recordHonouredChestClaimInTx(tx, userId, claimKey, purchase.id);
        if (held.purchase_id !== purchase.id) {
          logger.error({ purchaseId: purchase.id, userId, claimedBy: held.purchase_id }, 'Once-only bundle paid twice; nothing granted, refunding');
          const duplicate: RealMoneyGrantResult = { coins: 0, items: [], converted: [], totalCoins: 0, duplicateOf: held.purchase_id };
          await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, duplicate as unknown as Json);
          return duplicate;
        }
      }
    }

    const passProduct = quote.kind === 'season_pass' ? await storeRepo.getProductByIdInTx(tx, purchase.product_id) : null;
    const extras = passProduct ? await passExtrasInTx(tx, passProduct, quote.items.map((item) => item.productId)) : [];
    const items = byProductId([...quote.items, ...extras]);
    const owned = await realMoneyRepo.lockInventoryInTx(tx, userId, items.map((item) => item.productId));
    // (An item worth no coins is only ever given once: the pass's, and those of a pack that leaves out what is owned.)
    const onlyNew = quote.kind === 'season_pass' || (quote.kind === 'chest' && quote.totalCoins === 0 && items.length > 0 && items.every((item) => item.value === 0));
    if (onlyNew && items.every((item) => owned.has(item.productId))) {
      // Every item earned (or bought) since the quote: nothing to give. The charge is refunded (refundOwed) and the claim freed.
      logger.warn({ purchaseId: purchase.id, userId }, 'Bundle paid with nothing left to give; refunding');
      await realMoneyRepo.releaseGrantedClaimInTx(tx, purchase.id);
      const empty: RealMoneyGrantResult = { coins: 0, items: [], converted: [], totalCoins: 0, skipped: items.map((item) => item.slug), nothingLeft: true };
      await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, empty as unknown as Json);
      return empty;
    }
    const result: RealMoneyGrantResult = {
      coins: quote.coins,
      items: [],
      converted: quote.converted.map((entry) => ({ ...entry, late: false })),
      totalCoins: 0,
    };
    // Two kits paid at once (another club's checkout still open) may hold the same shirts: given once, and never paid
    // out for, nor paid out twice when they were bought with coins meanwhile.
    const otherKits = quote.kit ? (await realMoneyRepo.otherFanKitsInTx(tx, userId, purchase.id)).filter((kit) => kit.live) : [];
    for (const item of items) {
      if (owned.has(item.productId) && (onlyNew || (item.type === 'avatar' && otherKits.some((kit) => kit.gave.has(item.productId) || kit.paid.has(item.productId) || kit.skipped.has(item.slug))))) {
        // Earned by level or bought since the quote: never granted twice, and never paid as coins.
        result.skipped = [...(result.skipped ?? []), item.slug];
        continue;
      }
      if (owned.has(item.productId)) {
        result.converted.push({ slug: item.slug, productId: item.productId, coins: item.value, late: true });
        continue;
      }
      await storeRepo.upsertInventoryInTx(tx, userId, item.productId, item.quantity);
      result.items.push({ slug: item.slug, productId: item.productId, type: item.type, quantity: item.quantity });
    }
    result.totalCoins = result.coins + result.converted.reduce((sum, entry) => sum + entry.coins, 0);
    if (result.totalCoins > 0 && !(await storeRepo.addCoinsInTx(tx, userId, result.totalCoins))) {
      throw new AppError('Failed to apply coin fulfillment', 500, ErrorCode.INTERNAL_ERROR, { purchaseId: purchase.id });
    }
    await realMoneyRepo.saveGrantResultInTx(tx, purchase.id, result as unknown as Json);
    // Paid on Stripe's page, under the waiver line: the moment of consent is the completed payment.
    if (payment) await realMoneyRepo.setWithdrawalWaiverInTx(tx, purchase.id);
    if (isCaptured(payment)) {
      const check: TierCheck = { outcome: 'captured', cardCountry: payment.cardCountry };
      await realMoneyRepo.setTierCheckInTx(tx, purchase.id, check as unknown as Json);
    }
    return result;
}

export async function nativePackSale(slug: string) {
  const listed = await storeRepo.getProductBySlug(slug, true);
  return listed && isAuctionPackRow(listed) && auctionPacksOnSale() ? auctionPackSale() : undefined;
}

export async function nativeQuote(tx: TransactionSql, userId: string, slug: string, choice: string | null, sale?: AuctionPackSale) {
  const product = await storeRepo.getProductBySlugInTx(tx, slug);
  if (!product?.is_active || (isAuctionPackRow(product) ? !auctionPacksOnSale() : !isSeason3ItemsEnabled() || !isSeason3CashOffer(product))) {
    throw new NotFoundError('Store product not found');
  }
  const key = claimKeyOf(product);
  if (key && await realMoneyRepo.getChestClaimInTx(tx, userId, key)) throw alreadyClaimed(product);
  if (isAuctionPackRow(product) && !sale) throw new NotFoundError('Pack unavailable');
  const quote = await quoteInTx(tx, userId, product, 'standard', choice, sale);
  if (quote.kit && await realMoneyRepo.getChestClaimInTx(tx, userId, quote.kit.claim)) throw alreadyClaimed(product);
  if (nothingInside(quote)) throw alreadyClaimed(product);
  if (quote.kind === 'freeze_pack') {
    const [room] = await tx.unsafe('SELECT 1 FROM streak_profiles WHERE user_id=$1 AND freezes <= $2', [userId, STREAK_FREEZE_CAP - PACK_SIZE]);
    if (!room) throw new ConflictError('Freezes full');
  }
  if ((quote.kind === 'season_pass' && !quote.items.length) ||
      (quote.kind === 'auction_pack' && packsAllHeld(quote.packs, await auctionPackEntitlementsRepo.notForSaleToInTx(tx,userId)))) {
    throw alreadyClaimed(product);
  }
  return {productId: product.id, quote, hash: quoteHash(quote)};
}

export async function deliverNativeIntent(tx: TransactionSql, intentId: string, owner: string) {
  // A row only has a reference after provider verification in the same transaction.
  const [intent] = await tx.unsafe<{product_id:string;quote:Json}[]>(
    'SELECT product_id, quote FROM native_store_intents WHERE id=$1 AND user_id=$2 AND reference IS NOT NULL AND purchase_id IS NULL AND product_id IS NOT NULL FOR UPDATE',
    [intentId, owner]);
  if (!intent) throw new ConflictError('Missing verified intent');
  const quote = parseQuote(intent.quote);
  const purchase = await realMoneyRepo.createPendingPurchaseInTx(tx, {
    userId:owner,productId:intent.product_id,amountCents:quote.priceCents,currency:quote.currency,quote:intent.quote,
  });
  await tx.unsafe("UPDATE store_purchases SET status='completed',fulfilled_at=now() WHERE id=$1", [purchase.id]);
  await tx.unsafe('UPDATE native_store_intents SET purchase_id=$2 WHERE id=$1',[intentId,purchase.id]);
  const grant = await deliverPaidQuote(tx,purchase,null);
  // Keep the binding and the grant_result for support even if ownership changed
  // while the payment sheet was open. A rollback would orphan the real charge.
  if (grant.nothingLeft || grant.duplicateOf) {
    logger.error({ purchaseId: purchase.id, intentId }, 'Native purchase needs a provider refund');
    return { needsRefund: true } as const;
  }
  return { purchaseId: purchase.id, packsChanged: Boolean(grant.packs?.length) } as const;
}

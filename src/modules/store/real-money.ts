import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { TransactionSql } from '../../db/index.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { storeRepo } from './store.repo.js';
import { avatarMetadataSchema, coinPackMetadataSchema } from './store.schemas.js';
import { OWNED_SHIRTS_PAY_COINS, picksOf, shirtsOf, type FanKitStock } from './fan-kit.js';
import { parseGameItemMetadata } from './game-items.js';
import { coinBuyable, itemMetaOf } from '../items/items.meta.js';
import { ROAD_LAUNCH_SLUGS } from '../season-road/road.definitions.js';
import { roadItemsLive } from '../season-road/season-road.flags.js';
import type { StoreProductRow } from './store.types.js';
import type { PriceTier } from './price-tier.js';
import type { CheckoutLocale } from './checkout-locales.js';

/**
 * Season 3 real-money products (Stripe Checkout), Lineup A (owner 2026-12-01): three coin packs (type coin_pack,
 * metadata.season 3) and bundles (type chest). Since 2026-12-25 the one bundle on sale is the Fan Kit, made per player
 * (fan-kit.ts); the Starter Kit (once per account, a ball picked from 3) and the Season Set (once per season) are off
 * sale, kept for past receipts, refunds and checkouts still open. Cosmetics and coins only, no first-purchase bonus. Every product has a
 * standard and a reduced USD price (price-tier.ts). Seeded by 20261129120050_store_coin_packs_chests_catalogue.sql.
 * What a checkout will grant is computed once (the quote), stored on the purchase row and hashed into the Stripe
 * session, and the webhook grants exactly that.
 */

export const FREEZE_PACK = 's3_streak_freezes_3';
export const PACK_SIZE = 3;
export const SEASON3 = 3 as const;

/** A bundle cosmetic the buyer already owns pays this share of its store price, rounded down to 25 (owner 2026-11-29). */
export const OWNED_CONVERSION_PERCENT = 75;

/**
 * The coin pack whose rate turns a bundle's coin value into "≈ $": the $9.99 pack ($1 ≈ 2,200 coins). Its slug is an
 * id and keeps its first amount; the pack holds 22,000 coins since 20261221210000.
 */
export const REFERENCE_PACK_SLUG = 's3_coins_18000';

/** Stripe Checkout's page language for ours (Stripe has no Georgian: it picks from the browser). */
export const STRIPE_CHECKOUT_LOCALE: Record<CheckoutLocale, 'en' | 'de' | 'el' | 'es' | 'fr' | 'id' | 'it' | 'auto' | 'pt-BR' | 'ru' | 'tr'> = {
  en: 'en', de: 'de', el: 'el', es: 'es', fr: 'fr', id: 'id', ar: 'auto', it: 'it', ka: 'auto', pt: 'pt-BR', ru: 'ru', tr: 'tr',
};

/**
 * Shown above Stripe's pay button (custom_text.submit): paying is the request for immediate delivery and the
 * acknowledgement that the 14-day withdrawal right ends with it (EU CRD art. 16(m)). Owner 12-01: on Stripe's page,
 * not as a checkbox in ours. Lawyer to confirm before launch.
 */
export const WITHDRAWAL_WAIVER_TEXT: Record<CheckoutLocale, string> = {
  en: 'By paying, you ask us to deliver your purchase now and you lose your 14-day right of withdrawal once it is delivered.',
  de: 'Mit der Zahlung verlangst du die sofortige Lieferung und verlierst mit der Lieferung dein 14-tägiges Widerrufsrecht.',
  el: 'Πληρώνοντας, ζητάς την άμεση παράδοση της αγοράς σου και χάνεις το δικαίωμα υπαναχώρησης 14 ημερών μόλις παραδοθεί.',
  es: 'Al pagar, pides que te entreguemos la compra ahora y pierdes tu derecho de desistimiento de 14 días una vez entregada.',
  id: "Dengan membayar, kamu meminta kami segera menyerahkan produk yang kamu beli. Setelah produk diserahkan, kamu kehilangan hak untuk membatalkan pembelian dalam 14 hari.",
  ar: "عند الدفع، تطلب منا تسليم مشترياتك الآن، وتفقد حقك في التراجع عن الشراء خلال 14 يومًا بمجرد تسليمها.",
  it: 'Con il pagamento richiedi la consegna immediata dell’acquisto e rinunci al diritto di recesso di 14 giorni una volta avvenuta la consegna.',
  fr: 'En payant, tu demandes la livraison immédiate de ton achat et tu perds ton droit de rétractation de 14 jours une fois livré.',
  ka: 'გადახდით ითხოვ შენაძენის ახლავე მიწოდებას და მიწოდების შემდეგ კარგავ უარის თქმის 14-დღიან უფლებას.',
  pt: 'Ao pagar, você pede a entrega imediata da compra e perde seu direito de arrependimento de 14 dias após a entrega.',
  ru: 'Оплачивая, ты просишь доставить покупку сразу и теряешь право на отказ в течение 14 дней после её доставки.',
  tr: 'Ödeme yaparak satın aldığının hemen teslim edilmesini istersin ve teslimattan sonra 14 günlük cayma hakkını kaybedersin.',
};

export function ownedConversionCoins(price: number): number {
  return Math.floor((price * OWNED_CONVERSION_PERCENT) / 100 / 25) * 25;
}

const reducedPriceSchema = z.number().int().min(99);
const slugSchema = z.string().min(1).max(120);

export const season3CoinPackMetadataSchema = coinPackMetadataSchema.extend({
  season: z.literal(SEASON3),
  reducedPriceCents: reducedPriceSchema,
});

export const chestMetadataSchema = z.object({
  season: z.literal(SEASON3),
  chestId: z.string().min(1).max(48).regex(/^[a-z0-9_-]+$/),
  coins: z.number().int().nonnegative(),
  reducedPriceCents: reducedPriceSchema,
  /** 'account': one ever; 'season': one per season; 'club': one per favourite club (Fan Kit). A refunded one still counts (store_chest_claims). */
  limit: z.enum(['account', 'season', 'club']).optional(),
  contents: z.array(z.object({ slug: slugSchema, quantity: z.literal(1) })).max(40),
  /** The buyer picks exactly one of these at checkout (a choice, never chance). */
  choice: z.object({ options: z.array(slugSchema).min(2).max(6) }).optional(),
  /** The Season Pass (owner 12-03): grants every Season Road item of `season`; no contents, coins or pick of its own. */
  pass: z.literal(true).optional(),
  /**
   * The Fan Kit (owner 12-25): what it holds is built per buyer (fan-kit.ts). Its `contents` here are only the example
   * a signed-out visitor sees; a quote never reads them.
   */
  fanKit: z.literal(true).optional(),
  /** Toxic Cards (owner 12-25): what the buyer already owns is left out, never paid as coins; owning all of it, it is not sold. */
  skipOwned: z.literal(true).optional(),
  /** One of the Star Packs (owner 12-30): a whole look, every item of it that pack's alone; listed by `listStarPacks`, not with the other offers. */
  starPack: z.literal(true).optional(),
  /** Star Packs only (owner 12-31, "Star Outfits"): what the whole look costs in coins. With it, the pack is never sold for money. */
  coinPrice: z.number().int().positive().optional(),
  /** A lower price until this moment, then `price_cents` / `reducedPriceCents`. */
  launch: z.object({ priceCents: reducedPriceSchema, reducedPriceCents: reducedPriceSchema, until: z.string().datetime() }).optional(),
});

export type Season3CoinPackMetadata = z.infer<typeof season3CoinPackMetadataSchema>;
export type ChestMetadata = z.infer<typeof chestMetadataSchema>;

const seasonOf = (metadata: unknown): unknown =>
  metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as { season?: unknown }).season : undefined;

/** A coin pack row that belongs to Season 3 (by its metadata marker, whether or not it parses). */
export function isSeason3CoinPackRow(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  return product.type === 'coin_pack' && seasonOf(product.metadata) === SEASON3;
}

/** The season's Season Pass row (a once-per-season chest marked `pass`). */
export function isSeasonPassRow(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  if (product.type !== 'chest') return false;
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  return parsed.success && parsed.data.pass === true;
}

export function isFanKitRow(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  if (product.type !== 'chest') return false;
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  return parsed.success && parsed.data.fanKit === true;
}

export function isStarPackRow(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  if (product.type !== 'chest') return false;
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  return parsed.success && parsed.data.starPack === true;
}

export function isSeason3RealMoneyRow(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  return product.type === 'chest' || isSeason3CoinPackRow(product);
}

/** What a Star Pack costs in coins, or null: not one, or one still sold for money. */
export function starPackCoinPrice(product: Pick<StoreProductRow, 'type' | 'metadata'>): number | null {
  if (product.type !== 'chest') return null;
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  return parsed.success && parsed.data.starPack === true ? parsed.data.coinPrice ?? null : null;
}

// Season Pass rows, and Star Packs sold for coins, are still chests for past receipts and refunds, but cannot start a cash sale.
export function isSeason3CashOffer(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  return isSeason3RealMoneyRow(product) && !isSeasonPassRow(product) && starPackCoinPrice(product) === null;
}

/** An Auction pack sold for money: one pack (`packSlug`) or several at once (`packSlugs`). */
export function isAuctionPackRow(product: Pick<StoreProductRow, 'type'>): boolean {
  return product.type === 'auction_pack';
}

/** Every product sold through this module's quote → checkout → grant chain. */
export function isQuotedRealMoneyRow(product: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  return isSeason3RealMoneyRow(product) || isAuctionPackRow(product);
}

const packSlugSchema = z.string().regex(/^[a-z0-9-]{1,32}$/);
export const auctionPackMetadataSchema = z.union([
  z.object({ packSlug: packSlugSchema }).strict(),
  z.object({ packSlugs: z.array(packSlugSchema).min(2).max(64) }).strict(),
]);

/** The packs an Auction pack product grants, deduplicated, in its own order. */
export function auctionPackSlugsOf(product: StoreProductRow): string[] {
  const parsed = auctionPackMetadataSchema.safeParse(product.metadata);
  if (!parsed.success) throw invalid(product, 'auction pack metadata');
  return 'packSlug' in parsed.data ? [parsed.data.packSlug] : [...new Set(parsed.data.packSlugs)];
}

/** What a bundle line grants: a game cosmetic, or an avatar jersey (both held once, in the inventory). */
export type QuoteItemType = 'cosmetic' | 'avatar';

export interface QuoteItem {
  slug: string;
  productId: string;
  type: QuoteItemType;
  quantity: number;
  /** The bundle line this grant comes from: its own slug, 'choice' for the picked option, 'road' for the pass. */
  from: string;
  /** Coins if already owned (ownedConversionCoins at quote time): a cosmetic owned by the time the payment lands is paid out at this. */
  value: number;
}

export interface QuoteConversion {
  slug: string;
  productId: string;
  /** What the owned cosmetic pays: ownedConversionCoins of its price at quote time. */
  coins: number;
}

/** Everything a real-money purchase grants. Field order is fixed: the hash is over JSON.stringify of this shape. */
export interface RealMoneyQuote {
  v: 2;
  kind: 'coin_pack' | 'chest' | 'season_pass' | 'freeze_pack' | 'auction_pack';
  productSlug: string;
  productId: string;
  tier: PriceTier;
  priceCents: number;
  currency: string;
  /** Coins in the product itself. */
  coins: number;
  /** The option picked from the bundle's choice, or null. */
  choice: string | null;
  items: QuoteItem[];
  /** Bundle cosmetics the buyer already owns, paid out as coins. */
  converted: QuoteConversion[];
  totalCoins: number;
  /** Auction packs only: the packs this purchase lets its buyer host. */
  packs?: string[];
  /** Fan Kit only: whose kit it is, and the once-only claim it uses (the buyer's club may change after the quote). */
  kit?: { claim: string; club: string | null; country: string | null };
}

function normalizeQuote(quote: RealMoneyQuote): RealMoneyQuote {
  return {
    v: 2,
    kind: quote.kind,
    productSlug: quote.productSlug,
    productId: quote.productId,
    tier: quote.tier,
    priceCents: quote.priceCents,
    currency: quote.currency,
    coins: quote.coins,
    choice: quote.choice,
    items: quote.items.map((item) => ({ slug: item.slug, productId: item.productId, type: item.type, quantity: item.quantity, from: item.from, value: item.value })),
    converted: quote.converted.map((entry) => ({ slug: entry.slug, productId: entry.productId, coins: entry.coins })),
    totalCoins: quote.totalCoins,
    // Present only on Auction pack quotes, so every other quote (and its hash) is exactly as before.
    ...(quote.kind === 'auction_pack' ? { packs: [...(quote.packs ?? [])] } : {}),
    ...(quote.kit ? { kit: { claim: quote.kit.claim, club: quote.kit.club, country: quote.kit.country } } : {}),
  };
}

export function quoteHash(quote: RealMoneyQuote): string {
  return createHash('sha256').update(JSON.stringify(normalizeQuote(quote))).digest('hex');
}

const quoteItemSchema = z.object({
  slug: z.string(),
  productId: z.string().uuid(),
  type: z.enum(['cosmetic', 'avatar']),
  quantity: z.number().int().positive(),
  from: z.string(),
  value: z.number().int().nonnegative(),
});

export const realMoneyQuoteSchema = z.object({
  v: z.literal(2),
  kind: z.enum(['coin_pack', 'chest', 'season_pass', 'freeze_pack', 'auction_pack']),
  productSlug: z.string(),
  productId: z.string().uuid(),
  tier: z.enum(['standard', 'reduced']),
  priceCents: z.number().int().positive(),
  currency: z.string(),
  coins: z.number().int().nonnegative(),
  choice: z.string().nullable(),
  items: z.array(quoteItemSchema),
  converted: z.array(z.object({ slug: z.string(), productId: z.string().uuid(), coins: z.number().int().positive() })),
  totalCoins: z.number().int().nonnegative(),
  packs: z.array(packSlugSchema).optional(),
  kit: z.object({ claim: z.string().regex(/^fan_kit_[a-z0-9_-]{1,56}$/), club: z.string().nullable(), country: z.string().nullable() }).optional(),
  redundantOf: z.string().uuid().optional(),
  redundantAt: z.string().optional(),
});

/** What the webhook actually granted (a cosmetic bought for coins between the quote and the payment is paid as coins). */
export interface RealMoneyGrantResult {
  freezes?: number;
  coins: number;
  items: Array<{ slug: string; productId: string; type: QuoteItemType; quantity: number }>;
  converted: Array<{ slug: string; productId: string; coins: number; late: boolean }>;
  totalCoins: number;
  /** A once-only bundle paid again after another purchase was granted it: nothing granted, the charge refunded. */
  duplicateOf?: string;
  /** Items the member held by the time the payment landed, not granted twice: earned meanwhile (Season Pass), or given by another Fan Kit. */
  skipped?: string[];
  /** A Season Pass paid when every item it would grant was already held: nothing granted, the charge refunded. */
  nothingLeft?: boolean;
  /** Auction packs granted (an entitlement row each, under this purchase). */
  packs?: string[];
  /** Bought while that purchase's packs were taken back, which then came back (a dispute won late): refunded. */
  redundantOf?: string;
  /** When it was found redundant (ISO): its refund is retried for 60 days from then, however old the purchase. */
  redundantAt?: string;
}

export const realMoneyGrantResultSchema = z.object({
  freezes: z.literal(PACK_SIZE).optional(),
  coins: z.number().int().nonnegative(),
  items: z.array(quoteItemSchema.omit({ from: true, value: true })),
  converted: z.array(z.object({ slug: z.string(), productId: z.string().uuid(), coins: z.number().int().positive(), late: z.boolean() })),
  totalCoins: z.number().int().nonnegative(),
  duplicateOf: z.string().uuid().optional(),
  skipped: z.array(z.string()).optional(),
  nothingLeft: z.boolean().optional(),
  packs: z.array(packSlugSchema).optional(),
  redundantOf: z.string().uuid().optional(),
  redundantAt: z.string().optional(),
});

function invalid(product: StoreProductRow, detail: string): AppError {
  return new AppError('Invalid real-money product', 500, ErrorCode.INTERNAL_ERROR, { slug: product.slug, detail });
}

function unavailable(product: StoreProductRow, missing: string[]): AppError {
  return new AppError('This item is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { slug: product.slug, missing });
}

export function parseSeason3CoinPack(product: StoreProductRow): Season3CoinPackMetadata {
  const parsed = season3CoinPackMetadataSchema.safeParse(product.metadata);
  if (!parsed.success) throw invalid(product, 'coin pack metadata');
  return parsed.data;
}

export function parseChest(product: StoreProductRow): ChestMetadata {
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  if (!parsed.success) throw invalid(product, 'bundle metadata');
  const data = parsed.data;
  if (data.pass && (data.contents.length > 0 || data.choice || data.coins !== 0 || data.limit !== 'season')) throw invalid(product, 'season pass metadata');
  if ((data.fanKit === true) !== (data.limit === 'club') || (data.fanKit && (data.pass || data.choice))) throw invalid(product, 'fan kit metadata');
  if (data.skipOwned && (data.pass || data.choice || data.fanKit || data.coins !== 0)) throw invalid(product, 'pack metadata');
  if (data.starPack && (!data.skipOwned || data.limit !== 'account' || data.launch)) throw invalid(product, 'star pack metadata');
  if (data.coinPrice !== undefined && !data.starPack) throw invalid(product, 'coin price');
  return data;
}

/**
 * The store_chest_claims key of a limited bundle, or null: the chest id, per season for a once-per-season one. A Fan
 * Kit's depends on whose it is, so it comes from the quote (`claimKeyFor`), never from the product alone.
 */
export function claimKeyOf(product: Pick<StoreProductRow, 'type' | 'metadata'>): string | null {
  if (product.type !== 'chest') return null;
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  if (!parsed.success || !parsed.data.limit || parsed.data.limit === 'club') return null;
  return parsed.data.limit === 'season' ? `${parsed.data.chestId}_s${parsed.data.season}` : parsed.data.chestId;
}

/** The claim a quoted purchase uses. */
export function claimKeyFor(product: Pick<StoreProductRow, 'type' | 'metadata'> | null, quote: Pick<RealMoneyQuote, 'kit'>): string | null {
  return quote.kit?.claim ?? (product ? claimKeyOf(product) : null);
}

export function limitOf(product: Pick<StoreProductRow, 'type' | 'metadata'>): 'account' | 'season' | 'club' | null {
  if (product.type !== 'chest') return null;
  const parsed = chestMetadataSchema.safeParse(product.metadata);
  return parsed.success ? parsed.data.limit ?? null : null;
}

/** A bundle's launch price while it lasts, and what it costs afterwards. */
export function launchOf(product: StoreProductRow, tier: PriceTier, now = Date.now()): { priceCents: number; thenPriceCents: number; until: string } | null {
  if (product.type !== 'chest' || product.slug === FREEZE_PACK) return null;
  const { launch, reducedPriceCents } = parseChest(product);
  if (!launch || now >= Date.parse(launch.until)) return null;
  const priceCents = tier === 'standard' ? launch.priceCents : launch.reducedPriceCents;
  const thenPriceCents = tier === 'standard' ? product.price_cents : reducedPriceCents;
  if (priceCents >= thenPriceCents || launch.reducedPriceCents >= launch.priceCents) throw invalid(product, 'launch price');
  return { priceCents, thenPriceCents, until: launch.until };
}

/** This product's price in a tier (USD cents); the reduced price must sit below the standard one. */
export function tierPriceCents(product: StoreProductRow, tier: PriceTier): number {
  if (!Number.isSafeInteger(product.price_cents) || product.price_cents <= 0) throw invalid(product, 'price');
  if (product.slug === FREEZE_PACK) {
    if (product.type !== 'chest' || product.price_cents !== 99) throw invalid(product, 'freeze pack');
    return 99;
  }
  // One price everywhere (owner 2026-12-16): an Auction pack has no reduced tier.
  if (isAuctionPackRow(product)) return product.price_cents;
  if (isSeasonPassRow(product)) {
    const standard = config.SEASON_PASS_PRICE_CENTS;
    const reduced = config.SEASON_PASS_REDUCED_PRICE_CENTS;
    if (reduced >= standard) throw invalid(product, 'reduced price');
    return tier === 'standard' ? standard : reduced;
  }
  const launch = launchOf(product, tier);
  if (launch) return launch.priceCents;
  if (tier === 'standard') return product.price_cents;
  const reduced = product.type === 'chest' ? parseChest(product).reducedPriceCents : parseSeason3CoinPack(product).reducedPriceCents;
  if (reduced >= product.price_cents) throw invalid(product, 'reduced price');
  return reduced;
}

function baseQuote(product: StoreProductRow, kind: RealMoneyQuote['kind'], tier: PriceTier, coins: number): RealMoneyQuote {
  if (product.currency !== 'usd') throw invalid(product, 'currency');
  return {
    v: 2,
    kind,
    productSlug: product.slug,
    productId: product.id,
    tier,
    priceCents: tierPriceCents(product, tier),
    currency: product.currency,
    coins,
    choice: null,
    items: [],
    converted: [],
    totalCoins: coins,
  };
}

/** An avatar jersey a bundle may hold: an avatar row whose metadata parses and names the jersey slot. */
export function isBundleJersey(row: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  if (row.type !== 'avatar') return false;
  const parsed = avatarMetadataSchema.safeParse(row.metadata);
  return parsed.success && parsed.data.slot === 'jersey';
}

/** Any part of the avatar: a Star Pack's hair, beard, earring, shirts and boots. */
function isAvatarPart(row: Pick<StoreProductRow, 'type' | 'metadata'>): boolean {
  if (row.type !== 'avatar') return false;
  const parsed = avatarMetadataSchema.safeParse(row.metadata);
  return parsed.success && Boolean(parsed.data.slot && parsed.data.avatarPartId);
}

/** Whether this bundle is the one its cash-only item is sold in. */
function soldInside(row: StoreProductRow, metadata: ChestMetadata): boolean {
  const { buyVia } = itemMetaOf(row.metadata);
  if (buyVia === 'star_packs') return metadata.starPack === true && (row.metadata as { pack?: unknown }).pack === metadata.chestId;
  return buyVia !== null && buyVia === metadata.chestId;
}

export function buildFreezePackQuote(product: StoreProductRow): RealMoneyQuote {
  const meta = parseChest(product);
  if (product.slug !== FREEZE_PACK || meta.limit || meta.choice || meta.pass || meta.coins || meta.contents.length) throw invalid(product, 'freeze pack');
  return baseQuote(product, 'freeze_pack', 'standard', 0);
}

export function buildCoinPackQuote(product: StoreProductRow, tier: PriceTier): RealMoneyQuote {
  return baseQuote(product, 'coin_pack', tier, parseSeason3CoinPack(product).coins);
}

/** Always the standard tier: no card-country check, so the payment is captured at once like any standard one. */
export function buildAuctionPackQuote(product: StoreProductRow): RealMoneyQuote {
  // A free pack is everyone's: never part of what is paid for (matches the catalogue).
  return { ...baseQuote(product, 'auction_pack', 'standard', 0), packs: auctionPackSlugsOf(product).filter((slug) => !config.AUCTION_FREE_PACKS.includes(slug)) };
}

/**
 * A bundle's quote for this user now: every content line (and the picked option) must be an active cosmetic or avatar
 * jersey; one the user owns becomes coins at 75% of its current store price (`skipOwned`: is left out). A bundle with a choice needs `choice` to be one of its
 * options. Read in the caller's transaction (FOR SHARE on the products, so the catalogue can't change underneath).
 */
export async function buildChestQuoteInTx(
  tx: TransactionSql,
  userId: string | null,
  product: StoreProductRow,
  tier: PriceTier,
  choice: string | null
): Promise<RealMoneyQuote> {
  const slugs = chestLinesOf(product);
  const rows = await storeRepo.getProductsBySlugsInTx(tx, slugs, { forShare: true });
  const owned = userId ? await storeRepo.getInventoryQuantitiesInTx(tx, userId, rows.map((row) => row.id)) : new Map<string, number>();
  return buildChestQuote(product, tier, choice, new Map(rows.map((row) => [row.slug, row])), owned);
}

/** Every item a bundle names: its fixed lines, then its pick's options. */
export function chestLinesOf(product: StoreProductRow): string[] {
  const { contents, choice } = parseChest(product);
  return [...contents.map((line) => line.slug), ...(choice?.options ?? [])];
}

/** The same quote from rows and an inventory already read (`owned`: by product id). */
export function buildChestQuote(product: StoreProductRow, tier: PriceTier, choice: string | null, bySlug: ReadonlyMap<string, StoreProductRow>, owned: ReadonlyMap<string, number>): RealMoneyQuote {
  const metadata = parseChest(product);
  if (metadata.fanKit) throw invalid(product, 'a Fan Kit is quoted from its stock');
  const quote = baseQuote(product, 'chest', tier, metadata.coins);
  const options = metadata.choice?.options ?? [];
  if (options.length > 0) {
    if (!choice || !options.includes(choice)) {
      throw new AppError('Pick one of the options', 400, ErrorCode.VALIDATION_ERROR, { slug: product.slug, options });
    }
    quote.choice = choice;
  } else if (choice) {
    throw new AppError('This product has no options', 400, ErrorCode.VALIDATION_ERROR, { slug: product.slug });
  }
  const lineSlugs = chestLinesOf(product);
  if (new Set(lineSlugs).size !== lineSlugs.length) throw invalid(product, 'duplicate content line');

  const grantSlugs = [...metadata.contents.map((line) => line.slug), ...(quote.choice ? [quote.choice] : [])];
  const missing: string[] = [];
  for (const slug of lineSlugs) {
    const row = bySlug.get(slug);
    // A line is a game cosmetic or an avatar jersey: both are held once in the inventory and sold for coins on their
    // own. Other avatar parts come only in a Star Pack (a jersey is the one the store shows as a kit).
    if (row && row.type !== 'cosmetic' && !(metadata.starPack ? isAvatarPart(row) : isBundleJersey(row))) throw invalid(product, `content type ${row.type}`);
    if (row && row.type === 'cosmetic' && !parseGameItemMetadata('cosmetic', row.metadata)) throw invalid(product, `cosmetic ${slug}`);
    if (row && (row.currency !== 'coins' || ownedConversionCoins(row.price_cents) <= 0)) throw invalid(product, `cosmetic price ${slug}`);
    const meta = row ? itemMetaOf(row.metadata) : null;
    // Earned items are never sold, for coins or cash.
    if (meta?.acquire === 'earn') {
      throw new AppError('This contains an item that is earned, not sold', 409, ErrorCode.EARN_ONLY, { slug: product.slug, item: slug });
    }
    // An item sold only through one cash product (buyVia, e.g. the Season Set's ball) is never in another one.
    // An option the buyer didn't pick never blocks the others (the misconfigured line itself is unavailable).
    const inside = row !== undefined && soldInside(row, metadata);
    if (meta?.buyVia && !inside) {
      logger.error({ slug: product.slug, item: slug, buyVia: meta.buyVia }, 'Cash bundle line is sold only through another bundle');
      if (grantSlugs.includes(slug)) throw unavailable(product, [slug]);
      continue;
    }
    // Only what this quote grants must be on sale; an off-sale option the buyer didn't pick doesn't block it. An item
    // sold only through this bundle is never listed on its own, so it stays inactive: its own bundle may still grant it.
    const onSale = row !== undefined && (row.is_active || inside);
    if (!onSale && grantSlugs.includes(slug)) missing.push(slug);
  }
  if (missing.length > 0) throw unavailable(product, missing);

  const granted = grantSlugs.map((slug) => bySlug.get(slug)!);
  for (const row of granted) {
    if (owned.has(row.id)) {
      if (!metadata.skipOwned) quote.converted.push({ slug: row.slug, productId: row.id, coins: ownedConversionCoins(row.price_cents) });
    } else {
      quote.items.push({ slug: row.slug, productId: row.id, type: row.type === 'avatar' ? 'avatar' : 'cosmetic', quantity: 1, from: row.slug === quote.choice ? 'choice' : row.slug,
        // (0: bought for coins while the payment was open, it is left out then too.)
        value: metadata.skipOwned ? 0 : ownedConversionCoins(row.price_cents) });
    }
  }
  quote.totalCoins = quote.coins + quote.converted.reduce((sum, entry) => sum + entry.coins, 0);
  return quote;
}

/**
 * A Fan Kit's quote: the picked version of every shirt, a celebration, a card animation and the bundle's coins. A shirt
 * the buyer owns is left out (OWNED_SHIRTS_PAY_COINS); the celebration and the animation are ones they don't own, and
 * pay coins only for a buyer who has every one there is.
 */
export function buildFanKitQuote(product: StoreProductRow, tier: PriceTier, stock: FanKitStock, choice: string | null): RealMoneyQuote {
  const metadata = parseChest(product);
  if (!metadata.fanKit) throw invalid(product, 'not a Fan Kit');
  const quote = baseQuote(product, 'chest', tier, metadata.coins);
  const { kit, owned } = stock;
  const slugs = shirtsOf(kit, choice);
  // The pick of a kit this buyer no longer has (their club or country changed since): the offer is read again.
  if (!slugs) throw new AppError('What this purchase gives has changed', 409, ErrorCode.PRICE_CHANGED, { slug: product.slug, options: picksOf(kit) });
  quote.choice = choice;
  quote.kit = { claim: kit.claim, club: kit.club, country: kit.country };

  const shirts = slugs.map((slug) => ({ slug, row: stock.shirts.get(slug) }));
  const missing = shirts.filter(({ row }) => !row?.is_active).map(({ slug }) => slug);
  if (missing.length > 0) throw unavailable(product, missing);
  const add = (row: StoreProductRow, type: QuoteItemType, from: string, ownedPays: boolean) => {
    const value = ownedConversionCoins(row.price_cents);
    if (row.currency !== 'coins' || value <= 0) throw invalid(product, `price ${row.slug}`);
    if (!owned.has(row.id)) quote.items.push({ slug: row.slug, productId: row.id, type, quantity: 1, from, value });
    else if (ownedPays) quote.converted.push({ slug: row.slug, productId: row.id, coins: value });
  };
  for (const { row } of shirts) {
    if (!isBundleJersey(row!)) throw invalid(product, `shirt ${row!.slug}`);
    add(row!, 'avatar', 'shirt', OWNED_SHIRTS_PAY_COINS);
  }
  for (const row of [stock.celebration, stock.cardAnimation]) {
    if (!row) continue;
    if (!parseGameItemMetadata('cosmetic', row.metadata)) throw invalid(product, `cosmetic ${row.slug}`);
    add(row, 'cosmetic', 'extra', true);
  }
  quote.totalCoins = quote.coins + quote.converted.reduce((sum, entry) => sum + entry.coins, 0);
  return quote;
}

/**
 * Every Season Road item of a season: catalogue rows with a road earn path that are earn-only (inactive by design, never
 * sold alone). A road row that is also sold ('both') is not the pass's: one rule for the pass and the sale guards.
 * The items added with the Road (ROAD_LAUNCH_SLUGS) count only while the Road is live (Road, Rewards and Items on).
 */
export async function roadProductsInTx(tx: TransactionSql, season: number, options: { forShare?: boolean } = {}): Promise<StoreProductRow[]> {
  const live = roadItemsLive();
  const rows = await tx.unsafe<StoreProductRow[]>(
    `SELECT * FROM store_products
     WHERE type = 'cosmetic' AND metadata->'earn'->>'source' = 'road' AND metadata->'earn'->>'season' = $1
       AND metadata->>'acquire' = 'earn' AND metadata->>'buyVia' IS NULL
     ORDER BY id${options.forShare ? ' FOR SHARE' : ''}`,
    [String(season)]
  );
  return live ? rows : rows.filter((row) => !ROAD_LAUNCH_SLUGS.has(row.slug));
}

/**
 * The Season Pass's quote for this user now: every Season Road item of its season the user doesn't hold yet. One the
 * user already holds (earned by level) is left out, never paid as coins: the pass only fills what is missing.
 */
export async function buildSeasonPassQuoteInTx(tx: TransactionSql, userId: string | null, product: StoreProductRow, payment: PriceTier | { coins: number }): Promise<RealMoneyQuote> {
  const metadata = parseChest(product);
  if (!metadata.pass) throw invalid(product, 'not a season pass');
  const quote: RealMoneyQuote = typeof payment === 'string'
    ? baseQuote(product, 'season_pass', payment, 0)
    : { v: 2, kind: 'season_pass', productSlug: product.slug, productId: product.id, tier: 'standard',
        currency: 'coins', priceCents: payment.coins, coins: 0, choice: null, items: [], converted: [], totalCoins: 0 };
  const rows = await roadProductsInTx(tx, metadata.season, { forShare: true });
  for (const row of rows) {
    if (!parseGameItemMetadata('cosmetic', row.metadata)) throw invalid(product, `road item ${row.slug}`);
  }
  const owned = userId ? await storeRepo.getInventoryQuantitiesInTx(tx, userId, rows.map((row) => row.id)) : new Map<string, number>();
  for (const row of rows) {
    if (owned.has(row.id)) continue;
    quote.items.push({ slug: row.slug, productId: row.id, type: 'cosmetic', quantity: 1, from: 'road', value: 0 });
  }
  return quote;
}

/** The quote gives nothing: a pack whose every item the buyer owns already. */
export const nothingInside = (quote: Pick<RealMoneyQuote, 'kind' | 'items' | 'totalCoins'>): boolean => quote.kind === 'chest' && quote.items.length === 0 && quote.totalCoins === 0;

/**
 * The coin value of a bundle at today's store prices: its coins, its fixed items and the dearest option on offer. One
 * that leaves out what the buyer owns is worth what it still gives (`quote`); null when coins don't buy what it gives.
 */
export async function chestStoreValueInTx(tx: TransactionSql, product: StoreProductRow, available?: string[], quote?: RealMoneyQuote): Promise<number | null> {
  const metadata = parseChest(product);
  if (metadata.skipOwned && quote) {
    const given = await storeRepo.getProductsBySlugsInTx(tx, quote.items.map((item) => item.slug));
    if (given.some((row) => !coinBuyable(itemMetaOf(row.metadata)))) return null;
    return given.reduce((sum, row) => sum + row.price_cents, 0);
  }
  const options = (metadata.choice?.options ?? []).filter((slug) => !available || available.includes(slug));
  const rows = await storeRepo.getProductsBySlugsInTx(tx, [...metadata.contents.map((line) => line.slug), ...options]);
  const price = new Map(rows.map((row) => [row.slug, row.price_cents]));
  const choiceValue = options.length > 0 ? Math.max(...options.map((slug) => price.get(slug) ?? 0)) : 0;
  return metadata.coins + metadata.contents.reduce((sum, line) => sum + (price.get(line.slug) ?? 0), 0) + choiceValue;
}

/** The Stripe line-item description: exactly what the buyer gets (English, like the existing product names). */
export function describeQuote(quote: RealMoneyQuote, names: Map<string, string>): string {
  if (quote.kind === 'freeze_pack') return '3 Streak Freezes for Sky Shot';
  const fmt = (n: number) => n.toLocaleString('en-US');
  const parts: string[] = [];
  if (quote.coins > 0) parts.push(`${fmt(quote.coins)} coins`);
  for (const item of quote.items) parts.push(names.get(item.slug) ?? item.slug);
  for (const entry of quote.converted) parts.push(`${names.get(entry.slug) ?? entry.slug}: already owned, +${fmt(entry.coins)} coins instead`);
  const packs = (quote.packs ?? []).map((slug) => slug.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' '));
  if (packs.length > 0) parts.push(`${packs.length === 1 ? 'Auction pack' : `${packs.length} Auction packs`}: ${packs.join(', ')}`);
  return parts.join(' · ').slice(0, 1000);
}

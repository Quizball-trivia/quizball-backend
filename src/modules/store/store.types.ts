import type { AvatarSlot } from '../users/avatar-customization.js';
import type { Json } from '../../db/types.js';

/** The four types every deployed backend parses strictly. `ticket_pack` stays only for historic rows: never listed or sold. */
export const LEGACY_STORE_PRODUCT_TYPES = [
  'coin_pack',
  'ticket_pack',
  'avatar',
  'chance_card',
] as const;

/** Season 3 game items (Quiz Match). Readers skip them unless SEASON3_ITEMS_ENABLED, and skip any unknown type. */
export const GAME_ITEM_PRODUCT_TYPES = [
  'helpline',
  'helpline_pack',
  'cosmetic',
  'cosmetic_bundle',
] as const;

/**
 * Real-money products (Stripe) with their own fulfilment: Season 3 chests (fixed contents; skipped by readers unless
 * SEASON3_ITEMS_ENABLED) and Auction packs (never listed in the store catalogue; sold from the auction room).
 */
export const REAL_MONEY_PRODUCT_TYPES = ['chest', 'auction_pack'] as const;

export const STORE_PRODUCT_TYPES = [...LEGACY_STORE_PRODUCT_TYPES, ...GAME_ITEM_PRODUCT_TYPES, ...REAL_MONEY_PRODUCT_TYPES] as const;

export type StoreProductType = typeof STORE_PRODUCT_TYPES[number];
export type LegacyStoreProductType = typeof LEGACY_STORE_PRODUCT_TYPES[number];
export type GameItemProductType = typeof GAME_ITEM_PRODUCT_TYPES[number];

export const ZONE_MATCH_GAME = 'zone_match' as const;
export const ZONE_MATCH_HELPLINE_IDS = ['fifty', 'fans', 'freeze', 'second', 'swap', 'noise', 'shuffle', 'fog'] as const;
export type ZoneMatchHelplineId = typeof ZONE_MATCH_HELPLINE_IDS[number];
export const COSMETIC_SLOTS = ['celebration', 'ball', 'tifo'] as const;
export type CosmeticSlot = typeof COSMETIC_SLOTS[number];
/** Starter (600) sits below Common; Iconic is earn-only (never sold, ITEM-RARITY R-1). */
export const COSMETIC_RARITIES = ['starter', 'common', 'rare', 'epic', 'legendary', 'iconic'] as const;
/** Profile-wide cosmetics (no game): sold as cosmetic / cosmetic_bundle rows whose metadata.game is 'profile'. */
export const PROFILE_ITEMS_GAME = 'profile' as const;
/** Card animations, store frames and home stadiums (earned frames are reward-only `avatar` items; titles are earned only, never sold). */
export const PROFILE_COSMETIC_SLOTS = ['card_animation', 'frame', 'stadium'] as const;
export type ProfileCosmeticSlot = typeof PROFILE_COSMETIC_SLOTS[number];

export const STORE_TX_EVENT_TYPES = [
  'checkout_session_created',
  'checkout_session_failed',
  'webhook_received',
  'webhook_signature_invalid',
  'fulfillment_succeeded',
  'fulfillment_failed',
  'manual_adjustment_succeeded',
  'manual_adjustment_failed',
  'objective_reward_succeeded',
  'admin_progression_adjustment',
  'leaderboard_reset',
  /** Historical only: the admin ticket-window reset was removed with tickets. */
  'admin_ticket_window_reset',
  'admin_account_ban',
  'admin_account_unban',
  'free_kicks_stake',
  'free_kicks_payout',
  'road_to_goal_stake',
  'road_to_goal_payout',
  'guess_the_goal_reward',
  'trivia_mines_stake',
  'trivia_mines_payout',
  'trivia_mines_refund',
  'squad_spin_stake',
  'squad_spin_payout',
  'squad_spin_refund',
  'wl_reward',
  'refund_clawback',
] as const;

export type StoreTxEventType = typeof STORE_TX_EVENT_TYPES[number];

export const STORE_TX_OUTCOMES = ['success', 'failure'] as const;
export type StoreTxOutcome = typeof STORE_TX_OUTCOMES[number];

export interface StoreProductRow {
  id: string;
  slug: string;
  type: StoreProductType;
  name: Json;
  description: Json;
  price_cents: number;
  currency: string;
  metadata: Json;
  is_active: boolean;
  sort_order: number;
  created_at: string;
}

export interface StorePurchaseRow {
  id: string;
  user_id: string;
  product_id: string;
  stripe_checkout_id: string | null;
  stripe_payment_intent: string | null;
  status: 'pending' | 'completed' | 'failed' | 'refunded';
  amount_cents: number;
  currency: string;
  fulfilled_at: string | null;
  created_at: string;
  request_id?: string | null;
  request_slug?: string | null;
}

export interface UserInventoryRow {
  id: string;
  user_id: string;
  product_id: string;
  quantity: number;
  acquired_at: string;
}

export interface UserInventoryWithProductRow {
  inventory_id: string;
  user_id: string;
  product_id: string;
  quantity: number;
  acquired_at: string;
  product_slug: string;
  product_type: StoreProductType;
  product_name: Json;
  product_description: Json;
  product_metadata: Json;
}

export interface StoreTransactionLogRow {
  id: string;
  event_type: StoreTxEventType;
  outcome: StoreTxOutcome;
  purchase_id: string | null;
  user_id: string | null;
  actor_user_id: string | null;
  product_id: string | null;
  stripe_checkout_id: string | null;
  stripe_payment_intent: string | null;
  coins_delta: number;
  /** Nullable only for historic rows written before minor-unit support. */
  coins_delta_minor: string | null;
  /** Historical only: tickets were removed; new rows keep the column default 0. */
  tickets_delta: number;
  inventory_delta: Json;
  reason: string | null;
  error_code: string | null;
  error_message: string | null;
  request_id: string | null;
  metadata: Json;
  idempotency_key: string | null;
  created_at: string;
}

export interface WalletRow {
  coins: number;
  /** Present on persisted wallet rows; optional for legacy lightweight wallet DTOs. */
  coin_fraction_minor?: number;
  /** Coins owed from a refund, in minor units (bigint, so a string from postgres.js). */
  coin_debt_minor?: number | string;
}

export interface WalletStateRow extends WalletRow {
  coin_fraction_minor: number;
}

export interface CoinPackMetadata {
  coins: number;
  bonusPercent?: number;
}

export interface AvatarMetadata {
  avatarKey: string;
  avatarPartId?: string;
  slot?: AvatarSlot;
  assetUrl: string;
}

export interface ChanceCardMetadata {
  effect: 'fifty_fifty';
}

export interface HelplineMetadata {
  game: typeof ZONE_MATCH_GAME;
  helplineId: ZoneMatchHelplineId;
}

export interface HelplinePackMetadata {
  game: typeof ZONE_MATCH_GAME;
  packId: string;
  contents: Partial<Record<ZoneMatchHelplineId, number>>;
}

export interface CosmeticMetadata {
  game: typeof ZONE_MATCH_GAME;
  slot: CosmeticSlot;
  itemId: string;
  rarity: typeof COSMETIC_RARITIES[number];
}

export interface CosmeticBundleMetadata {
  game: typeof ZONE_MATCH_GAME;
  bundleId: string;
  slot: CosmeticSlot;
  /** Child cosmetic product slugs. */
  items: string[];
  discountPercent: number;
}

export interface ProfileCosmeticMetadata {
  game: typeof PROFILE_ITEMS_GAME;
  slot: ProfileCosmeticSlot;
  itemId: string;
  rarity: typeof COSMETIC_RARITIES[number];
}

export interface ProfileCosmeticBundleMetadata {
  game: typeof PROFILE_ITEMS_GAME;
  bundleId: string;
  slot: ProfileCosmeticSlot;
  items: string[];
  discountPercent: number;
}

export type GameItemMetadata =
  | HelplineMetadata
  | HelplinePackMetadata
  | CosmeticMetadata
  | CosmeticBundleMetadata
  | ProfileCosmeticMetadata
  | ProfileCosmeticBundleMetadata;

export type ProductMetadata =
  | CoinPackMetadata
  | AvatarMetadata
  | ChanceCardMetadata
  | GameItemMetadata;

export interface StoreProductResponse {
  id: string;
  slug: string;
  type: StoreProductType;
  name: Record<string, string>;
  description: Record<string, string>;
  priceCents: number;
  currency: string;
  metadata: ProductMetadata;
}

/** What a coin purchase did; a replay (same requestId) returns the first purchase's receipt. */
export interface StorePurchaseReceipt {
  purchaseId: string;
  requestId: string;
  productSlug: string;
  productType: StoreProductType;
  coinsSpent: number;
  /** Product slug → units granted. */
  granted: Record<string, number>;
  replayed: boolean;
}

export interface StoreWalletResponse {
  coins: number;
  /** Display coins still owed from a refund; the next coins gained repay it first. Absent on old replayed snapshots. */
  coinDebt?: number;
  /** @deprecated Always 5: only for clients cached before tickets were removed. */
  tickets: number;
  /** @deprecated Never buyable: only for clients cached before tickets were removed. */
  ticketPurchaseCooldown: {
    canBuy: boolean;
    nextAvailableAt: string | null;
    remainingSeconds: number;
    ticketsRemainingInWindow: number;
  };
  /** @deprecated Always false: clients cached before tickets were removed hide every ticket surface on it. */
  ticketsEnabled: false;
}

export interface StoreInventoryItemResponse {
  inventoryId: string;
  productId: string;
  slug: string;
  type: StoreProductType;
  name: Record<string, string>;
  description: Record<string, string>;
  metadata: ProductMetadata;
  quantity: number;
  acquiredAt: string;
}

export interface ManualInventoryGrant {
  productSlug: string;
  quantity: number;
}

export interface ManualAdjustmentInput {
  userId: string;
  coinsDelta?: number;
  inventoryGrants?: ManualInventoryGrant[];
  reason: string;
  idempotencyKey?: string;
  notify?: boolean;
}

export interface ManualAdjustmentResult {
  applied: boolean;
  wallet: StoreWalletResponse;
  inventoryApplied: ManualInventoryGrant[];
}

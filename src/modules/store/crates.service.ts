import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { config } from '../../core/config.js';
import { AppError, ErrorCode, NotFoundError } from '../../core/errors.js';
import { getRequestId } from '../../core/request-context.js';
import { storeRepo } from './store.repo.js';
import { isSeason3ItemsEnabled } from './game-items.js';
import { CRATES, CRATE_BLOCKED_COUNTRIES, CRATE_BY_ID, CRATE_RARITIES, crateAvailable, crateContents, drawPrize, itemChance, loadCrateProducts, toCrateProduct, type CrateDef, type CrateProduct, type CratePool, type CrateRarity } from './crates.js';
import { applyWalletAdjustmentInTx, lockedWalletResponseInTx } from './store.service.js';
import type { StoreWalletResponse } from './store.types.js';

// ---- Store crates (owner 12-04; Season 3 + SEASON3_CRATES_ENABLED) ----

export interface CrateItemView {
  key: string;
  kind: 'item';
  slot: CrateProduct['slot'];
  part: string;
  itemId: string;
  name: Record<string, string>;
  rarity: CrateRarity;
  earnedOnly: false;
  acquire: 'buy';
  owned: boolean;
  /** Percent. */
  chance: number;
}

export interface CrateView {
  id: string;
  version: number;
  name: Record<string, string>;
  price: number;
  odds: Record<CrateRarity, number>;
  duplicateCoins: number;
  /** Every promised rarity has items; otherwise it can't be opened. */
  available: boolean;
  /** Percent chance this member gets something they already own. */
  duplicateChance: number;
  /** The named items (common to epic). */
  items: CrateItemView[];
  /** The legendary tier, kept secret like a CS2 case's rare special item: only its odds and how many there are. */
  special: { chance: number; count: number } | null;
}

export interface CrateOpenReceipt {
  requestId: string;
  crateId: string;
  version: number;
  prize: CrateItemView;
  duplicate: boolean;
  coinsSpent: number;
  coinsBack: number;
  replayed: boolean;
}

const cratesOn = (): boolean => isSeason3ItemsEnabled() && config.SEASON3_CRATES_ENABLED;

function crateItem(p: CrateProduct, owned: boolean, chance: number): CrateItemView {
  return { key: `p:${p.slug}`, kind: 'item', slot: p.slot, part: p.part, itemId: p.itemId, name: p.name ?? {}, rarity: p.rarity, earnedOnly: false, acquire: 'buy', owned, chance };
}

function crateView(crate: CrateDef, contents: CratePool | null, owned: ReadonlySet<string>): CrateView {
  const items: CrateItemView[] = [];
  let duplicateChance = 0;
  const available = crateAvailable(crate, contents);
  const pool: CratePool = contents ?? { common: [], rare: [], epic: [], legendary: [] };
  for (const r of [...CRATE_RARITIES].reverse()) {
    if (crate.odds[r] <= 0) continue;
    const chance = itemChance(crate, pool, r);
    for (const p of pool[r]) {
      const own = owned.has(p.id);
      if (own) duplicateChance += chance;
      if (r !== 'legendary') items.push(crateItem(p, own, chance));
    }
  }
  const special = available && crate.odds.legendary > 0 ? { chance: crate.odds.legendary, count: pool.legendary.length } : null;
  return { id: crate.id, version: crate.version, name: crate.name, price: crate.price, odds: crate.odds, duplicateCoins: crate.duplicateCoins, available, duplicateChance: available ? duplicateChance : 0, items: available ? items : [], special };
}

async function crateBlockedFor(q: typeof sql, userId: string): Promise<boolean> {
  const [row] = await q<Array<{ country: string | null }>>`SELECT country FROM users WHERE id = ${userId}`;
  return !!row?.country && CRATE_BLOCKED_COUNTRIES.has(row.country.toUpperCase());
}
export const cratesService = {
  /** The crates, what each can give and its odds, for this member (owned items marked). */
  async listCrates(userId: string): Promise<{ blocked: boolean; crates: CrateView[] }> {
    if (!cratesOn()) throw new AppError('Crates are off', 404, ErrorCode.FEATURE_DISABLED);
    const [products, ownedRows, blocked] = await Promise.all([
      loadCrateProducts(),
      sql<Array<{ product_id: string }>>`SELECT product_id FROM user_inventory WHERE user_id = ${userId}`,
      crateBlockedFor(sql, userId),
    ]);
    const owned = new Set(ownedRows.map((r) => r.product_id));
    return { blocked, crates: CRATES.map((c) => crateView(c, crateContents(c, products), owned)) };
  },

  /**
   * Open one crate: in one transaction, lock the wallet, replay a known request id, check the version and country,
   * debit, draw (crypto RNG, server side), grant the item or pay duplicate coins back, write the receipt.
   */
  async openCrate(userId: string, crateId: string, input: { requestId: string; version: number }): Promise<{ wallet: StoreWalletResponse; receipt: CrateOpenReceipt }> {
    if (!cratesOn()) throw new AppError('Crates are off', 404, ErrorCode.FEATURE_DISABLED);
    const requestId = input.requestId.toLowerCase();
    return sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      const locked = await storeRepo.getWalletForUpdateInTx(tx, userId);
      if (!locked) throw new NotFoundError('User not found');

      const [prior] = await q<Array<{ crate_id: string; crate_version: number; prize_product_id: string; duplicate: boolean; coins_spent: number; coins_back: number }>>`
        SELECT crate_id, crate_version, prize_product_id, duplicate, coins_spent, coins_back FROM store_crate_opens
        WHERE user_id = ${userId} AND request_id = ${requestId}`;
      if (prior) {
        if (prior.crate_id !== crateId) throw new AppError('This request id was already used for another crate', 409, ErrorCode.REQUEST_ID_REUSED, { requestId });
        const [row] = await q<Array<{ id: string; slug: string; type: string; name: Record<string, string> | null; metadata: Record<string, unknown>; is_active: boolean; price_cents: number }>>`
          SELECT id, slug, type, name, metadata, true AS is_active, price_cents FROM store_products WHERE id = ${prior.prize_product_id}`;
        const prize = row ? toCrateProduct(row) : null;
        if (!prize) throw new AppError('Crate prize is no longer readable', 500, ErrorCode.INTERNAL_ERROR, { requestId });
        return {
          wallet: await lockedWalletResponseInTx(tx, userId, locked),
          receipt: { requestId, crateId, version: prior.crate_version, prize: crateItem(prize, true, 0), duplicate: prior.duplicate, coinsSpent: prior.coins_spent, coinsBack: prior.coins_back, replayed: true },
        };
      }

      const crate = CRATE_BY_ID.get(crateId);
      if (!crate) throw new NotFoundError('Crate not found');
      if (input.version !== crate.version) throw new AppError('This crate changed; check its odds again', 409, ErrorCode.PRICE_CHANGED, { crateId, version: crate.version });
      if (await crateBlockedFor(q, userId)) throw new AppError('Crates are not available in your country', 403, ErrorCode.ITEM_UNAVAILABLE, { crateId });

      const pool = crateContents(crate, await loadCrateProducts(q));
      if (!crateAvailable(crate, pool)) throw new AppError('This crate is not available right now', 409, ErrorCode.ITEM_UNAVAILABLE, { crateId });

      if (locked.coins < crate.price) throw new AppError('Not enough coins for this crate', 400, ErrorCode.NOT_ENOUGH_COINS, { crateId, price: crate.price });
      await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -crate.price, ticketsDelta: 0, insufficientCoinsMessage: 'Not enough coins for this crate' });
      const { prize, roll } = drawPrize(crate, pool);
      const duplicate = (await storeRepo.getInventoryQuantitiesInTx(tx, userId, [prize.id])).has(prize.id);
      let wallet: StoreWalletResponse;
      if (duplicate) {
        wallet = (await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: crate.duplicateCoins, ticketsDelta: 0 })).wallet;
      } else {
        await storeRepo.upsertInventoryInTx(tx, userId, prize.id, 1);
        wallet = await lockedWalletResponseInTx(tx, userId, (await storeRepo.getWalletForUpdateInTx(tx, userId))!);
      }
      const coinsBack = duplicate ? crate.duplicateCoins : 0;
      await q`
        INSERT INTO store_crate_opens (user_id, request_id, crate_id, crate_version, prize_product_id, prize_rarity, roll, duplicate, coins_spent, coins_back)
        VALUES (${userId}, ${requestId}, ${crate.id}, ${crate.version}, ${prize.id}, ${prize.rarity}, ${roll}, ${duplicate}, ${crate.price}, ${coinsBack})`;
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'fulfillment_succeeded',
        outcome: 'success',
        userId,
        productId: prize.id,
        coinsDelta: -crate.price + coinsBack,
        inventoryDelta: duplicate ? {} : { [prize.slug]: 1 },
        reason: 'crate_open',
        requestId: getRequestId(),
        metadata: { crateId: crate.id, crateVersion: crate.version, purchaseRequestId: requestId, rarity: prize.rarity, roll, duplicate, coinsSpent: crate.price, coinsBack } as unknown as Json,
      });
      return { wallet, receipt: { requestId, crateId: crate.id, version: crate.version, prize: crateItem(prize, true, 0), duplicate, coinsSpent: crate.price, coinsBack, replayed: false } };
    });
  },
};

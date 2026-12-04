import type { Request } from 'express';
import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { config } from '../../core/config.js';
import { normalizeCountryCode } from '../../core/country.js';
import { AppError, ErrorCode, NotFoundError, type ErrorCodeType } from '../../core/errors.js';
import { detectCountryFromHeaders } from '../../core/geo.js';
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { resolveTrustedClientIp } from '../../http/client-ip.js';
import { storeRepo } from './store.repo.js';
import { isSeason3ItemsEnabled } from './game-items.js';
import { CRATES, CRATE_BY_ID, CRATE_RARITIES, crateAvailable, crateContents, crateContentsHash, crateCountryCheck, drawPrize, itemChance, loadCrateProducts, toCrateProduct, type CrateCountryCheck, type CrateDef, type CrateProduct, type CratePool, type CrateRarity } from './crates.js';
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
  /** Every listed item is live and in its tier; otherwise it can't be opened. */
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
  /** Duplicate coins that reached the wallet. */
  coinsBack: number;
  /** Duplicate coins that went to repay the member's coin debt instead. */
  coinsToDebt: number;
  replayed: boolean;
}

export interface CrateHistoryEntry {
  requestId: string;
  crateId: string;
  version: number;
  prize: CrateItemView;
  duplicate: boolean;
  coinsSpent: number;
  coinsBack: number;
  coinsToDebt: number;
  openedAt: string;
}

const COIN_MINOR = 100;
/** Both env flags; sync and without a DB read, so the routes check it before sign-in. */
export const cratesOn = (): boolean => isSeason3ItemsEnabled() && config.SEASON3_CRATES_ENABLED;
export const featureOff = () => new AppError('Crates are off', 404, ErrorCode.FEATURE_DISABLED);

// Runtime kill switch (a `runtime_switches` row), so crates can be turned off without a deploy. Fail closed: a missing
// row or a failed read is off. New opens read it fresh; the list may use a successful read up to 30 s old.
const SWITCH_TTL_MS = 30_000;
let crateSwitch: { on: boolean; at: number } | null = null;
export async function cratesSwitchOn(opts: { fresh?: boolean } = {}): Promise<boolean> {
  const now = Date.now();
  if (!opts.fresh && crateSwitch && now - crateSwitch.at < SWITCH_TTL_MS) return crateSwitch.on;
  try {
    const [row] = await sql<Array<{ enabled: boolean }>>`SELECT enabled FROM runtime_switches WHERE key = 'store_crates'`;
    crateSwitch = { on: row?.enabled === true, at: now };
    return crateSwitch.on;
  } catch (err) {
    logger.warn({ err }, 'Crate switch read failed; crates off');
    crateSwitch = null;
    return false;
  }
}
/** @internal test seam */
export function resetCrateSwitchCacheForTests(): void {
  crateSwitch = null;
}

// The request's country from the client address Railway's edge supplies (X-Real-IP; never CF-IPCountry or
// X-Forwarded-For, which a caller can set). Cached per address: the lookup is a third-party call.
const IP_COUNTRY_TTL_MS = 10 * 60_000;
const IP_COUNTRY_MISS_TTL_MS = 60_000;
const IP_COUNTRY_MAX = 5_000;
const ipCountry = new Map<string, { country: string | null; until: number }>();
export async function crateRequestCountry(req: Pick<Request, 'headers' | 'socket'>): Promise<string | null> {
  const ip = resolveTrustedClientIp(req);
  if (!ip) return null;
  const now = Date.now();
  const hit = ipCountry.get(ip);
  if (hit && hit.until > now) return hit.country;
  const country = normalizeCountryCode(await detectCountryFromHeaders({}, ip).catch(() => null));
  if (ipCountry.size >= IP_COUNTRY_MAX) ipCountry.clear();
  ipCountry.set(ip, { country, until: now + (country ? IP_COUNTRY_TTL_MS : IP_COUNTRY_MISS_TTL_MS) });
  return country;
}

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

/** The country verdict; a blocked account country needs no request lookup. */
async function countryVerdict(q: typeof sql, userId: string, requestCountry: RequestCountry): Promise<CrateCountryCheck> {
  const [row] = await q<Array<{ country: string | null }>>`SELECT country FROM users WHERE id = ${userId}`;
  const account = row?.country ?? null;
  if (crateCountryCheck(account, null) === 'blocked') return 'blocked';
  return crateCountryCheck(account, await requestCountry());
}

type ProductRow = { id: string; slug: string; type: string; name: Record<string, string> | null; metadata: Record<string, unknown>; is_active: boolean; price_cents: number };

/** Receipts written before `prize_snapshot` existed are rebuilt from today's catalogue row (still shown if inactive). */
function prizeFromCatalogue(row: ProductRow | null): CrateItemView | null {
  const prize = row ? toCrateProduct({ ...row, is_active: true }) : null;
  return prize ? crateItem(prize, true, 0) : null;
}

const netBack = (coinsBack: number, toDebtMinor: number): number => (coinsBack * COIN_MINOR - toDebtMinor) / COIN_MINOR;

export interface CrateIntentView {
  requestId: string;
  crateId: string;
  version: number;
  /** False when the member's existing pending intent was returned. */
  created: boolean;
}

export interface CratePendingIntent {
  requestId: string;
  crateId: string;
  version: number;
  createdAt: string;
}

/** A refusal as stored on a refused intent and returned to every copy of its request. */
interface Refusal {
  status: number;
  code: ErrorCodeType;
  message: string;
  details: Record<string, unknown>;
}
/** `details.intent: 'refused'` tells the client this request id is settled for good. */
const refusalError = (r: Refusal) => new AppError(r.message, r.status, r.code, { ...r.details, intent: 'refused' });
const staleVersion = (crate: CrateDef): Refusal => ({ status: 409, code: ErrorCode.PRICE_CHANGED, message: 'This crate changed; check its odds again', details: { crateId: crate.id, version: crate.version } });
const unavailable = (crateId: string): Refusal => ({ status: 409, code: ErrorCode.ITEM_UNAVAILABLE, message: 'This crate is not available right now', details: { crateId } });
const switchedOff = (): Refusal => ({ status: 404, code: ErrorCode.FEATURE_DISABLED, message: 'Crates are off', details: {} });
const countryRefusal = (crateId: string, country: CrateCountryCheck): Refusal => ({
  status: 403, code: ErrorCode.ITEM_UNAVAILABLE, message: 'Crates are not available in your country',
  details: { crateId, reason: country === 'blocked' ? 'country_blocked' : 'country_unknown' },
});

/** Resolves the trusted request country only when it is needed (it can be a third-party lookup). */
export type RequestCountry = () => Promise<string | null>;

export const cratesService = {
  /** The crates, what each can give and its odds, for this member (owned items marked); none where they're refused. */
  async listCrates(userId: string, ctx: { requestCountry: RequestCountry }): Promise<{ blocked: boolean; crates: CrateView[] }> {
    if (!cratesOn() || !(await cratesSwitchOn())) throw featureOff();
    if (await countryVerdict(sql, userId, ctx.requestCountry) !== 'ok') return { blocked: true, crates: [] };
    const [products, ownedRows] = await Promise.all([
      loadCrateProducts(),
      sql<Array<{ product_id: string }>>`SELECT product_id FROM user_inventory WHERE user_id = ${userId}`,
    ]);
    const owned = new Set(ownedRows.map((r) => r.product_id));
    return { blocked: false, crates: CRATES.map((crate) => crateView(crate, crateContents(crate, products), owned)) };
  },

  /**
   * The member's pending intent for this crate, created if there is none (one pending intent per member and crate, so
   * every tab and device confirming it gets the same request id). Same checks as an open, except funds; no coins move.
   */
  async createIntent(userId: string, crateId: string, input: { version: number; requestCountry: RequestCountry }): Promise<CrateIntentView> {
    if (!cratesOn() || !(await cratesSwitchOn({ fresh: true }))) throw featureOff();
    const crate = CRATE_BY_ID.get(crateId);
    if (!crate) throw new NotFoundError('Crate not found');
    if (input.version !== crate.version) throw refusalError(staleVersion(crate));
    const country = await countryVerdict(sql, userId, input.requestCountry);
    if (country !== 'ok') throw refusalError(countryRefusal(crateId, country));
    if (!crateAvailable(crate, crateContents(crate, await loadCrateProducts()))) throw refusalError(unavailable(crateId));
    // Under the member's wallet lock (the lock an open takes first): no open settles the pending row between the
    // conflict and the read, and concurrent intent calls are served one by one.
    const made = await sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      if (!(await storeRepo.getWalletForUpdateInTx(tx, userId))) throw new NotFoundError('User not found');
      // As in /open: a call that read "on" and then waited for the wallet writes nothing once the switch is off.
      const [live] = await q<Array<{ enabled: boolean }>>`SELECT enabled FROM runtime_switches WHERE key = 'store_crates' FOR SHARE`;
      if (live?.enabled !== true) throw featureOff();
      for (let attempt = 0; attempt < 3; attempt++) {
        const [inserted] = await q<Array<{ request_id: string; version: number }>>`
          INSERT INTO store_crate_intents (user_id, crate_id, version) VALUES (${userId}, ${crateId}, ${crate.version})
          ON CONFLICT (user_id, crate_id) WHERE status = 'pending' DO NOTHING
          RETURNING request_id, version`;
        if (inserted) return { requestId: inserted.request_id, crateId, version: inserted.version, created: true };
        const [existing] = await q<Array<{ request_id: string; version: number }>>`
          SELECT request_id, version FROM store_crate_intents WHERE user_id = ${userId} AND crate_id = ${crateId} AND status = 'pending'`;
        if (existing) return { requestId: existing.request_id, crateId, version: existing.version, created: false };
      }
      return null;
    });
    if (made) return made;
    throw new AppError('Could not start the crate open; try again', 503, ErrorCode.CONFLICT, { crateId });
  },

  /** The member's pending intents (confirmed opens that have not settled), for recovery after a lost reply. */
  async listPending(userId: string): Promise<{ pending: CratePendingIntent[] }> {
    if (!cratesOn()) throw featureOff();
    const rows = await sql<Array<{ request_id: string; crate_id: string; version: number; created_at: Date }>>`
      SELECT request_id, crate_id, version, created_at FROM store_crate_intents
      WHERE user_id = ${userId} AND status = 'pending' ORDER BY created_at`;
    return { pending: rows.map((r) => ({ requestId: r.request_id, crateId: r.crate_id, version: r.version, createdAt: new Date(r.created_at).toISOString() })) };
  },

  /**
   * Open one crate for a request id from `createIntent`, in one transaction: lock the wallet; a known receipt replays
   * (also receipts made before intents existed); then lock the intent: refused → the same refusal again; pending → the
   * kill switch, country, version, availability and funds. A refusal is written to the intent under the same locks, so
   * every copy of the request gets one outcome and none can charge later. Then debit, draw (crypto RNG, server side),
   * grant the item or pay duplicate coins back, write the receipt with a snapshot of the prize, mark the intent opened.
   * `replayOnly`: never runs a pending intent (409 intent_pending), for recovery where the shelf is off. An intent for a
   * crate that no longer exists is refused (item_unavailable) whatever was asked, so it never stays pending.
   */
  async openCrate(userId: string, crateId: string, input: { requestId: string; version: number; replayOnly?: boolean; requestCountry: RequestCountry }): Promise<{ wallet: StoreWalletResponse; receipt: CrateOpenReceipt }> {
    if (!cratesOn()) throw featureOff();
    const requestId = input.requestId.toLowerCase();
    const switchOn = await cratesSwitchOn({ fresh: true });
    // The country is settled before the wallet lock (the request lookup can be slow), and only for a pending intent that
    // will run: a replay never needs it. The transaction re-reads the intent under its lock.
    let country: CrateCountryCheck = 'unknown';
    if (switchOn && !input.replayOnly) {
      const [pre] = await sql<Array<{ status: string }>>`SELECT status FROM store_crate_intents WHERE request_id = ${requestId} AND user_id = ${userId}`;
      if (pre?.status === 'pending') country = await countryVerdict(sql, userId, input.requestCountry);
    }
    const outcome = await sql.begin(async (tx): Promise<{ opened: { wallet: StoreWalletResponse; receipt: CrateOpenReceipt } } | { refused: Refusal }> => {
      const q = tx as unknown as typeof sql;
      const locked = await storeRepo.getWalletForUpdateInTx(tx, userId);
      if (!locked) throw new NotFoundError('User not found');

      const [prior] = await q<Array<{ crate_id: string; crate_version: number; prize_product_id: string; prize_snapshot: CrateItemView | null; duplicate: boolean; coins_spent: number; coins_back: number; coins_to_debt_minor: string | number }>>`
        SELECT crate_id, crate_version, prize_product_id, prize_snapshot, duplicate, coins_spent, coins_back, coins_to_debt_minor FROM store_crate_opens
        WHERE user_id = ${userId} AND request_id = ${requestId}`;
      if (prior) {
        if (prior.crate_id !== crateId) throw new AppError('This request id was already used for another crate', 409, ErrorCode.REQUEST_ID_REUSED, { requestId });
        let prize = prior.prize_snapshot;
        if (!prize) {
          const [row] = await q<ProductRow[]>`SELECT id, slug, type, name, metadata, is_active, price_cents FROM store_products WHERE id = ${prior.prize_product_id}`;
          prize = prizeFromCatalogue(row ?? null);
        }
        if (!prize) throw new AppError('Crate prize is no longer readable', 500, ErrorCode.INTERNAL_ERROR, { requestId });
        const toDebt = Number(prior.coins_to_debt_minor);
        return {
          opened: {
            wallet: await lockedWalletResponseInTx(tx, userId, locked),
            receipt: { requestId, crateId, version: prior.crate_version, prize, duplicate: prior.duplicate, coinsSpent: prior.coins_spent, coinsBack: netBack(prior.coins_back, toDebt), coinsToDebt: toDebt / COIN_MINOR, replayed: true },
          },
        };
      }

      const [intent] = await q<Array<{ crate_id: string; version: number; status: 'pending' | 'opened' | 'refused'; refusal: Refusal | null }>>`
        SELECT crate_id, version, status, refusal FROM store_crate_intents WHERE request_id = ${requestId} AND user_id = ${userId} FOR UPDATE`;
      if (!intent) throw new AppError('Start this open first (no such crate intent)', 409, ErrorCode.CONFLICT, { reason: 'intent_required', requestId });
      if (intent.crate_id !== crateId) throw new AppError('This request id was already used for another crate', 409, ErrorCode.REQUEST_ID_REUSED, { requestId });
      if (intent.status === 'refused' && intent.refusal) return { refused: intent.refusal };
      if (intent.status !== 'pending') throw new AppError('Crate intent settled without a receipt', 500, ErrorCode.INTERNAL_ERROR, { requestId });
      const refuse = async (refusal: Refusal) => {
        await q`
          UPDATE store_crate_intents SET status = 'refused', refusal_code = ${refusal.code}, refusal = ${q.json(refusal as never)}, settled_at = now()
          WHERE request_id = ${requestId}`;
        return { refused: refusal };
      };
      // A retired crate can never open: settled at once (also for a replay-only ask, or with the switch off), no debit.
      const crate = CRATE_BY_ID.get(crateId);
      if (!crate) return refuse(unavailable(crateId));
      if (input.replayOnly) throw new AppError('This open has not run yet', 409, ErrorCode.CONFLICT, { reason: 'intent_pending', requestId });

      if (!switchOn) return refuse(switchedOff());
      // Re-read under a share lock: a request that read "on" and then waited (country lookup, wallet lock) never charges
      // after the switch went off, and an operator's UPDATE waits for opens already past this point.
      const [live] = await q<Array<{ enabled: boolean }>>`SELECT enabled FROM runtime_switches WHERE key = 'store_crates' FOR SHARE`;
      if (live?.enabled !== true) return refuse(switchedOff());
      if (country !== 'ok') return refuse(countryRefusal(crateId, country));
      if (intent.version !== crate.version) return refuse(staleVersion(crate));

      const pool = crateContents(crate, await loadCrateProducts(q));
      if (!crateAvailable(crate, pool)) return refuse(unavailable(crateId));
      if (locked.coins < crate.price) return refuse({ status: 400, code: ErrorCode.NOT_ENOUGH_COINS, message: 'Not enough coins for this crate', details: { crateId, price: crate.price } });

      await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -crate.price, ticketsDelta: 0, insufficientCoinsMessage: 'Not enough coins for this crate' });
      const { prize, roll } = drawPrize(crate, pool);
      const duplicate = (await storeRepo.getInventoryQuantitiesInTx(tx, userId, [prize.id])).has(prize.id);
      if (duplicate) {
        await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: crate.duplicateCoins, ticketsDelta: 0 });
      } else {
        await storeRepo.upsertInventoryInTx(tx, userId, prize.id, 1);
      }
      const after = (await storeRepo.getWalletForUpdateInTx(tx, userId))!;
      // The debt trigger takes its share of any coins gained, so the duplicate payout may not all reach the wallet.
      const toDebtMinor = duplicate ? Math.max(0, Number(locked.coin_debt_minor ?? 0) - Number(after.coin_debt_minor ?? 0)) : 0;
      const wallet = await lockedWalletResponseInTx(tx, userId, after);
      const coinsBackGross = duplicate ? crate.duplicateCoins : 0;
      const prizeView = crateItem(prize, true, 0);
      const crateHash = crateContentsHash(crate);
      await q`
        INSERT INTO store_crate_opens (user_id, request_id, crate_id, crate_version, crate_hash, prize_product_id, prize_rarity, prize_snapshot, roll, duplicate, coins_spent, coins_back, coins_to_debt_minor)
        VALUES (${userId}, ${requestId}, ${crate.id}, ${crate.version}, ${crateHash}, ${prize.id}, ${prize.rarity}, ${q.json(prizeView as never)}, ${roll}, ${duplicate}, ${crate.price}, ${coinsBackGross}, ${toDebtMinor})`;
      await q`UPDATE store_crate_intents SET status = 'opened', settled_at = now() WHERE request_id = ${requestId}`;
      const coinsBack = netBack(coinsBackGross, toDebtMinor);
      const coinsToDebt = toDebtMinor / COIN_MINOR;
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'fulfillment_succeeded',
        outcome: 'success',
        userId,
        productId: prize.id,
        // The spendable-wallet movement: the debt's share of a duplicate payout never reached it.
        coinsDeltaMinor: (-crate.price + coinsBackGross) * COIN_MINOR - toDebtMinor,
        inventoryDelta: duplicate ? {} : { [prize.slug]: 1 },
        reason: 'crate_open',
        requestId: getRequestId(),
        metadata: { crateId: crate.id, crateVersion: crate.version, crateHash, purchaseRequestId: requestId, rarity: prize.rarity, roll, duplicate, coinsSpent: crate.price, duplicateCoins: coinsBackGross, coinsBack, coinsToDebt } as unknown as Json,
      });
      return { opened: { wallet, receipt: { requestId, crateId: crate.id, version: crate.version, prize: prizeView, duplicate, coinsSpent: crate.price, coinsBack, coinsToDebt, replayed: false } } };
    });
    if ('refused' in outcome) throw refusalError(outcome.refused);
    return outcome.opened;
  },

  /** The member's own opens, newest first. Readable while the kill switch is off or the country is refused. */
  async listHistory(userId: string, limit: number): Promise<{ opens: CrateHistoryEntry[] }> {
    if (!cratesOn()) throw featureOff();
    const rows = await sql<Array<{ request_id: string; crate_id: string; crate_version: number; prize_snapshot: CrateItemView | null; duplicate: boolean; coins_spent: number; coins_back: number; coins_to_debt_minor: string | number; created_at: Date } & { p_id: string | null; p_slug: string; p_type: string; p_name: Record<string, string> | null; p_metadata: Record<string, unknown>; p_price_cents: number }>>`
      SELECT o.request_id, o.crate_id, o.crate_version, o.prize_snapshot, o.duplicate, o.coins_spent, o.coins_back, o.coins_to_debt_minor, o.created_at,
             p.id AS p_id, p.slug AS p_slug, p.type AS p_type, p.name AS p_name, p.metadata AS p_metadata, p.price_cents AS p_price_cents
      FROM store_crate_opens o
      LEFT JOIN store_products p ON o.prize_snapshot IS NULL AND p.id = o.prize_product_id
      WHERE o.user_id = ${userId}
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT ${limit}`;
    const opens: CrateHistoryEntry[] = [];
    for (const r of rows) {
      const prize = r.prize_snapshot ?? prizeFromCatalogue(r.p_id ? { id: r.p_id, slug: r.p_slug, type: r.p_type, name: r.p_name, metadata: r.p_metadata, is_active: true, price_cents: r.p_price_cents } : null);
      if (!prize) continue;
      const toDebt = Number(r.coins_to_debt_minor);
      opens.push({
        requestId: r.request_id, crateId: r.crate_id, version: r.crate_version, prize, duplicate: r.duplicate,
        coinsSpent: r.coins_spent, coinsBack: netBack(r.coins_back, toDebt), coinsToDebt: toDebt / COIN_MINOR, openedAt: new Date(r.created_at).toISOString(),
      });
    }
    return { opens };
  },
};

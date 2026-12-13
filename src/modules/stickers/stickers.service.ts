import { randomInt } from 'node:crypto';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { config } from '../../core/config.js';
import { AppError, ErrorCode, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { TIER_NAMES } from '../rank/rank.formula.js';
import { rankFacts } from '../badges/badges.derived.js';
import { isRewardsEnabled } from '../rewards/rewards.service.js';
import { seasonOf } from '../season-road/season-road.service.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { crateCountryCheck, type CrateCountryCheck } from '../store/crates.js';
import { applyWalletAdjustmentInTx, lockedWalletResponseInTx } from '../store/store.service.js';
import { storeRepo } from '../store/store.repo.js';
import { COIN_MINOR_SCALE } from '../store/coin-amount.js';
import type { StoreWalletResponse } from '../store/store.types.js';
import {
  EXTRA_ONE_IN, FIRST_WIN_REF, PACK_OFFERS, PACK_SIZE, SHINY_WEIGHT, SWAP_COST, TIER_PACKS_PER_SEASON, drawPack, drawSingle, roadPackLevels, rollDrop, sparesOf, spendSpares, tierPackTiers,
  type DropState, type GrantSource, type PackOfferId, type StickerDef, type StickerFinish,
} from './stickers.rules.js';

type Q = TransactionSql | typeof sql;
const db = (q?: Q) => (q ?? sql) as typeof sql;

/** The album being collected (the catalogue's season, as the Road's). */
export const STICKER_ALBUM = 3;

let enabledOverride: boolean | null = null;
export const setStickersEnabledForTests = (value: boolean | null): void => {
  enabledOverride = value;
};
export const stickersOn = (): boolean => enabledOverride ?? (config.SEASON3_STICKERS_ENABLED && isSeason3ItemsEnabled() && isRewardsEnabled());
const featureOff = () => new AppError('Stickers are off', 404, ErrorCode.FEATURE_DISABLED);

const cryptoRand = () => randomInt(2 ** 47) / 2 ** 47;

/**
 * The member's account row as the one mutex for every sticker write (the wallet's own row lock, so a finish that
 * already holds the wallet passes straight through). Taken before holdings are read: opens, swaps, syncs and drops
 * never interleave, and the lock order is always account first, sticker rows after.
 */
async function lockMember(q: Q, userId: string): Promise<boolean> {
  const [row] = await db(q)<Array<{ id: string }>>`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  return Boolean(row);
}

export interface StickerView {
  id: string;
  code: string;
  page: string;
  pageName: Record<string, string>;
  slot: number;
  finish: StickerFinish;
  name: Record<string, string>;
  art: string | null;
  accent: string | null;
}
export interface OpenedSticker { id: string; isNew: boolean }
export interface GrantView {
  id: string;
  kind: 'pack' | 'single' | 'swap';
  source: GrantSource;
  /** Where it came from, for the opening's words ("Captain reached in Tenable", "Road level 8"). */
  detail: Record<string, string | number>;
  createdAt: string;
  opened: boolean;
  contents: OpenedSticker[] | null;
}

type DefRow = { id: string; code: string; page_key: string; page_order: number; slot: number; finish: StickerFinish; page_name: Record<string, string>; name: Record<string, string>; art: string | null; accent: string | null };
type GrantRow = { id: string; kind: GrantView['kind']; source: GrantSource; source_ref: string; contents: OpenedSticker[] | null; created_at: Date; opened_at: Date | null };

async function loadDefs(q: Q): Promise<DefRow[]> {
  return db(q)<DefRow[]>`
    SELECT id, code, page_key, page_order, slot, finish, page_name, name, art, accent FROM sticker_defs
    WHERE album = ${STICKER_ALBUM} AND is_active ORDER BY page_order, finish = 'shiny', slot`;
}
const splitDefs = (defs: DefRow[]): { album: StickerDef[]; extras: StickerDef[] } => ({
  album: defs.filter((d) => d.finish !== 'extra').map((d) => ({ id: d.id, finish: d.finish })),
  extras: defs.filter((d) => d.finish === 'extra').map((d) => ({ id: d.id, finish: d.finish })),
});
const toView = (d: DefRow): StickerView => ({ id: d.id, code: d.code, page: d.page_key, pageName: d.page_name, slot: d.slot, finish: d.finish, name: d.name, art: d.art, accent: d.accent });

async function ownedMap(q: Q, userId: string, lock = false): Promise<Map<string, number>> {
  const rows = lock
    ? await db(q)<Array<{ sticker_id: string; copies: number }>>`SELECT sticker_id, copies FROM user_stickers WHERE user_id = ${userId} FOR UPDATE`
    : await db(q)<Array<{ sticker_id: string; copies: number }>>`SELECT sticker_id, copies FROM user_stickers WHERE user_id = ${userId}`;
  return new Map(rows.map((r) => [r.sticker_id, r.copies]));
}

async function addCopies(q: Q, userId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db(q)`
    INSERT INTO user_stickers (user_id, sticker_id, copies)
    SELECT ${userId}, id, count(*)::int FROM unnest(${ids as string[]}::text[]) AS t(id) GROUP BY id
    ON CONFLICT (user_id, sticker_id) DO UPDATE SET copies = user_stickers.copies + EXCLUDED.copies, updated_at = now()`;
}

/** Marks which stickers were new, in order (a pack never repeats a sticker; a loose one is one sticker). */
function markNew(ids: readonly string[], owned: ReadonlyMap<string, number>): OpenedSticker[] {
  const seen = new Set<string>();
  return ids.map((id) => {
    const isNew = !owned.get(id) && !seen.has(id);
    seen.add(id);
    return { id, isNew };
  });
}

/** One grant, once per (source, ref). True when it was new. */
async function grant(q: Q, userId: string, kind: GrantView['kind'], source: GrantSource, ref: string, opened?: { contents: OpenedSticker[]; coins?: number }): Promise<string | null> {
  const [row] = await db(q)<Array<{ id: string }>>`
    INSERT INTO sticker_grants (user_id, album, kind, source, source_ref, contents, opened_at, coins_spent, created_at)
    VALUES (${userId}, ${STICKER_ALBUM}, ${kind}, ${source}, ${ref}, ${opened ? db(q).json(opened.contents as never) : null}, ${opened ? new Date() : null}, ${opened?.coins ?? 0},
            clock_timestamp())
    ON CONFLICT (user_id, source, source_ref) DO NOTHING RETURNING id`;
  return row?.id ?? null;
}

/**
 * Packs earned from progress, worked out from where the member stands (so a missed hook is caught up and nothing is
 * granted twice): a pack every ROAD_PACK_EVERY Road levels this season, and one per rank tier climbed above placement
 * in each game this season, at most TIER_PACKS_PER_SEASON a season.
 */
export async function syncEarnedInTx(q: Q, userId: string): Promise<number> {
  let made = 0;
  // One sync per member at a time (two at once could both see room under the tier cap); the season is read after the
  // lock, so a sync that waited across the season's close doesn't grant into the closed album.
  if (!(await lockMember(q, userId))) return made;
  const season = await seasonOf(q, new Date());
  if (!season || season.number !== STICKER_ALBUM) return made;
  const [road] = await db(q)<Array<{ level: number }>>`SELECT level FROM season_road_progress WHERE user_id = ${userId} AND season_id = ${season.id}`;
  for (const level of roadPackLevels(road?.level ?? 1)) if (await grant(q, userId, 'pack', 'road', `S${season.id}:L${level}`)) made++;
  const [{ n: tierPacks }] = await db(q)<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM sticker_grants WHERE user_id = ${userId} AND source = 'tier' AND source_ref LIKE ${`S${season.number}:%`}`;
  let room = TIER_PACKS_PER_SEASON - tierPacks;
  for (const fact of await rankFacts(q, userId)) {
    if (fact.season !== season.number) continue;
    for (const tier of tierPackTiers(fact.placed, fact.peak)) {
      if (room <= 0) break;
      if (await grant(q, userId, 'pack', 'tier', `S${fact.season}:${fact.game}:${tier}`)) { made++; room--; }
    }
  }
  return made;
}

/** What a grant's reference says, for the opening's words. */
function detailOf(source: GrantSource, ref: string): Record<string, string | number> {
  if (source === 'road') return { level: Number(/:L(\d+)$/.exec(ref)?.[1] ?? 0) };
  if (source === 'drop' && ref === FIRST_WIN_REF) return { firstWin: 1 };
  if (source === 'tier') {
    const [, game, tier] = /^S\d+:(.+):(\d+)$/.exec(ref) ?? [];
    return { game: game ?? '', tier: TIER_NAMES[Number(tier)] ?? '' };
  }
  return {};
}
const grantView = (r: GrantRow): GrantView => ({
  id: r.id, kind: r.kind, source: r.source, detail: detailOf(r.source, r.source_ref), createdAt: r.created_at.toISOString(), opened: r.opened_at !== null, contents: r.contents,
});

/**
 * After a recorded finish (its own transaction): catch up earned packs (the Road level may have just moved), then the
 * loose-sticker roll for a good result. Never fails the finish.
 */
export async function stickersAfterFinishInTx(tx: TransactionSql, userId: string, finish: { source: string; ref: string; good: boolean; localDay: string | null }): Promise<void> {
  const day = finish.localDay;
  if (!stickersOn() || !day) return;
  try {
    await (tx as unknown as { savepoint<T>(fn: (sp: TransactionSql) => Promise<T>): Promise<T> }).savepoint(async (sp) => {
      if (!(await lockMember(sp, userId))) return;
      await syncEarnedInTx(sp, userId);
      await db(sp)`INSERT INTO sticker_drop_state (user_id) VALUES (${userId}) ON CONFLICT (user_id) DO NOTHING`;
      const [row] = await db(sp)<Array<{ dry: number; run: number; local_day: string | null; drops_today: number }>>`
        SELECT dry, run, to_char(local_day, 'YYYY-MM-DD') AS local_day, drops_today FROM sticker_drop_state WHERE user_id = ${userId} FOR UPDATE`;
      // A finish settled late for an earlier day neither drops nor rewinds the day (it would reopen today's quota).
      if (row!.local_day && day < row!.local_day) return;
      const sameDay = row!.local_day === day;
      const state: DropState = { dry: row!.dry, run: sameDay ? row!.run : 0, dropsToday: sameDay ? row!.drops_today : 0 };
      const rand = cryptoRand;
      // The first win brings one free sticker (once per member); that finish rolls no other drop.
      const firstWin = finish.good && (await giveFirstWinInTx(sp, userId, rand));
      const roll = firstWin ? { dropped: false, next: { ...state, run: state.run + 1 } } : rollDrop(state, finish.good, rand());
      let next = roll.next;
      if (roll.dropped) {
        const { album } = splitDefs(await loadDefs(sp));
        const owned = album.length > 0 ? await ownedMap(sp, userId, true) : null;
        const id = owned ? drawSingle(album, owned, rand) : null;
        const made = id && owned ? await grant(sp, userId, 'single', 'drop', `${finish.source}:${finish.ref}`, { contents: markNew([id], owned) }) : null;
        if (made) await addCopies(sp, userId, [id!]);
        // Nothing granted (no album yet): the dry run and the day's quota stay as if it hadn't dropped.
        else next = { dry: state.dry + 1, run: next.run, dropsToday: state.dropsToday };
      }
      await db(sp)`
        UPDATE sticker_drop_state SET dry = ${next.dry}, run = ${next.run}, drops_today = ${next.dropsToday}, local_day = ${day}, updated_at = now()
        WHERE user_id = ${userId}`;
    });
  } catch (error) {
    logger.warn({ err: error, userId, ref: `${finish.source}:${finish.ref}` }, 'Stickers not updated after a finish');
  }
}

async function giveFirstWinInTx(q: Q, userId: string, rand: () => number): Promise<boolean> {
  const [had] = await db(q)<Array<{ id: string }>>`SELECT id FROM sticker_grants WHERE user_id = ${userId} AND source = 'drop' AND source_ref = ${FIRST_WIN_REF}`;
  if (had) return false;
  const { album } = splitDefs(await loadDefs(q));
  if (album.length === 0) return false;
  const owned = await ownedMap(q, userId, true);
  const id = drawSingle(album, owned, rand);
  const made = await grant(q, userId, 'single', 'drop', FIRST_WIN_REF, { contents: markNew([id], owned) });
  if (made) await addCopies(q, userId, [id]);
  return Boolean(made);
}

export interface AlbumView {
  album: number;
  stickers: StickerView[];
  owned: Record<string, number>;
  total: number;
  have: number;
  spares: number;
  unopened: GrantView[];
  offers: Array<{ id: PackOfferId; packs: number; coins: number }>;
  swapCost: typeof SWAP_COST;
  odds: { packSize: number; shinyWeight: number; extraOneIn: number };
}

const OFFERS = (Object.keys(PACK_OFFERS) as PackOfferId[]).map((id) => ({ id, ...PACK_OFFERS[id] }));

export const stickersService = {
  async album(userId: string): Promise<AlbumView> {
    if (!stickersOn()) throw featureOff();
    await sql.begin((tx) => syncEarnedInTx(tx, userId));
    // Holdings and unopened packs from one snapshot (an open in between can't show neither the pack nor its cards).
    const { defs, owned, unopened } = await sql.begin('isolation level repeatable read read only', async (tx) => ({
      defs: await loadDefs(tx),
      owned: await ownedMap(tx, userId),
      unopened: await db(tx)<GrantRow[]>`
        SELECT id, kind, source, source_ref, contents, created_at, opened_at FROM sticker_grants
        WHERE user_id = ${userId} AND album = ${STICKER_ALBUM} AND opened_at IS NULL ORDER BY created_at, id`,
    }));
    const { album } = splitDefs(defs);
    return {
      album: STICKER_ALBUM,
      stickers: defs.map(toView),
      owned: Object.fromEntries([...owned].filter(([, n]) => n > 0)),
      total: album.length,
      have: album.filter((d) => owned.get(d.id)).length,
      spares: sparesOf(album, owned),
      unopened: unopened.map(grantView),
      offers: OFFERS,
      swapCost: SWAP_COST,
      odds: { packSize: PACK_SIZE, shinyWeight: SHINY_WEIGHT, extraOneIn: EXTRA_ONE_IN },
    };
  },

  /** Opens one of the member's packs (a second call answers with the same stickers). */
  async openPack(userId: string, grantId: string): Promise<{ grant: GrantView; stickers: StickerView[] }> {
    if (!stickersOn()) throw featureOff();
    return sql.begin(async (tx) => {
      await lockMember(tx, userId);
      const [row] = await db(tx)<GrantRow[]>`
        SELECT id, kind, source, source_ref, contents, created_at, opened_at FROM sticker_grants
        WHERE id = ${grantId} AND user_id = ${userId} AND album = ${STICKER_ALBUM} AND kind = 'pack' FOR UPDATE`;
      if (!row) throw new NotFoundError('No such pack');
      const defs = await loadDefs(tx);
      const byId = new Map(defs.map((d) => [d.id, d]));
      if (row.opened_at) return { grant: grantView(row), stickers: (row.contents ?? []).map((c) => byId.get(c.id)).filter((d): d is DefRow => Boolean(d)).map(toView) };
      const { album, extras } = splitDefs(defs);
      // A pack always holds its 5 different cards: with fewer active, it stays unopened until the album is back.
      if (album.length < PACK_SIZE) throw new AppError('The album is not ready yet', 409, ErrorCode.ITEM_UNAVAILABLE);
      const owned = await ownedMap(tx, userId, true);
      const ids = drawPack(album, extras, owned, cryptoRand);
      const contents = markNew(ids, owned);
      await addCopies(tx, userId, ids);
      await db(tx)`UPDATE sticker_grants SET contents = ${db(tx).json(contents as never)}, opened_at = now() WHERE id = ${grantId}`;
      return { grant: grantView({ ...row, contents, opened_at: new Date() }), stickers: ids.map((id) => toView(byId.get(id)!)) };
    });
  },

  /** Buys packs with coins (a paid random item: Cup Draw's country rule). Same requestId = the same purchase. */
  async buy(userId: string, offerId: PackOfferId, input: { requestId: string; requestCountry: () => Promise<string | null> }): Promise<{ wallet: StoreWalletResponse; packs: GrantView[]; replayed: boolean }> {
    if (!stickersOn()) throw featureOff();
    const offer = PACK_OFFERS[offerId];
    const requestId = input.requestId.toLowerCase();
    const requestCountry = await input.requestCountry();
    return sql.begin(async (tx) => {
      const locked = await storeRepo.getWalletForUpdateInTx(tx, userId);
      if (!locked) throw new NotFoundError('User not found');
      const prior = await db(tx)<GrantRow[]>`
        SELECT id, kind, source, source_ref, contents, created_at, opened_at FROM sticker_grants
        WHERE user_id = ${userId} AND source = 'buy' AND source_ref LIKE ${`${requestId}:%`} ORDER BY source_ref`;
      if (prior.length > 0) {
        if (prior.length !== offer.packs) throw new AppError('This requestId was used for another offer', 409, ErrorCode.REQUEST_ID_REUSED, { offer: offerId });
        return { wallet: await lockedWalletResponseInTx(tx, userId, locked), packs: prior.map(grantView), replayed: true };
      }
      // Read under the wallet lock, so a profile change can't race the verdict.
      const [account] = await db(tx)<Array<{ country: string | null }>>`SELECT country FROM users WHERE id = ${userId}`;
      const country: CrateCountryCheck = crateCountryCheck(account?.country ?? null, requestCountry);
      if (country !== 'ok') {
        throw new AppError('Sticker packs are not available in your country', 403, ErrorCode.ITEM_UNAVAILABLE, { reason: country === 'blocked' ? 'country_blocked' : 'country_unknown' });
      }
      // Never take coins for a pack that can't hold its 5 cards.
      if (splitDefs(await loadDefs(tx)).album.length < PACK_SIZE) throw new AppError('The album is not ready yet', 409, ErrorCode.ITEM_UNAVAILABLE);
      if (locked.coins < offer.coins) throw new AppError('Not enough coins for these packs', 400, ErrorCode.NOT_ENOUGH_COINS, { offer: offerId, price: offer.coins });
      await applyWalletAdjustmentInTx(tx, userId, { coinsDelta: -offer.coins, ticketsDelta: 0, insufficientCoinsMessage: 'Not enough coins for these packs' });
      const ids: string[] = [];
      for (let i = 1; i <= offer.packs; i++) {
        const id = await grant(tx, userId, 'pack', 'buy', `${requestId}:${i}`);
        if (id) ids.push(id);
      }
      await db(tx)`UPDATE sticker_grants SET coins_spent = ${offer.coins} WHERE id = ${ids[0]!}`;
      await storeRepo.insertTransactionLogInTx(tx, {
        eventType: 'fulfillment_succeeded',
        outcome: 'success',
        userId,
        coinsDeltaMinor: -offer.coins * COIN_MINOR_SCALE,
        inventoryDelta: {},
        reason: 'sticker_packs',
        requestId: getRequestId(),
        metadata: { offer: offerId, packs: offer.packs, coins: offer.coins, purchaseRequestId: requestId, grantIds: ids } as unknown as Json,
      });
      const after = (await storeRepo.getWalletForUpdateInTx(tx, userId))!;
      const packs = await db(tx)<GrantRow[]>`
        SELECT id, kind, source, source_ref, contents, created_at, opened_at FROM sticker_grants WHERE id = ANY(${ids}::uuid[]) ORDER BY source_ref`;
      return { wallet: await lockedWalletResponseInTx(tx, userId, after), packs: packs.map(grantView), replayed: false };
    });
  },

  /** Swap Desk: hands in spares (most-copied first) for one missing album sticker. Same requestId = the same swap. */
  async swap(userId: string, stickerId: string, requestId: string): Promise<{ sticker: StickerView; spent: Record<string, number> }> {
    if (!stickersOn()) throw featureOff();
    const ref = requestId.toLowerCase();
    return sql.begin(async (tx) => {
      await lockMember(tx, userId);
      const defs = await loadDefs(tx);
      const target = defs.find((d) => d.id === stickerId);
      const [prior] = await db(tx)<Array<{ contents: OpenedSticker[]; receipt: { spent?: Record<string, number> } | null }>>`
        SELECT contents, receipt FROM sticker_grants WHERE user_id = ${userId} AND source = 'swap' AND source_ref = ${ref}`;
      if (prior) {
        if (prior.contents[0]?.id !== stickerId) throw new AppError('This requestId was used for another swap', 409, ErrorCode.REQUEST_ID_REUSED, { stickerId });
        const [held] = await db(tx)<DefRow[]>`
          SELECT id, code, page_key, page_order, slot, finish, page_name, name, art, accent FROM sticker_defs WHERE id = ${stickerId}`;
        return { sticker: toView(held!), spent: prior.receipt?.spent ?? {} };
      }
      if (!target || target.finish === 'extra') throw new AppError('This sticker cannot be swapped for', 400, ErrorCode.VALIDATION_ERROR, { stickerId });
      const owned = await ownedMap(tx, userId, true);
      if (owned.get(stickerId)) throw new AppError('You already have this sticker', 409, ErrorCode.CONFLICT, { stickerId });
      const { album } = splitDefs(defs);
      const taken = spendSpares(album, owned, SWAP_COST[target.finish === 'shiny' ? 'shiny' : 'base']);
      if (!taken) throw new AppError('Not enough spares for this swap', 400, ErrorCode.VALIDATION_ERROR, { stickerId });
      for (const [id, n] of taken) await db(tx)`UPDATE user_stickers SET copies = copies - ${n}, updated_at = now() WHERE user_id = ${userId} AND sticker_id = ${id}`;
      await addCopies(tx, userId, [stickerId]);
      const spent = Object.fromEntries(taken);
      const made = await grant(tx, userId, 'swap', 'swap', ref, { contents: [{ id: stickerId, isNew: true }] });
      await db(tx)`UPDATE sticker_grants SET receipt = ${db(tx).json({ spent })} WHERE id = ${made!}`;
      return { sticker: toView(target), spent };
    });
  },

  /** Packs and loose stickers from the last 10 minutes not shown yet (the result screen's strip). */
  async recentUnseen(userId: string): Promise<{ grants: GrantView[]; stickers: StickerView[] }> {
    if (!stickersOn()) return { grants: [], stickers: [] };
    await sql.begin((tx) => syncEarnedInTx(tx, userId));
    const rows = await sql<GrantRow[]>`
      SELECT id, kind, source, source_ref, contents, created_at, opened_at FROM sticker_grants
      WHERE user_id = ${userId} AND seen_at IS NULL AND source IN ('drop', 'tier', 'road') AND created_at > now() - interval '10 minutes'
      ORDER BY created_at, id LIMIT 10`;
    const ids = new Set(rows.flatMap((r) => (r.contents ?? []).map((c) => c.id)));
    const stickers = ids.size ? (await loadDefs(sql)).filter((d) => ids.has(d.id)).map(toView) : [];
    return { grants: rows.map(grantView), stickers };
  },

  async markSeen(userId: string, grantIds: readonly string[]): Promise<void> {
    if (!stickersOn() || grantIds.length === 0) return;
    await sql.begin(async (tx) => {
      await lockMember(tx, userId);
      await db(tx)`UPDATE sticker_grants SET seen_at = now() WHERE user_id = ${userId} AND id = ANY(${grantIds as string[]}::uuid[]) AND seen_at IS NULL`;
    });
  },
};

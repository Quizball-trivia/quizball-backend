import { randomInt } from 'node:crypto';
import { logger } from '../../../../core/logger.js';
import { canonicalHelplineId, isSeason3ItemsEnabled, parseGameItemMetadata } from '../../../store/game-items.js';
import { ZONE_MATCH_GAME, ZONE_MATCH_HELPLINE_IDS, type CosmeticMetadata, type ZoneMatchHelplineId } from '../../../store/store.types.js';
import { zoneItemsRepo } from '../../../zone-items/zone-items.repo.js';
import { ZONE_MATCH_FREE_DEFAULTS } from '../../../zone-items/zone-items.service.js';
import type { RoomDealContext } from '../../room.engine.js';
import type { ZoneSeatLoadout } from './zone-match.engine.js';

/**
 * Season 3 (engine v5): what each seat brings into a match, read when it is dealt. A signed-in player's picks are kept
 * only while they still own at least one of each (a pick used up or refunded elsewhere since the search is dropped — it
 * never fails the match), with the celebration and tifo they equipped in the avatar editor (owner 12-16: one pick,
 * no shuffle; the free defaults when none is equipped or it is no longer owned). Guests bring no helplines; a bot a
 * believable random set.
 */

export const ZONE_PICKS_MAX = 3;

/** Distinct known helpline ids, at most ZONE_PICKS_MAX (anything else dropped, order kept). */
export function cleanPicks(raw: readonly unknown[] | null | undefined): ZoneMatchHelplineId[] {
  const out: ZoneMatchHelplineId[] = [];
  for (const id of raw ?? []) {
    if (typeof id !== 'string' || !(ZONE_MATCH_HELPLINE_IDS as readonly string[]).includes(id)) continue;
    if (out.includes(id as ZoneMatchHelplineId)) continue;
    out.push(id as ZoneMatchHelplineId);
    if (out.length === ZONE_PICKS_MAX) break;
  }
  return out;
}

const defaults = (): ZoneSeatLoadout => ({ helplines: [], celebration: ZONE_MATCH_FREE_DEFAULTS.celebration, tifo: ZONE_MATCH_FREE_DEFAULTS.tifo });

interface Owned {
  helplines: Record<string, number>;
  celebrations: Set<string>;
  tifos: Set<string>;
}

async function readOwned(userId: string): Promise<Owned> {
  const owned: Owned = { helplines: {}, celebrations: new Set(), tifos: new Set() };
  for (const row of await zoneItemsRepo.listGameItemInventory(userId, ZONE_MATCH_GAME)) {
    if (row.type === 'helpline') {
      const id = canonicalHelplineId(row);
      if (id) owned.helplines[id] = (owned.helplines[id] ?? 0) + row.quantity;
      continue;
    }
    const metadata = parseGameItemMetadata('cosmetic', row.metadata) as CosmeticMetadata | null;
    if (metadata?.slot === 'celebration') owned.celebrations.add(metadata.itemId);
    if (metadata?.slot === 'tifo') owned.tifos.add(metadata.itemId);
  }
  return owned;
}

/** The helplines among `picks` the user owns at least one of right now (signed-in players; [] when none or unreadable). */
export async function ownedPicks(userId: string, picks: readonly ZoneMatchHelplineId[]): Promise<ZoneMatchHelplineId[]> {
  if (picks.length === 0) return [];
  const owned = await readOwned(userId);
  return picks.filter((id) => (owned.helplines[id] ?? 0) > 0);
}

/** The equipped item while it is still owned, else the free default. */
export function equippedOrFree(stored: string | null | undefined, owned: ReadonlySet<string>, free: string): string {
  return stored && owned.has(stored) ? stored : free;
}

/** A signed-in player's loadout: owned picks only, and the celebration and tifo they equipped. */
export async function memberLoadout(userId: string, picks: readonly ZoneMatchHelplineId[]): Promise<ZoneSeatLoadout> {
  // The equipped items are cosmetic: a failed read plays the free defaults but keeps the seat's helplines.
  const equippedRead = zoneItemsRepo.getLoadout(userId, ZONE_MATCH_GAME).catch((error: unknown) => {
    logger.warn({ err: error, userId }, 'Zone match equipped cosmetics unavailable: playing the free defaults');
    return null;
  });
  const [owned, equipped] = await Promise.all([readOwned(userId), equippedRead]);
  return {
    helplines: picks.filter((id) => (owned.helplines[id] ?? 0) > 0),
    celebration: equippedOrFree(equipped?.celebration, owned.celebrations, ZONE_MATCH_FREE_DEFAULTS.celebration),
    tifo: equippedOrFree(equipped?.tifo, owned.tifos, ZONE_MATCH_FREE_DEFAULTS.tifo),
  };
}

/** Celebrations and tifos a player can own (web catalogues: locker.ts, zoneMatch.tifos.ts), cheapest first. */
// Corner Flag (Legendary) is left out: it is the owner's earn-only candidate, and bots never wear earned items (R-6).
export const BOT_CELEBRATIONS = ['heart', 'aeroplane', 'shaka', 'phone', 'robot', 'samba', 'dab', 'zen', 'cradle', 'ear', 'sky', 'archer', 'siu'];
export const BOT_TIFOS = ['hoops', 'scarf-wall', 'torch-wave', 'twelfth-man', 'sinister-eyes', 'inferno', 'lookout', 'devil-reveal', 'roaring-lion', 'boxer-victory', 'cannon-goal', 'giant-scarf', 'matrix-save', 'power-hero', 'lions-cup'];

/** Mostly the cheaper ones, now and then a rare one: what an ordinary player's locker looks like. */
const cheapish = (ids: readonly string[]): string => ids[Math.min(ids.length - 1, Math.floor(ids.length * Math.random() ** 2))];

/**
 * A bot's loadout: it must read like a player's — 0 to 3 helplines (most bring two or three), the free celebration and
 * tifo about half the time, otherwise one an ordinary player would own.
 */
export function botLoadout(random: () => number = Math.random): ZoneSeatLoadout {
  const r = random();
  const count = r < 0.1 ? 0 : r < 0.25 ? 1 : r < 0.55 ? 2 : 3;
  const pool = [...ZONE_MATCH_HELPLINE_IDS];
  const helplines: ZoneMatchHelplineId[] = [];
  while (helplines.length < count) helplines.push(pool.splice(randomInt(0, pool.length), 1)[0]);
  return {
    helplines,
    celebration: random() < 0.5 ? ZONE_MATCH_FREE_DEFAULTS.celebration : cheapish(BOT_CELEBRATIONS),
    tifo: random() < 0.5 ? ZONE_MATCH_FREE_DEFAULTS.tifo : cheapish(BOT_TIFOS),
  };
}

/**
 * Both seats' loadouts for a v5 deal (seat order = ctx.players), or null when the match deals without items (the
 * switch is off, or a seat's screen can't draw them). A seat whose items can't be read plays with none and the free
 * defaults: a read failure never fails the match.
 */
export async function dealLoadouts(ctx: RoomDealContext | undefined, itemsVersion: number): Promise<[ZoneSeatLoadout, ZoneSeatLoadout] | null> {
  if (!isSeason3ItemsEnabled() || (ctx?.maxVersion ?? 0) < itemsVersion || !ctx?.players || ctx.players.length !== 2) return null;
  // A friends room (no pick step) deals no helplines to anyone, the practice bot included; cosmetics still show.
  const queued = ctx.origin === 'queue';
  const seat = async (p: NonNullable<RoomDealContext['players']>[number]): Promise<ZoneSeatLoadout> => {
    if (p.isBot) {
      const made = botLoadout();
      // A roster player wears what it owns and equipped, like anyone; its helplines are the match's.
      // (Its items unreadable: the free defaults, never something it doesn't own.)
      const worn = p.skill === undefined ? made : await memberLoadout(p.userId, []).catch(() => defaults());
      return { ...worn, helplines: queued ? made.helplines : [] };
    }
    if (p.isGuest) return defaults();
    try {
      return await memberLoadout(p.userId, cleanPicks(ctx.helplines?.[p.userId]));
    } catch (error) {
      logger.warn({ err: error, userId: p.userId }, 'Zone match loadout unavailable: playing without items');
      return defaults();
    }
  };
  return [await seat(ctx.players[0]), await seat(ctx.players[1])];
}

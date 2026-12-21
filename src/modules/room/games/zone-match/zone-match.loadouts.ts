import { logger } from '../../../../core/logger.js';
import { isSeason3ItemsEnabled, parseGameItemMetadata } from '../../../store/game-items.js';
import { ZONE_MATCH_GAME, type CosmeticMetadata } from '../../../store/store.types.js';
import { zoneItemsRepo } from '../../../zone-items/zone-items.repo.js';
import { ZONE_MATCH_FREE_DEFAULTS } from '../../../zone-items/zone-items.service.js';
import type { RoomDealContext } from '../../room.engine.js';
import type { ZoneSeatLoadout } from './zone-match.engine.js';

/**
 * Season 3: what each seat shows in a match, read when it is dealt — the celebration and tifo a signed-in player
 * equipped in the avatar editor (owner 12-16: one pick, no shuffle; the free defaults when none is equipped or it is no
 * longer owned). Guests show the free defaults; a bot a believable random pair.
 */

const defaults = (): ZoneSeatLoadout => ({ celebration: ZONE_MATCH_FREE_DEFAULTS.celebration, tifo: ZONE_MATCH_FREE_DEFAULTS.tifo });

async function readOwned(userId: string): Promise<{ celebrations: Set<string>; tifos: Set<string> }> {
  const owned = { celebrations: new Set<string>(), tifos: new Set<string>() };
  for (const row of await zoneItemsRepo.listGameItemInventory(userId, ZONE_MATCH_GAME)) {
    if (row.type !== 'cosmetic') continue;
    const metadata = parseGameItemMetadata('cosmetic', row.metadata) as CosmeticMetadata | null;
    if (metadata?.slot === 'celebration') owned.celebrations.add(metadata.itemId);
    if (metadata?.slot === 'tifo') owned.tifos.add(metadata.itemId);
  }
  return owned;
}

/** The equipped item while it is still owned, else the free default. */
export function equippedOrFree(stored: string | null | undefined, owned: ReadonlySet<string>, free: string): string {
  return stored && owned.has(stored) ? stored : free;
}

/** A signed-in player's loadout: the celebration and tifo they equipped. */
export async function memberLoadout(userId: string): Promise<ZoneSeatLoadout> {
  const [owned, equipped] = await Promise.all([readOwned(userId), zoneItemsRepo.getLoadout(userId, ZONE_MATCH_GAME)]);
  return {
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

/** A bot's loadout: the free celebration and tifo about half the time, otherwise one an ordinary player would own. */
export function botLoadout(random: () => number = Math.random): ZoneSeatLoadout {
  return {
    celebration: random() < 0.5 ? ZONE_MATCH_FREE_DEFAULTS.celebration : cheapish(BOT_CELEBRATIONS),
    tifo: random() < 0.5 ? ZONE_MATCH_FREE_DEFAULTS.tifo : cheapish(BOT_TIFOS),
  };
}

/**
 * Both seats' loadouts for an items deal (seat order = ctx.players), or null when the match deals without items (the
 * switch is off, or a seat's screen can't draw them). A seat whose items can't be read shows the free defaults: a read
 * failure never fails the match.
 */
export async function dealLoadouts(ctx: RoomDealContext | undefined, itemsVersion: number): Promise<[ZoneSeatLoadout, ZoneSeatLoadout] | null> {
  if (!isSeason3ItemsEnabled() || (ctx?.maxVersion ?? 0) < itemsVersion || !ctx?.players || ctx.players.length !== 2) return null;
  const seat = async (p: NonNullable<RoomDealContext['players']>[number]): Promise<ZoneSeatLoadout> => {
    // A roster player wears what it owns and equipped, like anyone (its items unreadable: the free defaults, never
    // something it doesn't own); a per-match computer player gets a made-up locker.
    if (p.isBot) return p.skill === undefined ? botLoadout() : memberLoadout(p.userId).catch(() => defaults());
    if (p.isGuest) return defaults();
    try {
      return await memberLoadout(p.userId);
    } catch (error) {
      logger.warn({ err: error, userId: p.userId }, 'Zone match loadout unavailable: playing the free defaults');
      return defaults();
    }
  };
  return [await seat(ctx.players[0]), await seat(ctx.players[1])];
}

/**
 * Season 3 stickers, pure rules (docs/season3/STICKERS-AND-HONOURS.md §0, owner 6 Dec): where packs come from, what a
 * pack holds, the random drop after wins and the swap prices. No database here: the service and the simulation
 * (scripts/sim-stickers.ts) both run these.
 */

export type StickerFinish = 'base' | 'shiny' | 'extra';

export interface StickerDef {
  id: string;
  finish: StickerFinish;
}

export type PackSource = 'buy' | 'tier' | 'road' | 'welcome';
export type GrantSource = PackSource | 'drop' | 'swap';

/** Stickers in a pack, all different. */
export const PACK_SIZE = 5;
/** A shiny is drawn about a third as often as a base sticker (owner 12-06: the album should be hard to finish). */
export const SHINY_WEIGHT = 1 / 3;
/** One pack in this many carries a 6th sticker: an Extra the player doesn't have yet. */
export const EXTRA_ONE_IN = 25;
/** A single sticker leans this much toward ones the player is missing. */
export const SINGLE_MISSING_WEIGHT = 2;

/** Store offers (coins). Coins can be bought, so a bought pack is a paid random item: odds shown, Cup Draw's country rule. */
export const PACK_OFFERS = {
  one: { packs: 1, coins: 300 },
  three: { packs: 3, coins: 750 },
} as const;
export type PackOfferId = keyof typeof PACK_OFFERS;

/** A pack every this many Road levels (level 2 is the first). */
export const ROAD_PACK_EVERY = 2;
/** Rank-tier packs a member can earn in one season, across all games. */
export const TIER_PACKS_PER_SEASON = 12;
/** The reference of the one free sticker a member's first win brings (owner 12-06: instead of welcome packs). */
export const FIRST_WIN_REF = 'first-win';

/** After a good result (win, solved, perfect): the chance of a loose sticker, and the bigger chance on a run of wins. */
export const DROP_CHANCE = 0.075;
export const DROP_CHANCE_HOT = 0.15;
/** Wins in a row (that day) that make a player "hot". */
export const HOT_RUN = 3;
/** A dry run of this many good results without a drop ends with one for sure. */
export const DROP_PITY = 14;
/** Loose stickers a day at most (the player's local day). */
export const DROPS_PER_DAY = 2;

/** Swap Desk: spares handed in for one missing sticker of your choice. */
export const SWAP_COST: Readonly<Record<'base' | 'shiny', number>> = { base: 7, shiny: 20 };

export type Rand = () => number;

/** The Road levels that carry a pack, up to `level`. */
export function roadPackLevels(level: number): number[] {
  const out: number[] = [];
  for (let l = 2; l <= level; l++) if ((l - 2) % ROAD_PACK_EVERY === 0) out.push(l);
  return out;
}

/**
 * Tiers (0-based, TIER_NAMES order) that carry a pack: each tier above the one placement put you in, up to the
 * season peak. Placement itself pays nothing (otherwise a strong new player gets a pile of packs for 3 games).
 */
export function tierPackTiers(placed: number | null, peak: number): number[] {
  if (placed === null) return [];
  const out: number[] = [];
  for (let t = placed + 1; t <= peak; t++) out.push(t);
  return out;
}

export interface DropState {
  /** Good results since the last loose sticker. */
  dry: number;
  /** Wins in a row on the current local day (reset by a loss and by a new day). */
  run: number;
  dropsToday: number;
}

/**
 * One finish's drop roll: only a good result can drop. `roll` is in [0, 1). Returns whether it dropped and the state
 * after this finish.
 */
export function rollDrop(state: DropState, good: boolean, roll: number): { dropped: boolean; next: DropState } {
  if (!good) return { dropped: false, next: { ...state, run: 0 } };
  const run = state.run + 1;
  const dry = state.dry + 1;
  if (state.dropsToday >= DROPS_PER_DAY) return { dropped: false, next: { dry, run, dropsToday: state.dropsToday } };
  const chance = run >= HOT_RUN ? DROP_CHANCE_HOT : DROP_CHANCE;
  const dropped = dry >= DROP_PITY || roll < chance;
  return { dropped, next: dropped ? { dry: 0, run, dropsToday: state.dropsToday + 1 } : { dry, run, dropsToday: state.dropsToday } };
}

const weightOf = (d: StickerDef): number => (d.finish === 'shiny' ? SHINY_WEIGHT : 1);

function pickWeighted<T>(items: readonly T[], weight: (item: T) => number, rand: Rand): T {
  const total = items.reduce((sum, item) => sum + weight(item), 0);
  let r = rand() * total;
  for (const item of items) {
    r -= weight(item);
    if (r < 0) return item;
  }
  return items[items.length - 1]!;
}

/**
 * A pack: PACK_SIZE different album stickers (base + shiny, shiny at SHINY_WEIGHT), purely random: no promise of a new
 * one, so the last stickers are hard (the Swap Desk is the way to finish). One pack in EXTRA_ONE_IN adds an Extra the
 * player doesn't own. `owned` = sticker id → copies held before this pack.
 */
export function drawPack(album: readonly StickerDef[], extras: readonly StickerDef[], owned: ReadonlyMap<string, number>, rand: Rand): string[] {
  const pool = [...album];
  const picked: StickerDef[] = [];
  for (let i = 0; i < PACK_SIZE && pool.length > 0; i++) {
    const pick = pickWeighted(pool, weightOf, rand);
    picked.push(pick);
    pool.splice(pool.indexOf(pick), 1);
  }
  const isNew = (d: StickerDef) => !owned.get(d.id);
  const ids = picked.map((d) => d.id);
  if (rand() < 1 / EXTRA_ONE_IN) {
    const missingExtras = extras.filter(isNew);
    if (missingExtras.length > 0) ids.push(missingExtras[Math.floor(rand() * missingExtras.length)]!.id);
  }
  return ids;
}

/** A loose sticker (a drop): any album sticker, missing ones SINGLE_MISSING_WEIGHT times as likely. */
export function drawSingle(album: readonly StickerDef[], owned: ReadonlyMap<string, number>, rand: Rand): string {
  return pickWeighted(album, (d) => weightOf(d) * (owned.get(d.id) ? 1 : SINGLE_MISSING_WEIGHT), rand).id;
}

/** Spares: copies beyond the first, Extras excluded (they never repeat). */
export function sparesOf(album: readonly StickerDef[], owned: ReadonlyMap<string, number>): number {
  return album.reduce((sum, d) => sum + Math.max(0, (owned.get(d.id) ?? 0) - 1), 0);
}

/**
 * Which spares a swap hands in: the most-copied first (ties by id), so a player keeps the variety. Null when there
 * aren't enough. Returns sticker id → copies taken.
 */
export function spendSpares(album: readonly StickerDef[], owned: ReadonlyMap<string, number>, cost: number): Map<string, number> | null {
  if (sparesOf(album, owned) < cost) return null;
  const spare = new Map(album.map((d) => [d.id, Math.max(0, (owned.get(d.id) ?? 0) - 1)]));
  const taken = new Map<string, number>();
  for (let left = cost; left > 0; left--) {
    let best: string | null = null;
    for (const [id, n] of spare) if (n > 0 && (best === null || n > spare.get(best)! || (n === spare.get(best)! && id < best))) best = id;
    spare.set(best!, spare.get(best!)! - 1);
    taken.set(best!, (taken.get(best!) ?? 0) + 1);
  }
  return taken;
}

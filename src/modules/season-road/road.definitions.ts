/**
 * The Season 3 Road as server truth (docs/season3/PROGRESSION-SYSTEM.md §3.4–3.5; ported from the web's
 * features/season-road/road.ts): 50 levels (no Extra time, owner 12-01), the front-loaded XP curve, and what each level
 * grants. Free players earn every reward by level; a Season Pass buyer holds every skin at once (owner 12-03), while
 * titles, the Road badge, coins and helplines always come from the level.
 *
 * Reward keys are the web's RoadItemId for the 17 Road rewards (13 skins, 3 titles, 1 badge); the badge's grade-ups
 * reuse 'road-badge'; fillers are 'coins' and 'helpline-<id>'. One receipt per (season, level, key).
 */

export const ROAD_LAST_LEVEL = 50;
export const FILLER_COINS = 50;
/** A player without a Quiz Match finish this season gets coins instead of a Road helpline (§3.5). */
export const HELPLINE_FALLBACK_COINS = 100;

const BANDS: ReadonlyArray<{ through: number; cost: number }> = [
  { through: 6, cost: 150 },
  { through: 10, cost: 250 },
  { through: 30, cost: 600 },
  { through: 50, cost: 1025 },
];

/** XP from `level - 1` to `level`. */
export function levelCost(level: number): number {
  if (level <= 1 || level > ROAD_LAST_LEVEL) return 0;
  return BANDS.find((b) => level <= b.through)!.cost;
}

const CUMULATIVE: number[] = [0, 0];
for (let level = 2; level <= ROAD_LAST_LEVEL; level++) CUMULATIVE[level] = CUMULATIVE[level - 1]! + levelCost(level);

/** Season XP needed to reach `level`. */
export function xpForLevel(level: number): number {
  if (level <= 1) return 0;
  return CUMULATIVE[Math.min(level, ROAD_LAST_LEVEL)]!;
}

export function levelForXp(xp: number): number {
  const safe = Math.max(0, Math.floor(xp));
  let level = 1;
  while (level < ROAD_LAST_LEVEL && CUMULATIVE[level + 1]! <= safe) level++;
  return level;
}

export type SkinSlot = 'ball' | 'tifo' | 'celebration' | 'card_animation' | 'frame' | 'stadium';
export type RoadHelpline = 'fifty' | 'fans' | 'freeze' | 'second';
export type RoadTitleId = 'season_regular' | 'halfway_hero' | 'road_finisher';

/** The title-only badge whose grade carries the Road titles (one grant per season), and the Road badge. */
export const ROAD_TITLE_BADGE = 'road_title';
export const ROAD_BADGE = 'season_road';

export type RoadReward =
  | { key: string; kind: 'skin'; slug: string; game: 'zone_match' | 'profile'; slot: SkinSlot; itemId: string }
  | { key: string; kind: 'title'; titleId: RoadTitleId; grade: number }
  | { key: 'road-badge'; kind: 'badge'; grade: number }
  | { key: string; kind: 'coins'; coins: number }
  | { key: string; kind: 'helpline'; helpline: RoadHelpline };

const skin = (key: string, slug: string, game: 'zone_match' | 'profile', slot: SkinSlot, itemId: string): RoadReward => ({ key, kind: 'skin', slug, game, slot, itemId });
const title = (key: string, titleId: RoadTitleId, grade: number): RoadReward => ({ key, kind: 'title', titleId, grade });
const badge = (grade: number): RoadReward => ({ key: 'road-badge', kind: 'badge', grade });

/** Levels with items or honours. Item ids are what the loadout writes accept (frames: lowercase + underscores). */
const ITEM_LEVELS: Readonly<Record<number, readonly RoadReward[]>> = {
  2: [skin('road-ball', 'zm_ball_road', 'zone_match', 'ball', 'road-ball')],
  4: [skin('road-tifo', 'zm_tifo_road', 'zone_match', 'tifo', 'road-tifo')],
  6: [title('season-regular', 'season_regular', 1), badge(1)],
  8: [skin('road-card-move', 'card_anim_road', 'profile', 'card_animation', 'road-card-move')],
  10: [skin('road-celebration', 'zm_cel_road', 'zone_match', 'celebration', 'road-celebration')],
  15: [skin('road-ball-live', 'zm_ball_road_live', 'zone_match', 'ball', 'road-ball-live')],
  20: [skin('road-card-move-gold', 'card_anim_road_gold', 'profile', 'card_animation', 'road-card-move-gold')],
  25: [title('halfway-hero', 'halfway_hero', 2), badge(2)],
  30: [skin('road-celebration-live', 'zm_cel_road_live', 'zone_match', 'celebration', 'road-celebration-live')],
  35: [skin('road-tifo-live', 'zm_tifo_road_live', 'zone_match', 'tifo', 'road-tifo-live')],
  40: [skin('road-frame', 'profile_frame_road', 'profile', 'frame', 'frame_road'), skin('season3-road', 'zm_ball_season3_road', 'zone_match', 'ball', 'season3-road')],
  45: [skin('road-stadium', 'profile_stadium_road', 'profile', 'stadium', 'road'), badge(3)],
  50: [
    skin('road-finisher-look', 'profile_frame_road_finisher', 'profile', 'frame', 'frame_road_finisher'),
    skin('road-finisher-celebration', 'zm_cel_road_finisher', 'zone_match', 'celebration', 'road-finisher-celebration'),
    title('road-finisher', 'road_finisher', 3),
  ],
};

/**
 * The levels that gave a Quiz Match helpline now give coins (owner 12-20, helplines are no longer rewards): about a
 * helpline's store price. Their own receipt key, so a member who already got the helpline there is not paid twice.
 */
const HELPLINE_LEVELS: Readonly<Record<number, RoadHelpline>> = { 12: 'fifty', 22: 'fans', 32: 'freeze', 42: 'second' };
export const HELPLINE_LEVEL_COINS = 250;

export interface RoadDefinition {
  /** The catalogue's season number (store_products metadata.earn.season), not the rank season id. */
  season: number;
  lastLevel: number;
  rewardsAt(level: number): readonly RoadReward[];
}

function rewardsAt(level: number): readonly RoadReward[] {
  if (level <= 1 || level > ROAD_LAST_LEVEL) return [];
  if (ITEM_LEVELS[level]) return ITEM_LEVELS[level]!;
  const helpline = HELPLINE_LEVELS[level];
  if (helpline) return [{ key: `helpline-${helpline}`, kind: 'coins', coins: HELPLINE_LEVEL_COINS }];
  return [{ key: 'coins', kind: 'coins', coins: FILLER_COINS }];
}

export const SEASON3_ROAD: RoadDefinition = { season: 3, lastLevel: ROAD_LAST_LEVEL, rewardsAt };

const ROADS: ReadonlyMap<number, RoadDefinition> = new Map([[3, SEASON3_ROAD]]);
const ROADS_BY_CATALOGUE: ReadonlyMap<number, RoadDefinition> = new Map([[SEASON3_ROAD.season, SEASON3_ROAD]]);

let seasonOverride: number | null = null;
/** Tests only: read every rank season as this catalogue season (test seasons get fresh numbers). */
export const setRoadSeasonForTests = (season: number | null): void => {
  seasonOverride = season;
};

/** The Road of a rank season (by its number); null: that season has no Road (XP is still recorded). */
export function roadForSeason(seasonNumber: number): RoadDefinition | null {
  return ROADS.get(seasonOverride ?? seasonNumber) ?? null;
}

/** Every Road reward in order: [level, reward]. */
export function allRewards(road: RoadDefinition): Array<{ level: number; reward: RoadReward }> {
  const out: Array<{ level: number; reward: RoadReward }> = [];
  for (let level = 2; level <= road.lastLevel; level++) for (const reward of road.rewardsAt(level)) out.push({ level, reward });
  return out;
}

/**
 * Road items added to the catalogue with the Road (20261205120010). The two older ones (the Road ball, the Road
 * stadium) were in the Season Pass before the Road existed; these stay out of it until the Road is live (flags).
 */
export const ROAD_LAUNCH_SLUGS: ReadonlySet<string> = new Set([
  'zm_ball_road', 'zm_tifo_road', 'card_anim_road', 'zm_cel_road', 'zm_ball_road_live', 'card_anim_road_gold', 'zm_cel_road_live',
  'zm_tifo_road_live', 'profile_frame_road', 'profile_frame_road_finisher', 'zm_cel_road_finisher',
]);

/** The skin a Road receipt entitles (null: not a skin, or not this Road's). */
export function roadSkinSlugOf(receipt: { road_season: number; level: number; reward_key: string }): string | null {
  const road = ROADS_BY_CATALOGUE.get(receipt.road_season);
  const reward = road?.rewardsAt(receipt.level).find((r) => r.key === receipt.reward_key);
  return reward?.kind === 'skin' ? reward.slug : null;
}

export const roadByCatalogueSeason = (season: number): RoadDefinition | null => ROADS_BY_CATALOGUE.get(season) ?? null;

export const roadSkins = (road: RoadDefinition) => allRewards(road).filter((r): r is { level: number; reward: Extract<RoadReward, { kind: 'skin' }> } => r.reward.kind === 'skin');

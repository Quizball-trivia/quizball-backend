import { config } from '../../core/config.js';

/**
 * Season 3 badges (docs/season3/IDENTITY-AND-COLLECTION.md §5, BADGES-TITLES-FRAMES-BUILD-PLAN.md §3). Earned only, never
 * sold, never granted to bots or guests. Where a badge comes from:
 * - legacy: the 7 Classics (user_achievements + legacy_badge_snapshot), read, never granted here;
 * - event: event_awards (Weekend League, World Cup S1, season boards), read by their existing id;
 * - facts: per-match evidence counted once (badge_facts → badge_counters → badge_grants);
 * - derived: a pure function of source tables, recomputed per user (grade only rises);
 * - road: granted by the Season Road level-up (season-road module), one grant per rank season;
 * - job: granted by a by-hand job (modules/top-fan: the Top Fan monthly writer, the Old Guard cutover snapshot);
 * - hook: designed, but its source does not exist yet (shown as "coming", never earnable).
 */

export type BadgeFamily =
  | 'classics' | 'events' | 'feats' | 'specialist' | 'streak' | 'mastery' | 'breadth' | 'rank' | 'collect'
  | 'time' | 'road' | 'topfan' | 'album' | 'community' | 'career' | 'season';
export type BadgeSource = 'legacy' | 'event' | 'facts' | 'derived' | 'road' | 'job' | 'hook';
/** What a grant's scope_key names: nothing (''), a Quiz Match category, a game, a season, a calendar month. */
export type BadgeScope = 'none' | 'category' | 'game' | 'season' | 'month';

export interface BadgeDef {
  key: string;
  family: BadgeFamily;
  source: BadgeSource;
  scope: BadgeScope;
  /** Ascending thresholds, one per grade (grade n = thresholds[n-1] reached). A single badge has one threshold. */
  thresholds: readonly number[];
  ruleVersion: number;
  /** Meta badges (cabinet tiers, sets) never count toward "different badges". */
  meta?: boolean;
  /** Carries titles only: never shown or pinned as a badge. */
  titleOnly?: boolean;
}

/** The Classics' ids (achievements.definitions.ts), shown from the legacy record only. */
export const CLASSIC_IDS = ['debut_match', 'hat_trick_hero', 'lightning_counter', 'clean_sheet', 'winning_streak', 'multiplayer_master', 'trophy_collector'] as const;
export type ClassicId = (typeof CLASSIC_IDS)[number];

/** event_awards kinds, from the slug. */
export type EventKind = 'wl' | 'world_cup' | 'season_board';

export const SPECIALIST_BRONZE = { faced: 30, pct: 60 } as const;
export const SPECIALIST_SILVER = { faced: 100, pct: 70 } as const;

export const CABINET_TIERS = [11, 25, 50, 100] as const;

const def = (key: string, family: BadgeFamily, source: BadgeSource, scope: BadgeScope, thresholds: readonly number[], extra: Partial<BadgeDef> = {}): BadgeDef =>
  ({ key, family, source, scope, thresholds, ruleVersion: 1, ...extra });

export const BADGE_DEFS: readonly BadgeDef[] = [
  // Feats (queue matches, server facts: Quiz Match; Perfect Ten from Tenable's online tables, once per list).
  def('perfect_match', 'feats', 'facts', 'none', [1, 5, 25]),
  def('comeback', 'feats', 'facts', 'none', [1, 5, 25]),
  def('clean_sweep', 'feats', 'hook', 'none', [1, 5, 25]),
  def('perfect_ten', 'feats', 'facts', 'none', [1, 5, 25]),
  // Knowledge. Grades are decided by faced + accuracy (SPECIALIST_*), not by these thresholds.
  def('specialist', 'specialist', 'facts', 'category', [SPECIALIST_BRONZE.faced, SPECIALIST_SILVER.faced]),
  def('professor', 'specialist', 'derived', 'none', [3], { meta: true }),
  // Streak: the Matchday streak (local days; freezes join a run).
  def('on_fire', 'streak', 'derived', 'none', [7, 30, 100]),
  def('ever_present', 'streak', 'derived', 'month', [1]),
  // Mastery: distinct Matchday days with a verified finish in one game.
  def('mastery', 'mastery', 'derived', 'game', [5, 20, 50]),
  // Breadth: different games with a verified finish (Gold = the season checklist, not built).
  def('all_rounder', 'breadth', 'derived', 'none', [5, 10]),
  // Rank & season (the rank layer: game_ratings, rating_changes).
  def('title_contender', 'rank', 'derived', 'season', [1]),
  def('promoted', 'rank', 'derived', 'season', [1]),
  // Collect them all.
  def('cabinet', 'collect', 'derived', 'none', CABINET_TIERS, { meta: true }),
  def('utility_player', 'collect', 'derived', 'none', [5]),
  // Designed, no source yet.
  def('time_on_the_ball', 'time', 'hook', 'none', [1, 10, 50]),
  // Season Road (road.definitions.ts): the Road badge's grades, and the Road titles' explicit levels (Season Regular,
  // Halfway Hero, Road Finisher), each one grant per rank season (scope 'S<season number>').
  def('season_road', 'road', 'road', 'season', [6, 25, 45]),
  def('road_title', 'road', 'road', 'season', [6, 25, 50], { meta: true, titleOnly: true }),
  // One grant per game and month (scope 'topfan:<game>:<yyyy-mm>'), valid the following month.
  def('top_fan', 'topfan', 'job', 'game', [1]),
  def('first_edition', 'album', 'hook', 'none', [1]),
  def('voice_of_the_fans', 'community', 'hook', 'none', [30]),
  def('bug_hunter', 'community', 'hook', 'none', [1, 5, 15]),
  def('old_guard', 'career', 'job', 'none', [1]),
  // Season awards (modules/season-awards, by-hand job at a season's close): the season badge every member who played
  // gets (scope 'S<n>'), and the titles of the season's awards (scope 'award:S<n>:<award>[:<scope>]'; the grade is the
  // title's seal: 1 bronze, 2 silver, 3 gold, 4 animated).
  def('season_member', 'season', 'job', 'season', [1]),
  def('season_title', 'season', 'job', 'season', [1, 2, 3, 4], { meta: true, titleOnly: true }),
];

export const BADGE_BY_KEY = new Map(BADGE_DEFS.map((d) => [d.key, d]));

/** Per-game and per-category families count at most this many scopes toward "different badges" (IDENTITY §7.1). */
export const PER_SCOPE_COUNT_CAP = 5;

/** The grade a count reaches (0 = none yet). */
export function gradeFor(def: Pick<BadgeDef, 'thresholds'>, value: number): number {
  let grade = 0;
  def.thresholds.forEach((t, i) => {
    if (value >= t) grade = i + 1;
  });
  return grade;
}

/** Specialist: faced (every MCQ the seat faced in the category, unanswered = wrong) and right. */
export function specialistGrade(faced: number, correct: number): number {
  const pct = faced > 0 ? (100 * correct) / faced : 0;
  if (faced >= SPECIALIST_SILVER.faced && pct >= SPECIALIST_SILVER.pct) return 2;
  if (faced >= SPECIALIST_BRONZE.faced && pct >= SPECIALIST_BRONZE.pct) return 1;
  return 0;
}

export type BadgesMode = 'off' | 'shadow' | 'on';
let modeOverride: BadgesMode | null = null;
export const badgesMode = (): BadgesMode => modeOverride ?? (config.SEASON3_BADGES_ENABLED as BadgesMode);
/** Grants are written (shadow or on). */
export const badgesProjecting = (): boolean => badgesMode() !== 'off';
/** Badges and titles are shown (on). */
export const badgesVisible = (): boolean => badgesMode() === 'on';
export const setBadgesModeForTests = (mode: BadgesMode | null): void => {
  modeOverride = mode;
};

/** The kind of an event_awards slug, and what its badge shows (null: not a badge). */
export function eventKindOf(slug: string): { kind: EventKind; params: Record<string, string> } | null {
  const wl = /^weekend-league-(\d{4}-\d{2}-\d{2})$/.exec(slug);
  if (wl) return { kind: 'wl', params: { date: wl[1]! } };
  if (slug === 'georgia-world-cup') return { kind: 'world_cup', params: {} };
  const board = /^lb-s(\d+)-(country|club)-(.+)$/.exec(slug);
  if (board) return { kind: 'season_board', params: { season: board[1]!, board: board[2]!, key: board[3]! } };
  return null;
}

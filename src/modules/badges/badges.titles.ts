import type { ClassicId, EventKind } from './badges.definitions.js';

/**
 * The earned-only titles (docs/season3/IDENTITY-AND-COLLECTION.md §4, owner 2026-11-30: no title is ever sold). One is
 * equipped; it points at the exact record that earned it (title_ref), so it is owner-bound and drops off when that
 * record is revoked or expires. Seal = measured rarity (bronze 5 %+, silver 1–5 %, gold < 1 %, animated = unique).
 * The text lives in the web's per-locale copy, keyed by id (templated ones get their parameter: category, game, season).
 * `pending`: designed, its source is not built yet (never earnable until it is).
 */

export type TitleSeal = 'bronze' | 'silver' | 'gold' | 'animated';
export type TitleGroup =
  | 'feats' | 'knowledge' | 'mastery' | 'topfan' | 'rank' | 'road' | 'streak' | 'time' | 'breadth' | 'album'
  | 'community' | 'events' | 'classics' | 'career' | 'collect' | 'season';

export type TitleSource =
  | { kind: 'grant'; badge: string; minGrade: number; /** Exact-grade titles (one seal per grade of the same badge). */ maxGrade?: number }
  | { kind: 'legacy'; achievement: ClassicId }
  | { kind: 'event'; event: EventKind; places: readonly number[] }
  | { kind: 'pending' };

export interface TitleDef {
  id: string;
  group: TitleGroup;
  seal: TitleSeal;
  source: TitleSource;
}

const grant = (badge: string, minGrade = 1, maxGrade?: number): TitleSource => ({ kind: 'grant', badge, minGrade, ...(maxGrade ? { maxGrade } : {}) });
const pending: TitleSource = { kind: 'pending' };
const t = (id: string, group: TitleGroup, seal: TitleSeal, source: TitleSource): TitleDef => ({ id, group, seal, source });

export const TITLE_DEFS: readonly TitleDef[] = [
  t('hat_trick_hero', 'feats', 'silver', { kind: 'legacy', achievement: 'hat_trick_hero' }),
  t('perfectionist', 'feats', 'silver', grant('perfect_match', 2)),
  t('never_over', 'feats', 'silver', grant('comeback', 2)),
  t('clean_sweep', 'feats', 'silver', pending),
  t('perfect_ten', 'feats', 'gold', grant('perfect_ten', 2)),
  t('giant_killer', 'feats', 'gold', pending),
  t('specialist', 'knowledge', 'silver', grant('specialist', 2)),
  t('the_professor', 'knowledge', 'gold', grant('professor')),
  t('expert', 'knowledge', 'gold', pending),
  t('regular', 'mastery', 'silver', grant('mastery', 2)),
  t('veteran', 'mastery', 'gold', grant('mastery', 3)),
  t('top_fan', 'topfan', 'gold', grant('top_fan')),
  t('superfan', 'topfan', 'gold', pending),
  t('diehard', 'topfan', 'animated', pending),
  t('twelfth_player', 'topfan', 'animated', pending),
  t('promoted', 'rank', 'bronze', grant('promoted')),
  t('title_contender', 'rank', 'silver', grant('title_contender')),
  t('top_100', 'rank', 'silver', pending),
  t('top_10', 'rank', 'gold', pending),
  t('no_1', 'rank', 'animated', pending),
  t('board_no_1', 'rank', 'gold', { kind: 'event', event: 'season_board', places: [1] }),
  t('season_1_champion', 'rank', 'animated', { kind: 'event', event: 'world_cup', places: [1] }),
  t('season_regular', 'road', 'bronze', grant('road_title', 1)),
  t('halfway_hero', 'road', 'silver', grant('road_title', 2)),
  t('road_finisher', 'road', 'gold', grant('road_title', 3)),
  t('on_fire', 'streak', 'gold', grant('on_fire', 2)),
  t('unstoppable', 'streak', 'gold', grant('on_fire', 3)),
  t('ever_present', 'streak', 'gold', grant('ever_present')),
  t('full_ninety', 'time', 'gold', pending),
  t('centurion', 'time', 'gold', pending),
  t('testimonial', 'time', 'animated', pending),
  t('all_rounder', 'breadth', 'silver', grant('all_rounder', 2)),
  t('explorer', 'breadth', 'gold', pending),
  t('groundhopper', 'breadth', 'gold', pending),
  t('first_edition', 'album', 'bronze', pending),
  t('local_hero', 'album', 'silver', pending),
  t('shiny_hunter', 'album', 'silver', pending),
  t('collector', 'album', 'gold', pending),
  t('gold_standard', 'album', 'animated', pending),
  t('voice_of_the_fans', 'community', 'bronze', pending),
  t('bug_hunter', 'community', 'silver', pending),
  t('idea_maker', 'community', 'gold', pending),
  t('founding_member', 'community', 'gold', pending),
  t('weekend_champion', 'events', 'gold', { kind: 'event', event: 'wl', places: [1] }),
  t('weekend_podium', 'events', 'silver', { kind: 'event', event: 'wl', places: [2, 3] }),
  t('show_winner', 'events', 'gold', pending),
  t('front_row', 'events', 'bronze', pending),
  t('party_starter', 'classics', 'bronze', { kind: 'legacy', achievement: 'multiplayer_master' }),
  t('old_guard', 'career', 'silver', grant('old_guard')),
  t('first_xi', 'collect', 'bronze', grant('cabinet', 1)),
  t('matchday_squad', 'collect', 'silver', grant('cabinet', 2)),
  t('icon', 'collect', 'gold', grant('cabinet', 3)),
  t('hall_of_famer', 'collect', 'animated', grant('cabinet', 4)),
  t('utility_player', 'collect', 'gold', grant('utility_player')),
  t('season_complete', 'collect', 'silver', pending),
  t('golden_season', 'collect', 'animated', pending),
  // Season awards: the text comes from the grant's scope (season, award, game or country), the seal from its grade.
  t('season_award', 'season', 'bronze', grant('season_title', 1, 1)),
  t('season_award_silver', 'season', 'silver', grant('season_title', 2, 2)),
  t('season_award_gold', 'season', 'gold', grant('season_title', 3, 3)),
  t('season_award_animated', 'season', 'animated', grant('season_title', 4, 4)),
];

export const TITLE_BY_ID = new Map(TITLE_DEFS.map((d) => [d.id, d]));

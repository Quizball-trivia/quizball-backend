import { config } from '../../core/config.js';
import { roadFlagOn } from '../season-road/season-road.flags.js';
import type { BadgeFamily } from './badges.definitions.js';
import type { TitleGroup } from './badges.titles.js';

/**
 * Badges and titles of a feature that is switched off are not offered: not listed as locked, not shown as coming, no
 * path to them. One a member already holds still shows (it is theirs). The Season Road's family follows
 * SEASON3_ROAD_ENABLED, the sticker album's follows SEASON3_STICKERS_ENABLED.
 */
export const familyOffered = (family: BadgeFamily | TitleGroup): boolean =>
  family === 'road' ? roadFlagOn() : family === 'album' ? config.SEASON3_STICKERS_ENABLED : true;

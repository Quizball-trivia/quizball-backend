import { config } from '../../core/config.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';

let enabledOverride: boolean | null = null;
/** Tests only. */
export const setRoadEnabledForTests = (value: boolean | null): void => {
  enabledOverride = value;
};
/** SEASON3_ROAD_ENABLED (the Road also needs the rewards ledger on: see isRoadEnabled in season-road.service). */
export const roadFlagOn = (): boolean => enabledOverride ?? config.SEASON3_ROAD_ENABLED;

/**
 * The Road's launch items may be offered and granted outside a signed quote (the Season Pass offer, the catch-up):
 * Road, Rewards and Items all on. A signed quote is always fulfilled and a refund always applied, whatever the switches.
 */
export const roadItemsLive = (): boolean => roadFlagOn() && config.SEASON3_REWARDS_ENABLED && isSeason3ItemsEnabled();

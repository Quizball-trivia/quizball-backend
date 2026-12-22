import { config } from '../../core/config.js';
import { isRoomGame, ROOM_GAMES, type RoomGameId } from './room.types.js';

/** Every room game is on; ROOM_GAMES_DISABLED switches one off. */
export const isRoomGameEnabled = (game: unknown): game is RoomGameId => isRoomGame(game) && !(config.ROOM_GAMES_DISABLED ?? []).includes(game);

/** Kick Off's ranked search is open: both its flags are on and the room-game kill switch leaves it on. */
export const isKickOffQueueOpen = (): boolean =>
  config.ZONE_MATCH_QUEUE_ENABLED && config.ZONE_MATCH_BOT_ENABLED && isRoomGameEnabled('zone_match');

/**
 * This connection may not start the old ranked quiz: Kick Off replaced it on the website. The store app from
 * before Season 3 and partner players keep it. Pausing Kick Off (ROOM_GAMES_DISABLED) does not bring it back.
 */
export const oldQuizRetiredFor = (data: { legacyClient?: boolean; partner?: unknown }): boolean =>
  config.ZONE_MATCH_QUEUE_ENABLED === true && data.legacyClient === false && !data.partner;

export const anyRoomGameEnabled = (): boolean => ROOM_GAMES.some(isRoomGameEnabled);

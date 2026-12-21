import { isOnlineOnlyRoomGame } from '../room/room.types.js';
import { config } from '../../core/config.js';
import { isDuelGameEnabled } from '../duel/duel.config.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { roomGameSeats } from '../room/room.types.js';
import type { LobbyGameMode } from '../../realtime/socket.types.js';

export const FRIENDLY_LOBBY_MAX_MEMBERS = 6;
/** Legacy auction: three seats, bots fill the empty ones. Auction 2.0 (AUCTION_V2_ENABLED): the room is the table, 2 to 10 people and no bots. */
export const FRIENDLY_AUCTION_LOBBY_MAX_MEMBERS = config.AUCTION_V2_ENABLED ? 10 : 3;
export const FOOTBALL_GRID_LOBBY_MAX_MEMBERS = 2;
export const DUEL_LOBBY_MAX_MEMBERS = 2;
export const ROOM_GAME_LOBBY_MAX_MEMBERS = 8;

export interface LobbyModeCapabilities {
  /** Members a room may HOLD in this mode (possession grows past 2 and then promotes to party quiz). */
  capacity: number;
  /** Members who can PLAY it: a host may switch the room into the mode only within this. */
  playable: number;
  /** A room holding a guest may be in this mode (owner decision 2026-09-12). */
  guestAllowed: boolean;
  /** Member counts a host start accepts; null = no host start (ranked sim drafts on ready). */
  hostStart: { min: number; max: number } | null;
  /** Plays the lobby's friendly categories; otherwise the room's category picks are cleared. */
  needsCategories: boolean;
  /** More than two members turn the room into party quiz. */
  promotesToPartyQuiz: boolean;
  /** Kill switch: null while the mode can be chosen, else the error the client gets. */
  /** `game` is the room's duelGame (duel) or roomGame (room_game). */
  unavailable: (game: unknown) => { code: 'GRID_UNAVAILABLE' | 'DUEL_UNAVAILABLE' | 'ROOM_GAME_UNAVAILABLE'; message: string } | null;
}

const alwaysAvailable = () => null;

/** One place per mode: every lobby switch (join, settings, start, guests, public list, zod enums) reads this. */
export const LOBBY_MODES: Readonly<Record<LobbyGameMode, LobbyModeCapabilities>> = {
  friendly_possession: {
    capacity: FRIENDLY_LOBBY_MAX_MEMBERS,
    playable: 2,
    guestAllowed: false,
    hostStart: { min: 2, max: 2 },
    needsCategories: true,
    promotesToPartyQuiz: true,
    unavailable: alwaysAvailable,
  },
  friendly_party_quiz: {
    capacity: FRIENDLY_LOBBY_MAX_MEMBERS,
    playable: FRIENDLY_LOBBY_MAX_MEMBERS,
    guestAllowed: false,
    hostStart: { min: 2, max: FRIENDLY_LOBBY_MAX_MEMBERS },
    needsCategories: true,
    promotesToPartyQuiz: true,
    unavailable: alwaysAvailable,
  },
  football_grid: {
    capacity: FOOTBALL_GRID_LOBBY_MAX_MEMBERS,
    playable: FOOTBALL_GRID_LOBBY_MAX_MEMBERS,
    guestAllowed: true,
    hostStart: { min: 2, max: 2 },
    needsCategories: false,
    promotesToPartyQuiz: false,
    unavailable: () => (config.FOOTBALL_GRID_LOBBY_ENABLED
      ? null
      : { code: 'GRID_UNAVAILABLE', message: 'Football Tic Tac Toe lobbies are temporarily unavailable' }),
  },
  // Legacy: empty seats are backfilled with bots, so one human may start. Auction 2.0: everyone at the table is in the room.
  auction: {
    capacity: FRIENDLY_AUCTION_LOBBY_MAX_MEMBERS,
    playable: FRIENDLY_AUCTION_LOBBY_MAX_MEMBERS,
    guestAllowed: true,
    // The table that starts (lobby-auction-start) asks for two at an Auction 2.0 one; a legacy client may start alone.
    hostStart: { min: 1, max: FRIENDLY_AUCTION_LOBBY_MAX_MEMBERS },
    needsCategories: false,
    promotesToPartyQuiz: false,
    unavailable: () => config.AUCTION_ENABLED ? null : { code: 'ROOM_GAME_UNAVAILABLE', message: 'Auction is unavailable' },
  },
  ranked_sim: {
    capacity: FRIENDLY_LOBBY_MAX_MEMBERS,
    playable: 2,
    guestAllowed: true,
    hostStart: null,
    needsCategories: false,
    promotesToPartyQuiz: true,
    unavailable: alwaysAvailable,
  },
  // A friend duel of a daily mini-game (lobbies.duel_game); runs on duel_matches, never on `matches`.
  duel: {
    capacity: DUEL_LOBBY_MAX_MEMBERS,
    playable: DUEL_LOBBY_MAX_MEMBERS,
    guestAllowed: true,
    hostStart: { min: 2, max: 2 },
    needsCategories: false,
    promotesToPartyQuiz: false,
    unavailable: (duelGame) => (isDuelGameEnabled(duelGame)
      ? null
      : { code: 'DUEL_UNAVAILABLE', message: 'This game cannot be played as a friend duel right now' }),
  },
  // A 2–8 player room game (lobbies.room_game; each game has its own cap, six unless it says otherwise); runs on
  // room_matches. Two players = a 1v1 of the same game.
  room_game: {
    capacity: ROOM_GAME_LOBBY_MAX_MEMBERS,
    playable: ROOM_GAME_LOBBY_MAX_MEMBERS,
    guestAllowed: true,
    hostStart: { min: 2, max: ROOM_GAME_LOBBY_MAX_MEMBERS },
    needsCategories: false,
    promotesToPartyQuiz: false,
    // (An online-only game has ranked tables, never a friend room.)
    unavailable: (roomGame) => (isRoomGameEnabled(roomGame) && !isOnlineOnlyRoomGame(roomGame)
      ? null
      : { code: 'ROOM_GAME_UNAVAILABLE', message: 'This game cannot be played with friends right now' }),
  },
};

export const LOBBY_GAME_MODES = Object.keys(LOBBY_MODES) as [LobbyGameMode, ...LobbyGameMode[]];

export function isLobbyGameMode(value: unknown): value is LobbyGameMode {
  return typeof value === 'string' && Object.hasOwn(LOBBY_MODES, value);
}

export function lobbyModeUnavailable(mode: LobbyGameMode, game?: unknown) {
  return LOBBY_MODES[mode].unavailable(game);
}

export function isValidHostStartShape(mode: LobbyGameMode, memberCount: number, roomGame?: unknown): boolean {
  const shape = LOBBY_MODES[mode].hostStart;
  const max = shape && mode === 'room_game' ? roomGameSeats(roomGame, shape.max) : shape?.max ?? 0;
  return shape !== null && memberCount >= shape.min && memberCount <= max;
}

/** The mode a room is actually in for a member count (join/leave/settings normalization). */
export function modeForMemberCount(mode: LobbyGameMode, memberCount: number): LobbyGameMode {
  return memberCount > 2 && LOBBY_MODES[mode].promotesToPartyQuiz ? 'friendly_party_quiz' : mode;
}

/** Capacity per mode for SQL (public lobby list); unknown modes fall back to the party ceiling there. */
export function lobbyCapacityByMode(): Record<string, number> {
  return Object.fromEntries(LOBBY_GAME_MODES.map((mode) => [mode, LOBBY_MODES[mode].capacity]));
}

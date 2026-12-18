import { afterEach, describe, expect, it } from 'vitest';
import '../setup.js';

const {
  isLobbyGameMode,
  isValidHostStartShape,
  lobbyModeUnavailable,
  modeForMemberCount,
} = await import('../../src/modules/lobbies/lobby-modes.js');
const { normalizeFriendlyGameMode } = await import('../../src/realtime/lobby-utils.js');
const { GUEST_ALLOWED_LOBBY_MODES } = await import('../../src/realtime/services/lobby-guest-rules.js');
const { lobbyCreateSchema, lobbyUpdateSettingsSchema } = await import('../../src/realtime/schemas/lobby.schemas.js');
const { config } = await import('../../src/core/config.js');

const flags = config as unknown as { DUEL_GAMES_ENABLED: string[]; FOOTBALL_GRID_LOBBY_ENABLED: boolean };
const originalDuelGames = [...flags.DUEL_GAMES_ENABLED];

afterEach(() => {
  flags.DUEL_GAMES_ENABLED = [...originalDuelGames];
});

describe('lobby mode capability map', () => {
  it('room games: 2–6 players (Football Codenames 2–8), guests welcome, behind their own switch', () => {
    expect(isValidHostStartShape('room_game', 1)).toBe(false);
    expect(isValidHostStartShape('room_game', 2)).toBe(true);
    expect(isValidHostStartShape('room_game', 6)).toBe(true);
    expect(isValidHostStartShape('room_game', 7)).toBe(false);
    expect(isValidHostStartShape('room_game', 7, 'aproximado')).toBe(false);
    expect(isValidHostStartShape('room_game', 8, 'codenames')).toBe(true);
    expect(isValidHostStartShape('room_game', 9, 'codenames')).toBe(false);
    expect(GUEST_ALLOWED_LOBBY_MODES.has('room_game')).toBe(true);
    expect(lobbyUpdateSettingsSchema.safeParse({ gameMode: 'room_game', roomGame: 'aproximado' }).success).toBe(true);
    expect(lobbyUpdateSettingsSchema.safeParse({ gameMode: 'room_game' }).success).toBe(false);
    expect(lobbyUpdateSettingsSchema.safeParse({ gameMode: 'room_game', roomGame: 'chess' }).success).toBe(false);
    expect(lobbyUpdateSettingsSchema.safeParse({ gameMode: 'auction', roomGame: 'aproximado' }).success).toBe(false);
  });

  it('only modes that promote become party quiz past two members', () => {
    expect(modeForMemberCount('duel', 3)).toBe('duel');
    expect(modeForMemberCount('auction', 3)).toBe('auction');
    expect(modeForMemberCount('football_grid', 3)).toBe('football_grid');
    expect(modeForMemberCount('friendly_possession', 3)).toBe('friendly_party_quiz');
    expect(modeForMemberCount('ranked_sim', 3)).toBe('friendly_party_quiz');
    expect(modeForMemberCount('friendly_possession', 2)).toBe('friendly_possession');
  });

  it('a duel room survives normalization; unknown modes still fall back to possession', () => {
    expect(normalizeFriendlyGameMode('duel')).toBe('duel');
    expect(normalizeFriendlyGameMode('auction')).toBe('auction');
    expect(normalizeFriendlyGameMode('toString')).toBe('friendly_possession');
    expect(normalizeFriendlyGameMode('bogus')).toBe('friendly_possession');
    expect(normalizeFriendlyGameMode(null)).toBe('friendly_possession');
    expect(isLobbyGameMode('duel')).toBe(true);
    expect(isLobbyGameMode('__proto__')).toBe(false);
  });

  it('a duel is available per game (DUEL_GAMES_ENABLED)', () => {
    flags.DUEL_GAMES_ENABLED = ['buscaminas'];
    expect(lobbyModeUnavailable('duel', 'buscaminas')).toBeNull();
    expect(lobbyModeUnavailable('duel', 'pistas')).toMatchObject({ code: 'DUEL_UNAVAILABLE' });
    expect(lobbyModeUnavailable('duel', 'chess')).toMatchObject({ code: 'DUEL_UNAVAILABLE' });
    expect(lobbyModeUnavailable('duel', null)).toMatchObject({ code: 'DUEL_UNAVAILABLE' });
    flags.DUEL_GAMES_ENABLED = [];
    expect(lobbyModeUnavailable('duel', 'buscaminas')).toMatchObject({ code: 'DUEL_UNAVAILABLE' });
    expect(lobbyModeUnavailable('auction')).toEqual(config.AUCTION_ENABLED ? null : expect.objectContaining({ code: 'ROOM_GAME_UNAVAILABLE' }));
  });
});

describe('duel payload schemas', () => {
  it('lobby:create needs a duel game exactly for a duel room', () => {
    expect(lobbyCreateSchema.safeParse({ mode: 'friendly', isPublic: false, gameMode: 'duel', duelGame: 'pistas' }).success).toBe(true);
    expect(lobbyCreateSchema.safeParse({ mode: 'friendly', gameMode: 'duel' }).success).toBe(false);
    expect(lobbyCreateSchema.safeParse({ mode: 'friendly', gameMode: 'duel', duelGame: 'chess' }).success).toBe(false);
    expect(lobbyCreateSchema.safeParse({ mode: 'friendly', gameMode: 'auction', duelGame: 'pistas' }).success).toBe(false);
    expect(lobbyCreateSchema.safeParse({ mode: 'friendly', gameMode: 'auction' }).success).toBe(true);
  });
});

it('respects the auction kill switch in friend rooms', () => {
  const old = config.AUCTION_ENABLED;
  try {
    config.AUCTION_ENABLED = false;
    expect(lobbyModeUnavailable('auction')).toMatchObject({ code: 'ROOM_GAME_UNAVAILABLE' });
    config.AUCTION_ENABLED = true;
    expect(lobbyModeUnavailable('auction')).toBeNull();
  } finally { config.AUCTION_ENABLED = old; }
});

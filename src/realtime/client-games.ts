import type { QuizballServer } from './socket-server.js';
import { CODENAMES_TIMER_VERSION, CODENAMES_WORDS_VERSION } from '../modules/room/games/codenames/codenames.room.js';
import { ZONE_MATCH_DRAFT_VERSION, ZONE_MATCH_ITEMS_VERSION, ZONE_MATCH_PAID_VERSION } from '../modules/room/games/zone-match/zone-match.room.js';
import { isSeason3ItemsEnabled } from '../modules/store/game-items.js';
import { CLIENT_VERSION_TOKENS, clientVersionToken } from '../modules/room/room.registry.js';
import { isOnlineOnlyRoomGame, type RoomGameId } from '../modules/room/room.types.js';

/**
 * Room games that a tab must declare (handshake `auth.games`) before it is sent anything about them: an older bundle
 * cannot draw them (its lobby screen dereferences labels of the games it knows). Games every deployed bundle can draw
 * are not listed. A tab that does not declare a gated game sits in its `caps:no-<game>` room, and every lobby or match
 * broadcast of that game skips that room: one adapter broadcast, the same on every replica.
 */
export const GATED_ROOM_GAMES: readonly RoomGameId[] = ['tenable', 'football_race', 'codenames', 'dato_falso', 'conexiones', 'darts501', 'zone_match', 'draft', 'minuto', 'buscaminas', 'pistas', 'ultimo', 'countdown', 'career_path', 'football_treble'];

/**
 * How many declarations of a tab are kept. Season 3's web already sends 16 (11 games + 5 version tokens) and every new
 * game adds one: at the old limit of 16 the last token (the newest version) was silently dropped. This backend must
 * be on every replica BEFORE any web build that declares a 17th entry.
 */
export const MAX_DECLARED = 48;
/** The gated games a friend room can be of (an online-only game never reaches a lobby, so no lobby check asks for it). */
export const GATED_LOBBY_GAMES: readonly RoomGameId[] = GATED_ROOM_GAMES.filter((game) => !isOnlineOnlyRoomGame(game));
export const legacyRoom = (game: string) => `caps:no-${game}`;
export const isGated = (game: string | null | undefined): game is RoomGameId => !!game && (GATED_ROOM_GAMES as readonly string[]).includes(game);

/** The handshake's declaration, cleaned: short strings only, a bounded list. */
export function declaredGames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((g): g is string => typeof g === 'string' && g.length > 0 && g.length <= 32))].slice(0, MAX_DECLARED);
}

/** What the released store app declares, in its order: the website of October 2026 declared the same games in another. */
const STORE_APP_GAMES = ['shared_player', 'name_chain', 'aproximado', 'tenable', 'football_race'];

/** The handshake of the store app from before Season 3: no declaration at all, or exactly the released app's. */
export const isStoreAppHandshake = (raw: unknown): boolean =>
  !Array.isArray(raw) || (raw.length === STORE_APP_GAMES.length && STORE_APP_GAMES.every((game, i) => raw[i] === game));

/** True when the socket may be told about `game` (always, for a game that is not gated). */
export const declares = (data: { games?: readonly string[] } | undefined, game: string | null | undefined): boolean =>
  !isGated(game) || (data?.games ?? []).includes(game);

/** On connect, next to the user room: the legacy rooms of every gated game this tab did not declare. */
export function joinLegacyRooms(socket: { data: { games?: readonly string[]; legacyClient?: boolean; user?: { id: string } }; join: (room: string) => void }): void {
  for (const game of GATED_ROOM_GAMES) if (!declares(socket.data, game)) socket.join(legacyRoom(game));
  // The same for a newer version of a game (Codenames word boards `@2`, turn timers `@3`): `caps:no-codenames@<v>`. A
  // socket held by a replica from before that version is in no such room; release order covers it: this backend is on
  // every replica before the web that can pick Words or a timer (or send a Scout's marks) ships, and its old replicas'
  // sockets reconnect through new ones on the way.
  for (const token of CLIENT_VERSION_TOKENS) if (!(socket.data.games ?? []).includes(token)) socket.join(legacyRoom(token));
  if (socket.data.legacyClient && socket.data.user) socket.join(storeAppRoom(socket.data.user.id));
}

/** The sockets of one player that are the store app from before Season 3 (`legacyClient`). */
export const storeAppRoom = (userId: string): string => `store-app:${userId}`;

/** The broadcast target for these rooms, minus the tabs that cannot draw `game` (at `version`, for a match). */
export function toCapable(io: QuizballServer, rooms: string | string[], game: string | null | undefined, version?: number | null): ReturnType<QuizballServer['to']> {
  let target = io.to(rooms);
  if (isGated(game)) target = target.except(legacyRoom(game));
  const token = clientVersionToken(game, version);
  return token ? target.except(legacyRoom(token)) : target;
}

/** The tab can draw this match: its game, and its version when an older bundle of the game cannot. */
export const declaresMatch = (data: { games?: readonly string[] } | undefined, match: { game: string | null | undefined; engine_version?: number | null } | null | undefined): boolean => {
  if (!match) return false;
  const token = clientVersionToken(match.game, match.engine_version);
  return declares(data, match.game) && (!token || (data?.games ?? []).includes(token));
};

/**
 * Every member user who is online has at least one tab that declares `game`. Offline members pass (they are checked
 * when they come back); a lookup that fails refuses. Relaxed on purpose: one stale tab of a member must not block the
 * room; that tab simply stops receiving the room's updates.
 */
export async function membersCanDraw(io: QuizballServer, userIds: readonly string[], game: string | null | undefined, token?: string): Promise<boolean> {
  if (!isGated(game) && !token) return true;
  const can = (data: { games?: readonly string[] }) => declares(data, game) && (!token || (data.games ?? []).includes(token));
  try {
    for (const userId of userIds) {
      const sockets = await io.in(`user:${userId}`).fetchSockets();
      if (sockets.length > 0 && !sockets.some((s) => can(s.data))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Codenames options an older bundle cannot draw (see the room registry): a word board (`codenames@2`, picture cards
 * only before it) and a turn timer (`codenames@3`, no clock before it; every bundle with timers draws word boards too).
 */
export const CODENAMES_WORDS_TOKEN = clientVersionToken('codenames', CODENAMES_WORDS_VERSION)!;
export const CODENAMES_TIMER_TOKEN = clientVersionToken('codenames', CODENAMES_TIMER_VERSION)!;
type LobbyOptions = { room_game?: string | null; room_options?: unknown };
export const isCodenamesWords = (lobby: LobbyOptions): boolean =>
  lobby.room_game === 'codenames' && (lobby.room_options as { board?: unknown } | null | undefined)?.board === 'words';
const isCodenamesTimed = (lobby: LobbyOptions): boolean =>
  lobby.room_game === 'codenames' && !!(lobby.room_options as { timer?: unknown } | null | undefined)?.timer;
/**
 * The match version these room options start (null: the game's own), and what a tab must list to draw it. A zone match
 * room needs `zone_match@2`; it drafts (version 6) only when every player's screen can draw the draft
 * (zoneMatchMaxVersion), so a tab without the draft still plays.
 */
export const roomOptionsVersion = (lobby: LobbyOptions): number | null =>
  lobby.room_game === 'zone_match' ? ZONE_MATCH_PAID_VERSION : isCodenamesTimed(lobby) ? CODENAMES_TIMER_VERSION : isCodenamesWords(lobby) ? CODENAMES_WORDS_VERSION : null;
export const ZONE_MATCH_PAID_TOKEN = clientVersionToken('zone_match', ZONE_MATCH_PAID_VERSION)!;
export const ZONE_MATCH_DRAFT_TOKEN = clientVersionToken('zone_match', ZONE_MATCH_DRAFT_VERSION)!;
export const ZONE_MATCH_ITEMS_TOKEN = clientVersionToken('zone_match', ZONE_MATCH_ITEMS_VERSION)!;
export const roomOptionsToken = (lobby: LobbyOptions): string | null =>
  lobby.room_game === 'zone_match' ? ZONE_MATCH_PAID_TOKEN : isCodenamesTimed(lobby) ? CODENAMES_TIMER_TOKEN : isCodenamesWords(lobby) ? CODENAMES_WORDS_TOKEN : null;
/** The tab can draw the room's options (a word board or a timer asks more than the game itself; a zone match always does). */
export const declaresRoomOptions = (data: { games?: readonly string[] } | undefined, lobby: LobbyOptions): boolean => {
  const token = roomOptionsToken(lobby);
  return !token || (data?.games ?? []).includes(token);
};

/**
 * The zone match version to start for these players: Season 3 items (7) when every such tab also declares
 * `zone_match@7` and the items switch is on; the draft (6) only when every one of them is online and every
 * tab of theirs that plays zone matches declares it — strict, unlike membersCanDraw: which tab is the one playing is
 * unknown, so an older tab beside a newer one, an offline player, or a lookup that fails gets the version every zone
 * match tab draws (2).
 */
export async function zoneMatchMaxVersion(io: QuizballServer, userIds: readonly string[]): Promise<number> {
  let items = true;
  try {
    for (const userId of userIds) {
      const games = (await io.in(`user:${userId}`).fetchSockets()).map((s) => (s.data as { games?: readonly string[] }).games ?? []);
      const playing = games.filter((g) => g.includes(ZONE_MATCH_PAID_TOKEN));
      if (playing.length === 0 || !playing.every((g) => g.includes(ZONE_MATCH_DRAFT_TOKEN))) return ZONE_MATCH_PAID_VERSION;
      if (!playing.every((g) => g.includes(ZONE_MATCH_ITEMS_TOKEN))) items = false;
    }
    // Season 3 items (celebrations and tifos) with the switch on.
    return items && isSeason3ItemsEnabled() ? ZONE_MATCH_ITEMS_VERSION : ZONE_MATCH_DRAFT_VERSION;
  } catch {
    return ZONE_MATCH_PAID_VERSION;
  }
}

/** Room options as one string (keys sorted; null for none): what a Ready or Start says its screen showed. */
export const roomOptionsKey = (options: unknown): string | null =>
  options && typeof options === 'object'
    ? JSON.stringify(Object.fromEntries(Object.entries(options as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
    : null;

/**
 * The refusal an older tab gets. A code older bundles have no copy for, so they show this message as it is (a mapped code
 * such as CAPABILITY_REQUIRED would read "sign up" to them); newer bundles show their own translation.
 */
export const NEEDS_RELOAD_CODE = 'GAME_NEEDS_RELOAD';
export const NEEDS_RELOAD_MESSAGE = 'This room plays a newer game: reload the page to join it';
export const MEMBERS_NEED_RELOAD_MESSAGE = 'Everyone in the room needs to reload the page to play this game';

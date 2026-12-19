import { aproximadoRoomEngine } from './games/aproximado/aproximado.room.js';
import { CODENAMES_TIMER_VERSION, CODENAMES_WORDS_VERSION, codenamesRoomEngine } from './games/codenames/codenames.room.js';
import { conexionesRoomEngine } from './games/conexiones/conexiones.room.js';
import { darts501RoomEngine } from './games/darts501/darts501.room.js';
import { draftRoomEngine } from './games/draft/draft.room.js';
import { datoFalsoRoomEngine } from './games/dato-falso/dato-falso.room.js';
import { footballRaceRoomEngine } from './games/football-race/football-race.room.js';
import { nameChainRoomEngine } from './games/name-chain/name-chain.room.js';
import { sharedPlayerRoomEngine } from './games/shared-player/shared-player.room.js';
import { tenableRoomEngine } from './games/tenable/tenable.room.js';
import { TENABLE_ONLINE_VERSION, tenableOnlineEngine } from './games/tenable/tenable.bot.js';
import { APROXIMADO_ONLINE_VERSION, aproximadoOnlineEngine } from './games/aproximado/aproximado.bot.js';
import { DARTS501_ONLINE_VERSION, darts501OnlineEngine } from './games/darts501/darts501.bot.js';
import { BUSCAMINAS_ONLINE_VERSION, buscaminasOnlineEngine } from './games/buscaminas/buscaminas.room.js';
import { DATO_FALSO_ONLINE_VERSION, datoFalsoOnlineEngine } from './games/dato-falso/dato-falso.bot.js';
import { NAME_CHAIN_ONLINE_VERSION, nameChainOnlineEngine } from './games/name-chain/name-chain.bot.js';
import { CONEXIONES_ONLINE_VERSION, conexionesOnlineEngine } from './games/conexiones/conexiones.bot.js';
import { FOOTBALL_RACE_ONLINE_VERSION, footballRaceOnlineEngine } from './games/football-race/football-race.bot.js';
import { PISTAS_ONLINE_VERSION, pistasOnlineEngine } from './games/pistas/pistas.room.js';
import { ULTIMO_ONLINE_VERSION, ultimoOnlineEngine } from './games/ultimo/ultimo.room.js';
import { MINUTO_ONLINE_VERSION, minutoOnlineEngine } from './games/minuto/minuto.room.js';
import { DRAFT_ONLINE_VERSION, draftOnlineEngine } from './games/draft/draft.bot.js';
import { countdownRoomEngine } from './games/countdown/countdown.room.js';
import { COUNTDOWN_ONLINE_VERSION, countdownOnlineEngine } from './games/countdown/countdown.bot.js';
import { careerPathRoomEngine } from './games/career-path/career-path.room.js';
import { CAREER_PATH_ONLINE_VERSION, careerPathOnlineEngine } from './games/career-path/career-path.bot.js';
import { SHARED_PLAYER_ONLINE_VERSION, sharedPlayerOnlineEngine } from './games/shared-player/shared-player.bot.js';
import {
  ZONE_MATCH_DRAFT_VERSION, ZONE_MATCH_ITEMS_VERSION, ZONE_MATCH_PAID_VERSION, ZONE_MATCH_PICK_DRAFT_VERSION, ZONE_MATCH_PICK_ITEMS_VERSION,
  zoneMatchFreeV1Engine, zoneMatchItemsEngine, zoneMatchPaidV2Engine, zoneMatchPickDraftV4Engine, zoneMatchPickItemsV5Engine, zoneMatchRoomEngine,
} from './games/zone-match/zone-match.room.js';
import { trebleRoomEngine } from './games/football-treble/football-treble.room.js';
import { TREBLE_ONLINE_VERSION, trebleOnlineEngine } from './games/football-treble/football-treble.bot.js';
import type { AnyRoomEngine } from './room.engine.js';
import type { RoomGameId } from './room.types.js';

// Engines are looked up by (game, version): a match keeps the engine it started with across deploys.
const CURRENT: Record<RoomGameId, AnyRoomEngine> = {
  aproximado: aproximadoRoomEngine as unknown as AnyRoomEngine,
  shared_player: sharedPlayerRoomEngine as unknown as AnyRoomEngine,
  name_chain: nameChainRoomEngine as unknown as AnyRoomEngine,
  tenable: tenableRoomEngine as unknown as AnyRoomEngine,
  football_race: footballRaceRoomEngine as unknown as AnyRoomEngine,
  codenames: codenamesRoomEngine as unknown as AnyRoomEngine,
  dato_falso: datoFalsoRoomEngine as unknown as AnyRoomEngine,
  conexiones: conexionesRoomEngine as unknown as AnyRoomEngine,
  darts501: darts501RoomEngine as unknown as AnyRoomEngine,
  // The dealer: its pack decides the version (7 with Season 3 items, else 6 or 2), run below by that version's engine.
  zone_match: zoneMatchItemsEngine as unknown as AnyRoomEngine,
  draft: draftRoomEngine as unknown as AnyRoomEngine,
  countdown: countdownRoomEngine as unknown as AnyRoomEngine,
  career_path: careerPathRoomEngine as unknown as AnyRoomEngine,
  football_treble: trebleRoomEngine as unknown as AnyRoomEngine,
  // Online-only (ranked tables of the duel game; friend matches are duels on their own runtime).
  minuto: minutoOnlineEngine as unknown as AnyRoomEngine,
  buscaminas: buscaminasOnlineEngine as unknown as AnyRoomEngine,
  pistas: pistasOnlineEngine as unknown as AnyRoomEngine,
  ultimo: ultimoOnlineEngine as unknown as AnyRoomEngine,
};

const ENGINES: Record<RoomGameId, Record<number, AnyRoomEngine>> = {
  aproximado: { [aproximadoRoomEngine.version]: aproximadoRoomEngine as unknown as AnyRoomEngine, [APROXIMADO_ONLINE_VERSION]: aproximadoOnlineEngine as unknown as AnyRoomEngine },
  shared_player: { [sharedPlayerRoomEngine.version]: sharedPlayerRoomEngine as unknown as AnyRoomEngine, [SHARED_PLAYER_ONLINE_VERSION]: sharedPlayerOnlineEngine as unknown as AnyRoomEngine },
  name_chain: { [nameChainRoomEngine.version]: nameChainRoomEngine as unknown as AnyRoomEngine, [NAME_CHAIN_ONLINE_VERSION]: nameChainOnlineEngine as unknown as AnyRoomEngine },
  // Version 2: the ranked queue's tables (the same rules; its stored state also holds a computer seat's plans). Friend
  // rooms keep version 1; a build without version 2 leaves those matches to one that has it.
  tenable: { [tenableRoomEngine.version]: tenableRoomEngine as unknown as AnyRoomEngine, [TENABLE_ONLINE_VERSION]: tenableOnlineEngine as unknown as AnyRoomEngine },
  football_race: { [footballRaceRoomEngine.version]: footballRaceRoomEngine as unknown as AnyRoomEngine, [FOOTBALL_RACE_ONLINE_VERSION]: footballRaceOnlineEngine as unknown as AnyRoomEngine },
  // Version 2: word boards (an older build reads picture boards only). One engine runs both.
  codenames: { 1: codenamesRoomEngine as unknown as AnyRoomEngine, [CODENAMES_WORDS_VERSION]: codenamesRoomEngine as unknown as AnyRoomEngine, [CODENAMES_TIMER_VERSION]: codenamesRoomEngine as unknown as AnyRoomEngine },
  dato_falso: { [datoFalsoRoomEngine.version]: datoFalsoRoomEngine as unknown as AnyRoomEngine, [DATO_FALSO_ONLINE_VERSION]: datoFalsoOnlineEngine as unknown as AnyRoomEngine },
  conexiones: { [conexionesRoomEngine.version]: conexionesRoomEngine as unknown as AnyRoomEngine, [CONEXIONES_ONLINE_VERSION]: conexionesOnlineEngine as unknown as AnyRoomEngine },
  darts501: { [darts501RoomEngine.version]: darts501RoomEngine as unknown as AnyRoomEngine, [DARTS501_ONLINE_VERSION]: darts501OnlineEngine as unknown as AnyRoomEngine },
  // Version 2: paid helplines; a version-1 match (free, started before them) finishes free.
  // Versions 4 and 5: the turn-by-turn category draft and its items twin — only matches that began under them.
  // Version 6: the ban-only draft (packs carry `draft`); a pool too small to draft still deals version 2.
  // Version 7: Season 3 items (packs carry `loadouts`): helplines used up from the inventory, never charged in coins.
  // Pinned per version: v1 free, v2/v4/v6 coin-priced (charge), v5/v7 inventory-backed (consume).
  zone_match: {
    1: zoneMatchFreeV1Engine as unknown as AnyRoomEngine,
    [ZONE_MATCH_PAID_VERSION]: zoneMatchPaidV2Engine as unknown as AnyRoomEngine,
    [ZONE_MATCH_PICK_DRAFT_VERSION]: zoneMatchPickDraftV4Engine as unknown as AnyRoomEngine,
    [ZONE_MATCH_PICK_ITEMS_VERSION]: zoneMatchPickItemsV5Engine as unknown as AnyRoomEngine,
    [ZONE_MATCH_DRAFT_VERSION]: zoneMatchRoomEngine as unknown as AnyRoomEngine,
    [ZONE_MATCH_ITEMS_VERSION]: zoneMatchItemsEngine as unknown as AnyRoomEngine,
  },
  draft: { [draftRoomEngine.version]: draftRoomEngine as unknown as AnyRoomEngine, [DRAFT_ONLINE_VERSION]: draftOnlineEngine as unknown as AnyRoomEngine },
  countdown: { [countdownRoomEngine.version]: countdownRoomEngine as unknown as AnyRoomEngine, [COUNTDOWN_ONLINE_VERSION]: countdownOnlineEngine as unknown as AnyRoomEngine },
  career_path: { [careerPathRoomEngine.version]: careerPathRoomEngine as unknown as AnyRoomEngine, [CAREER_PATH_ONLINE_VERSION]: careerPathOnlineEngine as unknown as AnyRoomEngine },
  // Version 2: the online table (computer seats in the state); friend rooms (people only) play version 1.
  football_treble: { [trebleRoomEngine.version]: trebleRoomEngine as unknown as AnyRoomEngine, [TREBLE_ONLINE_VERSION]: trebleOnlineEngine as unknown as AnyRoomEngine },
  minuto: { [MINUTO_ONLINE_VERSION]: minutoOnlineEngine as unknown as AnyRoomEngine },
  buscaminas: { [BUSCAMINAS_ONLINE_VERSION]: buscaminasOnlineEngine as unknown as AnyRoomEngine },
  pistas: { [PISTAS_ONLINE_VERSION]: pistasOnlineEngine as unknown as AnyRoomEngine },
  ultimo: { [ULTIMO_ONLINE_VERSION]: ultimoOnlineEngine as unknown as AnyRoomEngine },
};

/**
 * Games every deployed client can draw. For any other game a client must list it (`games` on room:ready and
 * room:resync): a tab loaded before that game shipped lists nothing, so it is never admitted and never brings a seat
 * back.
 */
const KNOWN_TO_EVERY_CLIENT: ReadonlySet<string> = new Set<RoomGameId>(['aproximado']);

/**
 * Match versions an older bundle of the game cannot draw: a client must also list `<game>@<version>` (a tab loaded
 * before word boards would show picture art for words).
 */
const NEEDS_CLIENT_VERSION: Partial<Record<RoomGameId, ReadonlySet<number>>> = {
  codenames: new Set([CODENAMES_WORDS_VERSION, CODENAMES_TIMER_VERSION]),
  // A tab from before helplines would show the playstyle picker and no prices.
  // A tab from before the draft has no draft screen; one from before the ban-only draft (6, 7) cannot draw its bans and deal.
  // A tab from before Season 3 items has no owned helplines, picks or Fans / Freeze / Noise / Shuffle screens.
  zone_match: new Set([ZONE_MATCH_PAID_VERSION, ZONE_MATCH_PICK_DRAFT_VERSION, ZONE_MATCH_PICK_ITEMS_VERSION, ZONE_MATCH_DRAFT_VERSION, ZONE_MATCH_ITEMS_VERSION]),
};

/** What a client must list besides the game to draw this version of it; null when the game alone is enough. */
export const clientVersionToken = (game: string | null | undefined, version: number | null | undefined): string | null =>
  game && version && NEEDS_CLIENT_VERSION[game as RoomGameId]?.has(version) ? `${game}@${version}` : null;
/** Every such token (a tab that does not list one is kept out of that version's broadcasts). */
export const CLIENT_VERSION_TOKENS: readonly string[] = Object.entries(NEEDS_CLIENT_VERSION).flatMap(([game, versions]) => [...versions!].map((v) => `${game}@${v}`));

export const clientCanPlay = (game: RoomGameId, listed: readonly string[] | undefined, version = 1): boolean => {
  const token = clientVersionToken(game, version);
  return (KNOWN_TO_EVERY_CLIENT.has(game) || Boolean(listed?.includes(game))) && (!token || Boolean(listed?.includes(token)));
};

export const currentRoomEngine = (game: RoomGameId): AnyRoomEngine => CURRENT[game];

/** Null for a game or version this build does not have (the match is then cancelled). */
export const roomEngineFor = (game: string, version: number): AnyRoomEngine | null => (ENGINES as Record<string, Record<number, AnyRoomEngine>>)[game]?.[version] ?? null;

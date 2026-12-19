import { config } from '../../core/config.js';
import { APROXIMADO_BOT_MODEL, aproximadoOnlineEngine } from '../room/games/aproximado/aproximado.bot.js';
import { DARTS501_BOT_MODEL, darts501OnlineEngine } from '../room/games/darts501/darts501.bot.js';
import { BUSCAMINAS_BOT_MODEL, buscaminasOnlineEngine } from '../room/games/buscaminas/buscaminas.room.js';
import { DATO_FALSO_BOT_MODEL, datoFalsoOnlineEngine } from '../room/games/dato-falso/dato-falso.bot.js';
import { NAME_CHAIN_BOT_MODEL, nameChainOnlineEngine } from '../room/games/name-chain/name-chain.bot.js';
import { CONEXIONES_BOT_MODEL, conexionesOnlineEngine } from '../room/games/conexiones/conexiones.bot.js';
import { FOOTBALL_RACE_BOT_MODEL, footballRaceOnlineEngine } from '../room/games/football-race/football-race.bot.js';
import { PISTAS_BOT_MODEL, pistasOnlineEngine } from '../room/games/pistas/pistas.room.js';
import { ULTIMO_BOT_MODEL, ultimoOnlineEngine } from '../room/games/ultimo/ultimo.room.js';
import { MINUTO_BOT_MODEL, minutoOnlineEngine } from '../room/games/minuto/minuto.room.js';
import { DRAFT_BOT_MODEL, draftOnlineEngine } from '../room/games/draft/draft.bot.js';
import { COUNTDOWN_BOT_MODEL, countdownOnlineEngine } from '../room/games/countdown/countdown.bot.js';
import { CAREER_PATH_BOT_MODEL, careerPathOnlineEngine } from '../room/games/career-path/career-path.bot.js';
import { SHARED_PLAYER_BOT_MODEL, sharedPlayerOnlineEngine } from '../room/games/shared-player/shared-player.bot.js';
import { TENABLE_BOT_MODEL, tenableOnlineEngine } from '../room/games/tenable/tenable.bot.js';
import { TREBLE_BOT_MODEL, trebleOnlineEngine } from '../room/games/football-treble/football-treble.bot.js';
import { tableSkill } from '../room/games/football-treble/engine/board.bots.js';
import type { AnyRoomEngine } from '../room/room.engine.js';
import type { RoomGameId } from '../room/room.types.js';

/**
 * A room game's ranked 1v1 queue: the engine version its tables run (pinned: friend rooms may run another), the one
 * fixed set of options every table plays (one queue, so players meet), and how a roster bot's rank in the game becomes
 * the strength its seat plays with. A game without an entry has no online queue.
 */
export interface OnlineGame {
  game: RoomGameId;
  /** The game's key in the rank layer. */
  rankKey: string;
  engine: AnyRoomEngine;
  options: unknown;
  optionsKey: string;
  /** Names the rules a rated table played (stored on its admission). */
  ruleset: string;
  /** A search nobody seated ends after this. */
  searchTtlMs: number;
  guests: boolean;
  bot: {
    model: string;
    /** The bot seat's strength (the engine's own scale) from its MMR in this game and the governor's trim. */
    skill(mmr: number, adjustment: number): number;
  };
}

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

export const ONLINE_GAMES: Readonly<Partial<Record<RoomGameId, OnlineGame>>> = {
  tenable: {
    game: 'tenable',
    rankKey: 'tenable',
    engine: tenableOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'tenable-3-lists-3-lives',
    searchTtlMs: 180_000,
    guests: true,
    // Calibrated by simulation (scripts/online-bot-sim.ts): 0.5 at the ladder's middle, about 0.1 per 100 MMR.
    bot: { model: TENABLE_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  shared_player: {
    game: 'shared_player',
    rankKey: 'shared_player',
    engine: sharedPlayerOnlineEngine as unknown as AnyRoomEngine,
    // One queue: every well-known club, the match that opens easy and gets harder.
    options: { scope: 'mixed' },
    optionsKey: 'standard',
    ruleset: 'shared-player-duel-first-to-3',
    searchTtlMs: 180_000,
    guests: true,
    // Checked by simulation (scripts/online-bot-sim-shared-player.ts): 0.5 at the ladder's middle, about 0.1 per 100 MMR.
    bot: { model: SHARED_PLAYER_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  draft: {
    game: 'draft',
    rankKey: 'draft',
    engine: draftOnlineEngine as unknown as AnyRoomEngine,
    // One queue: the friend room's default table (Transfer budget; the owner made Draft budget-only). The league is
    // configuration (ONLINE_DRAFT_LEAGUE), so it can change per season or week; searches of different leagues never
    // meet (the league is in the bucket key), and a league the pack does not have deals nothing.
    get options() { return { leagueId: config.ONLINE_DRAFT_LEAGUE, era: 'all', formation: '4-3-3', variant: 'budget' }; },
    get optionsKey() { return config.ONLINE_DRAFT_LEAGUE === 'pl' ? 'standard' : `standard-${config.ONLINE_DRAFT_LEAGUE}`; },
    get ruleset() { return `draft-duel-budget-${config.ONLINE_DRAFT_LEAGUE}-433`; },
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: DRAFT_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  darts501: {
    game: 'darts501',
    rankKey: 'darts501',
    engine: darts501OnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'darts501-duel-first-to-2',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: DARTS501_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  aproximado: {
    game: 'aproximado',
    rankKey: 'aproximado',
    engine: aproximadoOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'aproximado-duel-10-rounds-closest',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: APROXIMADO_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  minuto: {
    game: 'minuto',
    rankKey: 'minuto',
    engine: minutoOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'minuto-duel-10-goals',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: MINUTO_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  buscaminas: {
    game: 'buscaminas',
    rankKey: 'buscaminas',
    engine: buscaminasOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'buscaminas-duel-10-rounds',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: BUSCAMINAS_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  dato_falso: {
    game: 'dato_falso',
    rankKey: 'dato_falso',
    engine: datoFalsoOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'dato-falso-duel-10-cards',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: DATO_FALSO_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  name_chain: {
    game: 'name_chain',
    rankKey: 'name_chain',
    engine: nameChainOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'name-chain-duel-first-to-3',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: NAME_CHAIN_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  conexiones: {
    game: 'conexiones',
    rankKey: 'conexiones',
    engine: conexionesOnlineEngine as unknown as AnyRoomEngine,
    options: null,
    optionsKey: 'standard',
    ruleset: 'conexiones-duel-5-boards',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: CONEXIONES_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  football_race: {
    game: 'football_race',
    rankKey: 'football_race',
    engine: footballRaceOnlineEngine as unknown as AnyRoomEngine,
    // Any tournament of the pool (the friend room's "random").
    options: { tournament: 'random' },
    optionsKey: 'standard',
    ruleset: 'football-race-duel',
    searchTtlMs: 180_000,
    guests: true,
    bot: { model: FOOTBALL_RACE_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  pistas: {
    game: 'pistas', rankKey: 'pistas', engine: pistasOnlineEngine as unknown as AnyRoomEngine, options: null, optionsKey: 'standard',
    ruleset: 'pistas-duel-10-rounds', searchTtlMs: 180_000, guests: true,
    bot: { model: PISTAS_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  ultimo: {
    game: 'ultimo', rankKey: 'ultimo', engine: ultimoOnlineEngine as unknown as AnyRoomEngine, options: null, optionsKey: 'standard',
    ruleset: 'ultimo-duel-first-to-3', searchTtlMs: 180_000, guests: true,
    bot: { model: ULTIMO_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  countdown: {
    game: 'countdown', rankKey: 'countdown', engine: countdownOnlineEngine as unknown as AnyRoomEngine, options: null, optionsKey: 'standard',
    ruleset: 'countdown-duel-3-lists', searchTtlMs: 180_000, guests: true,
    bot: { model: COUNTDOWN_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
  career_path: {
    game: 'career_path', rankKey: 'career_path', engine: careerPathOnlineEngine as unknown as AnyRoomEngine, options: null, optionsKey: 'standard',
    ruleset: 'career-path-duel-10-careers', searchTtlMs: 180_000, guests: true,
    bot: { model: CAREER_PATH_BOT_MODEL, skill: (mmr, adjustment) => clamp(0.5 + (mmr - 1000) / 1000 + adjustment * 0.2, 0.05, 0.95) },
  },
};

export const onlineGame = (game: string): OnlineGame | null => ONLINE_GAMES[game as RoomGameId] ?? null;

/**
 * An unranked online table of several seats (Football Treble): people first, oldest search first; once the oldest
 * search's own wait is over, whoever is waiting sits down and computer players fill the empty seats. No rank, no season:
 * coins for the top places (`rewards`, by place) to signed-in people who played to the end.
 */
export interface OnlineTable {
  game: RoomGameId;
  engine: AnyRoomEngine;
  options: unknown;
  optionsKey: string;
  seats: number;
  searchTtlMs: number;
  guests: boolean;
  /** Coins by place (index 0 = 1st); places past the list pay nothing. */
  rewards: readonly number[];
  bot: {
    model: string;
    /** A computer seat's strength from its roster profile, drawn once per seat when the table forms. */
    skill(profile: { baseSkill: number; consistency: number }, rand: () => number): number;
  };
}

export const ONLINE_TABLES: Readonly<Partial<Record<RoomGameId, OnlineTable>>> = {
  football_treble: {
    game: 'football_treble',
    engine: trebleOnlineEngine as unknown as AnyRoomEngine,
    // One queue (owner 2026-12-18): Normal length, standard rules.
    options: { length: 'normal', extras: false },
    optionsKey: 'normal-standard',
    seats: 4,
    searchTtlMs: 180_000,
    guests: true,
    // Owner 2026-11-12: 1st 500, 2nd 300.
    rewards: [500, 300],
    bot: { model: TREBLE_BOT_MODEL, skill: tableSkill },
  },
};

export const onlineTable = (game: string): OnlineTable | null => ONLINE_TABLES[game as RoomGameId] ?? null;
/** The queue a table's searches wait in (`room_searches.queue`); ranked searches wait in 'ranked'. */
export const TABLE_QUEUE = 'table';
/** Coins a person can win at online tables in one UTC day (ranked has its own 1,500): owner to confirm. */
export const TABLE_DAILY_COINS = 1_500;

/** Only people can take the seat for this long; then a bot joins after a random further wait (sampled once per search). */
export const humanOnlyMs = (): number => config.ONLINE_HUMAN_ONLY_MS;
export const sampleBotJoinMs = (): number => Math.floor(Math.random() * (config.ONLINE_BOT_JOIN_MAX_MS + 1));
/** A search whose player has had no connected screen for this long ends. */
export const SEARCH_OFFLINE_GRACE_MS = 20_000;
/** A roster with nobody free: the search waits this much longer for a bot (people can still take the seat). */
export const BOT_RETRY_MS = 3_000;

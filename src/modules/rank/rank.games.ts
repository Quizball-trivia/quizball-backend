import { config } from '../../core/config.js';

/**
 * The games with a per-game rank. `coins` is what one ranked match pays a member (a guest earns none; whoever forfeits
 * earns none). A game is listed here when its adapter exists; whether it admits new ranked matches is the release switch.
 */
export interface RankedGame {
  key: string;
  /** Absent: the game pays its own coins (the settlement only moves the Elo). */
  coins?: { win: number; draw: number; loss: number };
  /**
   * The least a match must have been played to pay, in the game's own unit (rounds revealed, legs, turns): the shortest
   * possible decided match (orchestrator's rule, 2026-11-29). Absent: the game has no natural unit and the general
   * play time (MIN_PLAY_MS) applies.
   */
  minUnits?: number;
  /** The game always ends with a winner (Quiz Match: level after full time goes to penalties), so no draw is priced. */
  noDraws?: true;
}

/**
 * Economy v3 (owner 2026-12-21): the three main ranked modes (Kickoff, Tic Tac Toe and Auction, which pays through
 * `RANKED_GAME_COINS` from its own persistence) pay the same for a win, a draw and a loss, so a ranked game is worth
 * playing whatever the result; the day's allowance (rank.payout.ts) holds it to the first three. Every other ranked
 * game moves the rank only: its coins are the token first finish of its daily.
 */
export const RANKED_GAME_COINS = 100;
const MAIN_MODE = { win: RANKED_GAME_COINS, draw: RANKED_GAME_COINS, loss: RANKED_GAME_COINS } as const;
const NO_COINS = { win: 0, draw: 0, loss: 0 } as const;

export const RANKED_GAMES: Readonly<Record<string, RankedGame>> = {
  tenable: { key: 'tenable', coins: NO_COINS },
  // First to 3: the shortest decided match is three rounds (about half a minute, so play time is no measure); a seat
  // that stayed with two rounds won counts as having played one (the engine's `matchUnits`).
  shared_player: { key: 'shared_player', coins: NO_COINS, minUnits: 3 },
  // Eleven rounds decide a draft; a ranked draft only ends sooner by a walk-out, whose winner is paid once more than
  // half of it was drafted (6 rounds: orchestrator's call 2026-11-30, so a quitter cannot deny the winner's coins).
  draft: { key: 'draft', coins: NO_COINS, minUnits: 6 },
  // Ten rounds, all played; a ranked match ends sooner only by a walk-out, whose opponent is paid once half the
  // rounds were revealed (orchestrator's call 2026-11-30, same principle as Draft's 6 of 11).
  aproximado: { key: 'aproximado', coins: NO_COINS, minUnits: 5 },
  // Name Chain: first to three rounds, so three is the shortest decided match; a seat that stayed with two rounds won
  // counts as having played one (see the engine's `unitsPlayed`; orchestrator's call 2026-11-30).
  name_chain: { key: 'name_chain', coins: NO_COINS, minUnits: 3 },
  // Football Connections: five boards; a walk-out or idle-out win pays once three of them were played (orchestrator's call 2026-11-30).
  conexiones: { key: 'conexiones', coins: NO_COINS, minUnits: 3 },
  // Football Horserace: five spaces to the line, two picks a round: three rounds is the shortest race that can be
  // decided; a walk-out win pays from there.
  football_race: { key: 'football_race', coins: NO_COINS, minUnits: 3 },
  // Clues: ten footballers; a walk-out or idle-out win pays once half of them were settled.
  pistas: { key: 'pistas', coins: NO_COINS, minUnits: 5 },
  // Último: first to three categories (the first-to-three rule is in the game's unit count).
  ultimo: { key: 'ultimo', coins: NO_COINS, minUnits: 3 },
  // Football Odd One Out: ten cards; a walk-out win pays once half of them were revealed.
  dato_falso: { key: 'dato_falso', coins: NO_COINS, minUnits: 5 },
  // Football Minesweeper: ten categories; a walk-out or idle-out win pays once half of them were played.
  buscaminas: { key: 'buscaminas', coins: NO_COINS, minUnits: 5 },
  // What Minute?: ten goals; a ranked match ends sooner only by a walk-out or idling out, whose opponent is paid once
  // half the goals were settled (same principle as Closest Wins).
  minuto: { key: 'minuto', coins: NO_COINS, minUnits: 5 },
  // Countdown: three lists; a walk-out win pays once two of them were played.
  countdown: { key: 'countdown', coins: NO_COINS, minUnits: 2 },
  // Career Path: ten careers; a walk-out win pays once half of them were settled.
  career_path: { key: 'career_path', coins: NO_COINS, minUnits: 5 },
  // First to two legs; a ranked match ends sooner only when a seat quits, and a quitter cannot deny the leg-up winner's
  // coins: one finished leg in which somebody scored (orchestrator's call 2026-11-30, same principle as Draft's 6 of 11).
  darts501: { key: 'darts501', coins: NO_COINS, minUnits: 1 },
  // Quiz Match (the zone match): its own queue and match flow, plugged into the rank layer by an adapter.
  zone_match: { key: 'zone_match', coins: MAIN_MODE, noDraws: true },
  // Tic Tac Toe (the Grid stack): one rated contest per queue series; replaces Grid's own coins while its switch is on.
  football_grid: { key: 'football_grid', coins: MAIN_MODE },
  // Auction: the queue's table of four, rated by finishing place; pays its own coins by place.
  auction: { key: 'auction' },
};

/** All the coins one guest record can bring to the account it signs up as. */
export const GUEST_COINS_CAP = 3_000;

/** Participation rule (owner-approved 2026-11-29): a result pays only for a match really played. */
export const MIN_PLAY_MS = 60_000;
export const MIN_TURNS_SHARE = 0.5;

export interface CoinSide {
  admittedAs: string;
  result: 'win' | 'draw' | 'loss';
  forfeit: boolean;
  points?: number;
  /** Turns (or questions) the side had and attempted; null or absent when the game cannot say. */
  turns?: { attempted: number; total: number } | null;
  scored?: boolean;
  withhold?: boolean;
}

/**
 * What one rated result is worth to its side before the day's allowance, and why when it is nothing.
 * - Only a seat admitted as a person earns (a bot never); whoever walked out or forfeited earns nothing.
 * - Participation: at least 60 s of play and at least half of the side's own turns attempted (when the game reports
 *   turns); a loss pays only with at least one right answer/point, or every turn attempted.
 * - The same two people meeting again and again earn by the factor their rank moves by.
 */
export function coinsFor(game: RankedGame | null, side: CoinSide, context: { byForfeit: boolean; playedMs: number | null; units?: number | null; repeatFactor: number }): { coins: number; rule: 'paid' | 'participation' | 'forfeit' | 'refused' | null } {
  if (!game || side.admittedAs !== 'user') return { coins: 0, rule: null };
  if (side.forfeit) return { coins: 0, rule: 'forfeit' };
  // A game that pays its own coins: the verdict alone (its match counts for streaks and the Road like any other).
  if (!game.coins) return { coins: 0, rule: 'paid' };
  if (side.withhold) return { coins: 0, rule: 'refused' };
  const turns = side.turns ?? null;
  // A game with its own unit is measured in it; a match whose unit count is unknown (stored before the count) by time.
  const longEnough = game.minUnits !== undefined && context.units != null ? context.units >= game.minUnits : (context.playedMs ?? 0) >= MIN_PLAY_MS;
  const playedEnough = longEnough && (!turns || turns.total === 0 || turns.attempted / turns.total >= MIN_TURNS_SHARE);
  const scored = side.scored ?? (side.points ?? 0) > 0;
  const allAttempted = Boolean(turns && turns.total > 0 && turns.attempted >= turns.total);
  if (!playedEnough || (side.result === 'loss' && !scored && !allAttempted)) return { coins: 0, rule: 'participation' };
  return { coins: Math.floor(game.coins[side.result] * context.repeatFactor), rule: 'paid' };
}

export const rankedGame = (key: string): RankedGame | null => RANKED_GAMES[key] ?? null;

/** The release switch for new ranked admission (the season must be open too: see rankRepo.openSeason). */
/** Games switched on by configuration but closed by this process at boot (their table cannot be dealt): key → why. */
const closedAtBoot = new Map<string, string>();
export const closeRankedGame = (key: string, reason: string): void => { closedAtBoot.set(key, reason); };
export const reopenRankedGame = (key: string): void => { closedAtBoot.delete(key); };
export const isRankedAdmissionOn = (key: string): boolean => Boolean(RANKED_GAMES[key]) && (config.SEASON3_RANKED_ENABLED || config.SEASON3_RANKED_GAMES.includes(key)) && !closedAtBoot.has(key);
export const rankedGamesOn = (): string[] => Object.keys(RANKED_GAMES).filter(isRankedAdmissionOn);

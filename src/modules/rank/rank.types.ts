import type { RatedResult } from './rank.formula.js';

/** Which runtime produced a rated match (exactly one producer per contest). */
export type RatedSource = 'room' | 'grid' | 'zone' | 'auction';
export type SubjectKind = 'user' | 'guest' | 'bot';
/**
 * 'paid': in full; 'daily_limit': the day's ranked coins were used up (rank still counts); 'participation': not enough
 * of the match was played; 'forfeit': walked out; 'held': decided, waiting for the producing game's own check
 * (`pending_coins`); 'voided': that check refused them after a hold; 'refused': that check refused them outright.
 */
export type CoinRule = 'paid' | 'daily_limit' | 'participation' | 'forfeit' | 'held' | 'voided' | 'refused';

/** One admitted seat, frozen when the table formed. */
export interface AdmittedSeat {
  userId: string;
  kind: SubjectKind;
  /** The seat's Elo in this game when the table formed. */
  mmr: number;
  /** What each finishing place is worth to this seat, fixed when the table formed and applied as shown. */
  stakes?: number[];
  /** Placement games this player had behind them when the table formed. */
  placementPlayed?: number;
  /** Of those, the ones already settled: the Elo shows once these reach the placement games (others may still be playing). */
  placementSettled?: number;
  /** Below 1: this pair met again and again, the match is worth less. */
  repeat?: number;
  /** A computer seat's pinned strength (the game's own scale), and the model and governor trim it came from. */
  botSkill?: number;
  botModel?: string;
  botAdjustment?: number;
  /**
   * A per-match computer seat (not a roster bot): it has no rank of its own. The person is rated against the MMR it
   * was admitted with; nothing is written for the seat itself.
   */
  ephemeral?: boolean;
  /**
   * A seat that plays this match without a rank at stake (a guest session whose record an account already claimed, or
   * that was closed): nothing is written for it; the other seat is rated against the MMR it was admitted with.
   */
  unrated?: boolean;
}

export interface RatedAdmissionRow {
  source: RatedSource;
  match_id: string;
  game_key: string;
  season_id: number;
  ruleset: string;
  formula_version: number;
  seats: AdmittedSeat[];
  created_at: Date;
}

export interface RatedSide {
  userId: string; result: RatedResult; forfeit: boolean; points: number;
  /** Finishing place (1 = first) at a table of more than two; level seats share the better one. */
  place?: number;
  /** Turns this side had and attempted, when the game's engine reports them (for a participation rule on payouts). */
  turns?: { attempted: number; total: number } | null;
  /** At least one right answer or point (absent: judged by `points`). */
  scored?: boolean;
  /** The producing stack's own check refused this side's rewards: rated, but paid nothing for this result. */
  withhold?: boolean;
  /** That check is still open: the coins are decided now and held on the receipt until it clears (or is refused). */
  hold?: boolean;
}
/**
 * What a rated match came to. `no_contest`: nobody's rank moves (it never started, both left, the server ended it).
 * A forfeit is a loss for the side that left and a win for the other.
 */
export type RatedOutcome =
  | { kind: 'result'; cause: 'score' | 'forfeit'; sides: RatedSide[]; /** How long the match was played (start to end). */ playedMs?: number; /** How much was played in the game's own unit (rounds, legs…), where it has one. */ units?: number }
  | { kind: 'no_contest'; cause: 'no_show' | 'left_before_start' | 'both_left' | 'cancelled' | 'invalid' };

export interface GameRatingRow {
  subject_kind: SubjectKind;
  subject_id: string;
  game_key: string;
  season_id: number;
  mmr: number;
  rp: number;
  placement_played: number;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  peak_rp: number;
  last_played_at: Date | null;
}

export interface RatingChangeRow {
  source: RatedSource;
  match_id: string;
  seat_user_id: string;
  rated_user_id: string;
  subject_kind: SubjectKind;
  game_key: string;
  season_id: number;
  result: RatedResult;
  /** Finishing place at a table of more than two (null at two: `result` says it). */
  place?: number | null;
  forfeit: boolean;
  old_mmr: number;
  new_mmr: number;
  old_rp: number;
  new_rp: number;
  delta_rp: number;
  placement_game_no: number | null;
  repeat_factor: number;
  opponent_kind: SubjectKind;
  opponent_user_id: string | null;
  opponent_mmr: number;
  opponent_skill: number | null;
  coins: number;
  /** Why the coins are what they are (shown on the result screen). */
  coin_rule?: CoinRule | null;
  /** Coins a guest seat earned, held until the guest signs up (paid then, once, up to the cap). */
  held_coins: number;
  /** Coins decided at settlement and waiting for the producing game's check (`coin_rule` 'held'). */
  pending_coins?: number;
  formula_version: number;
  event_at: Date;
}

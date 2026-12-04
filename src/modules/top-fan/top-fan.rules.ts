import { canonicalGame } from '../badges/badges.games.js';

/**
 * Top Fan, the monthly honour per game. The rule is docs/season3/SIMULATION-TOP-FAN.md §0 with the owner's decisions of
 * 2026-11-30 at the end of that doc (and BACKEND-COMPLETION-PLAN.md §7 W5). Quoted:
 *
 *   1. "Fan day = a day (your Matchday day, your own time zone) on which you did enough in that game:
 *      - Replayable games (Quiz Match, Tic Tac Toe, Auction, and any game's ranked/online mode): 3 or more verified
 *        finishes of that game that day.
 *      - Once-a-day games (…): that day's live puzzle finished.
 *      - Guess the Goal (5 goals a day): all 5 of the day's goals.
 *      - A game with both (…): either rule."
 *   2. "The bar: 10 or more fan days in the calendar month. The cap: at most the top 1 % of the month's players in that
 *      game (everyone with at least one finish; at least 2 places). … Ties at the cap are broken by verified finishes
 *      (≤ 20 a day) for replayable games and by perfect/solved days for once-a-day games; a tie that remains is included."
 *   3. "Field: only games with 200+ players that month; smaller games keep counting in the background."
 *   5. "Results freeze after the late-result cut-off (the 2nd at 06:00 UTC, BUILD-PLAN §3.2)."
 *   Owner: "Every Top Fan title earned is granted (not one per player per month); the player wears one." · "No trial
 *   month: titles are awarded from the first full month." · §3.2 "A game that launches mid-month should start Top Fan
 *   on its first full month." A game starts on its recorded activation (top_fan_games.eligible_from), never inferred
 *   from its finishes: a month counts when the activation is on or before its 1st. Its competition mode (the doc's
 *   "replayable", "once-a-day" or "a game with both") is recorded with the activation, never inferred from the month's
 *   finishes: it picks the fan-day rule and the tie-break (replayable and both: capped finishes; once-a-day: solved days).
 *   §3.3: "Only reward_finishes rows with outcome counted/replay/capped (never not_eligible)" · "Results reduced by the
 *   repeat-pair rule … don't count toward the 3 finishes" · "100+ finishes a day: that day doesn't count until cleared".
 *
 * Games are the badges' canonical games (badges.games.ts, the Mastery manifest): stake games never count.
 */

export const TOP_FAN_RULE_VERSION = 1;
export const FAN_DAY_FINISHES = 3;
export const GTG_GOALS = 5;
export const FAN_DAYS_BAR = 10;
export const MIN_FIELD = 200;
export const MIN_PLACES = 2;
export const FINISHES_A_DAY_CAP = 20;
export const REVIEW_DAY_FINISHES = 100;

/** One member's verified finishes of one raw game key on one Matchday day, split by the rule each one counts under. */
export interface FanDayRow {
  userId: string;
  game: string;
  day: string;
  /** Every verified finish (repeat-reduced included). */
  all: number;
  /** Live daily puzzles (kind daily, and Buscaminas' live day recorded as kind game). */
  live: number;
  liveGood: number;
  /** Guess the Goal goals. */
  gtg: number;
  gtgGood: number;
  /** Replayable finishes (ranked/online and other games), repeat-reduced results left out. */
  play: number;
}

export interface FanStanding {
  userId: string;
  fanDays: number;
  /** Verified finishes on counted days, at most FINISHES_A_DAY_CAP a day (the replayable tie-break). */
  finishes: number;
  /** Fan days with a perfect/solved live puzzle, or all 5 goals right (the once-a-day tie-break). */
  goodDays: number;
  /** Days left out for review (REVIEW_DAY_FINISHES or more finishes). */
  heldDays: number;
  /** Competition rank: 1 + the players strictly ahead (a tie shares the place). */
  position: number;
}

/** The doc's three kinds of game (§0.1), recorded with the activation. */
export type CompetitionMode = 'replayable' | 'once_a_day' | 'both';
export const COMPETITION_MODES: readonly CompetitionMode[] = ['replayable', 'once_a_day', 'both'];
export interface Activation { eligibleFrom: string; mode: CompetitionMode }

/** not_activated: the game has no recorded activation; reported, never frozen. */
export type GroupStatus = 'awarded' | 'no_qualifier' | 'small_field' | 'partial_month' | 'not_activated';

export interface GroupStanding {
  game: string;
  status: GroupStatus;
  players: number;
  places: number;
  /** The recorded mode (null: not activated; its standings are then shown under the 'both' rule). */
  mode: CompetitionMode | null;
  qualifiers: FanStanding[];
  /** Fewest fan days among the qualifiers. */
  cutDays: number | null;
  /** The game's recorded activation (top_fan_games), null when none. */
  eligibleFrom: string | null;
  /** The best standing outside the qualifiers (for the report). */
  nextBest: FanStanding | null;
  heldDays: number;
}

export interface MonthWindow {
  month: string;
  first: string;
  last: string;
  /** Late-result cut-off: finishes recorded after it never count; the month can be run from then on. */
  cutoff: Date;
  /** The title is worn the following month: from its first instant until the next month's cut-off (UTC). */
  validFrom: Date;
  validUntil: Date;
}

const iso = (y: number, m0: number, d: number) => new Date(Date.UTC(y, m0, d)).toISOString().slice(0, 10);

export function monthWindow(month: string): MonthWindow | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) return null;
  const y = Number(m[1]);
  const m0 = Number(m[2]) - 1;
  return {
    month,
    first: iso(y, m0, 1),
    last: iso(y, m0 + 1, 0),
    cutoff: new Date(Date.UTC(y, m0 + 1, 2, 6)),
    validFrom: new Date(Date.UTC(y, m0 + 1, 1)),
    validUntil: new Date(Date.UTC(y, m0 + 2, 2, 6)),
  };
}

export const topFanScope = (game: string, month: string): string => `topfan:${game}:${month}`;

export const placesFor = (players: number): number => Math.max(MIN_PLACES, Math.ceil(players / 100));

/** A fan day under the game's mode (Guess the Goal's 5 goals count in every mode: they are its own evidence). */
function isFanDay(mode: CompetitionMode, d: { live: number; gtg: number; play: number }): boolean {
  if (d.gtg >= GTG_GOALS) return true;
  if (mode === 'once_a_day') return d.live >= 1;
  if (mode === 'replayable') return d.live + d.play >= FAN_DAY_FINISHES;
  return d.live >= 1 || d.play >= FAN_DAY_FINISHES;
}

/** The month's standings per canonical game. `activations`: each activated canonical game's date and mode. */
export function computeStandings(rows: readonly FanDayRow[], activations: ReadonlyMap<string, Activation>, window: Pick<MonthWindow, 'first'>): GroupStanding[] {
  type Day = { all: number; live: number; liveGood: number; gtg: number; gtgGood: number; play: number };
  const games = new Map<string, Map<string, Map<string, Day>>>();
  for (const r of rows) {
    const game = canonicalGame(r.game);
    if (!game) continue;
    let users = games.get(game);
    if (!users) games.set(game, (users = new Map()));
    let days = users.get(r.userId);
    if (!days) users.set(r.userId, (days = new Map()));
    const d = days.get(r.day) ?? { all: 0, live: 0, liveGood: 0, gtg: 0, gtgGood: 0, play: 0 };
    d.all += r.all;
    d.live += r.live;
    d.liveGood += r.liveGood;
    d.gtg += r.gtg;
    d.gtgGood += r.gtgGood;
    d.play += r.play;
    days.set(r.day, d);
  }

  const out: GroupStanding[] = [];
  for (const [game, users] of [...games].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const activation = activations.get(game) ?? null;
    const mode: CompetitionMode = activation?.mode ?? 'both';
    const standings: FanStanding[] = [];
    let held = 0;
    for (const [userId, days] of users) {
      const s: FanStanding = { userId, fanDays: 0, finishes: 0, goodDays: 0, heldDays: 0, position: 0 };
      for (const d of days.values()) {
        if (d.all >= REVIEW_DAY_FINISHES) {
          s.heldDays += 1;
          continue;
        }
        s.finishes += Math.min(d.live + d.gtg + d.play, FINISHES_A_DAY_CAP);
        if (!isFanDay(mode, d)) continue;
        s.fanDays += 1;
        if (d.liveGood >= 1 || d.gtgGood >= GTG_GOALS) s.goodDays += 1;
      }
      held += s.heldDays;
      standings.push(s);
    }
    // Replayable and "both" games: fan days, then capped finishes. Once-a-day games: fan days, then solved days.
    const key = (s: FanStanding) => (mode === 'once_a_day' ? [s.fanDays, s.goodDays] : [s.fanDays, s.finishes]);
    const cmp = (a: FanStanding, b: FanStanding) => {
      const ka = key(a);
      const kb = key(b);
      for (let i = 0; i < ka.length; i += 1) if (ka[i] !== kb[i]) return kb[i]! - ka[i]!;
      return 0;
    };
    standings.sort((a, b) => cmp(a, b) || (a.userId < b.userId ? -1 : 1));
    standings.forEach((s, i) => {
      s.position = i > 0 && cmp(standings[i - 1]!, s) === 0 ? standings[i - 1]!.position : i + 1;
    });
    const players = standings.length;
    const places = placesFor(players);
    let status: GroupStatus;
    let qualifiers: FanStanding[] = [];
    if (!activation) status = 'not_activated';
    else if (activation.eligibleFrom > window.first) status = 'partial_month';
    else if (players < MIN_FIELD) status = 'small_field';
    else {
      qualifiers = standings.filter((s) => s.fanDays >= FAN_DAYS_BAR && s.position <= places);
      status = qualifiers.length > 0 ? 'awarded' : 'no_qualifier';
    }
    const qualified = new Set(qualifiers.map((q) => q.userId));
    out.push({
      game, status, players, places, mode: activation?.mode ?? null, qualifiers,
      cutDays: qualifiers.length > 0 ? Math.min(...qualifiers.map((q) => q.fanDays)) : null,
      eligibleFrom: activation?.eligibleFrom ?? null,
      nextBest: standings.find((s) => !qualified.has(s.userId)) ?? null,
      heldDays: held,
    });
  }
  return out;
}

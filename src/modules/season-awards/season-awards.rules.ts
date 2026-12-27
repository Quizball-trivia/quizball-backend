import { createHash } from 'node:crypto';

/**
 * Season awards (docs/season3/SEASON2-AWARDS-BUILD-PLAN.md v2, SEASON2-AWARDS-2026-12-10.md). Pure: the job
 * (season-awards.service.ts) reads the season's activity (season-awards.sources.ts), these rules decide who gets what,
 * the job freezes it, the owner approves its digest, then it is granted and published.
 *
 * - Everyone who played: the season badge + title; 5+ days: the season frame; 20+ days: its animated version, the
 *   "Regular" title and a story (the login recap); placed in ranked Quiz Match: their final tier, stamped (no frame).
 * - Trophies: the podium (No. 1–3 of ranked Quiz Match), People's Champion, Invincible, Record Breaker, Breakthrough,
 *   Team of the Season. Cups: No. 1 of each game. Medals: one-line feats, some shared (Explorer, Ever-present).
 * - Spread: some awards skip members who already hold the podium or another spread award, so more people win.
 * - Copy rules (owner 10 Dec): only real numbers. Stories exist only for active players (20+ days).
 */

/** 2: no frame for the final tier. A run frozen under another version is neither approved nor granted. */
export const SEASON_AWARDS_RULES_VERSION = 2;
export const HOME_COUNTRY = 'GE';

export const FRAME_MIN_DAYS = 5;
export const REGULAR_MIN_DAYS = 20;
/** Old Guard counts accounts made after 1 July 2026, Georgia time (owner 2026-12-22): earlier ones include team accounts. */
export const OLD_GUARD_FROM = '2026-07-01T20:00:00.000Z';
export const INVINCIBLE_MIN_MATCHES = 200;
export const LIGHTNING_MIN_MATCHES = 200;
/** An ambassador's country needs a No. 1 who finished at least this tier (7 = Key Player). */
export const AMBASSADOR_MIN_GRADE = 7;
export const TOTS_CANDIDATES = 10;
export const RIVAL_MIN_MATCHES = 5;

export type AwardGroup = 'everyone' | 'trophy' | 'game' | 'medal';
/** Title seal by grade: 1 bronze, 2 silver, 3 gold, 4 animated (the champion). */
export type TitleGrade = 1 | 2 | 3 | 4;

export interface AwardDef {
  key: string;
  group: AwardGroup;
  /** One winner per season, award and scope (the partial unique index); false: joint winners allowed. */
  exclusive: boolean;
  title: TitleGrade | null;
  /** The earned item (store_products slug, `{n}` = the season number). */
  item?: string;
}

const a = (key: string, group: AwardGroup, exclusive: boolean, title: TitleGrade | null, item?: string): AwardDef => ({ key, group, exclusive, title, ...(item ? { item } : {}) });

export const AWARD_DEFS: readonly AwardDef[] = [
  a('member', 'everyone', false, 1),
  a('frame', 'everyone', false, null, 'avatar_frame_s{n}_member'),
  a('regular', 'everyone', false, 2, 'avatar_frame_s{n}_regular'),
  a('champion', 'trophy', true, 4, 'avatar_frame_s{n}_champion'),
  a('silver', 'trophy', true, 3),
  a('bronze', 'trophy', true, 3),
  a('peoples', 'trophy', true, 3),
  a('invincible', 'trophy', true, 3),
  a('record', 'trophy', true, 3),
  a('breakthrough', 'trophy', true, 3),
  a('tots', 'trophy', false, 3, 'avatar_frame_s{n}_tots'),
  a('cup', 'game', true, 3),
  a('ever_present', 'medal', false, 2),
  a('lightning', 'medal', true, 2),
  a('encyclopedia', 'medal', true, 2),
  a('explorer', 'medal', false, 2),
  a('daily_hero', 'medal', true, 2),
  a('all_round', 'medal', true, 2),
  a('room_king', 'medal', true, 2),
  a('night_owl', 'medal', true, 2),
  a('early_bird', 'medal', true, 2),
  a('old_guard', 'medal', true, 2),
  a('ambassador', 'medal', true, 2),
];
export const AWARD_BY_KEY = new Map(AWARD_DEFS.map((d) => [d.key, d]));
export const itemSlug = (template: string, season: number) => template.replace('{n}', String(season));

/** Spread awards, decided in this order: each skips the podium and earlier spread winners. */
export const SPREAD_ORDER = ['invincible', 'lightning', 'encyclopedia', 'record', 'breakthrough', 'daily_hero', 'night_owl', 'early_bird'] as const;

/** The games with a cup and a place in the Team of the Season, and how each is ranked. */
export type GameSource = 'qm_goals' | 'ttt_wins' | 'auction_wins' | 'daily' | 'room' | 'ggt' | 'classics';
export interface CupGame { key: string; source: GameSource; /** daily: the run table's game key; room: room_matches.game */ ref?: string }
export const CUP_GAMES: readonly CupGame[] = [
  { key: 'tic_tac_toe', source: 'ttt_wins' },
  { key: 'auction', source: 'auction_wins' },
  { key: 'tenable', source: 'daily', ref: 'tenable' },
  { key: 'football_draft', source: 'daily', ref: 'draft' },
  { key: 'played_for_both', source: 'daily', ref: 'played_for_both' },
  { key: 'minesweeper', source: 'daily', ref: 'minesweeper' },
  { key: 'what_minute', source: 'daily', ref: 'what_minute' },
  { key: 'darts_501', source: 'daily', ref: 'darts501' },
  { key: 'name_chain', source: 'daily', ref: 'name_chain' },
  { key: 'closest_wins', source: 'room', ref: 'aproximado' },
  { key: 'clues', source: 'daily', ref: 'clues' },
  { key: 'codenames', source: 'daily', ref: 'codenames' },
  { key: 'dato_falso', source: 'daily', ref: 'dato_falso' },
  { key: 'connections', source: 'daily', ref: 'connections' },
  { key: 'horserace', source: 'daily', ref: 'horserace' },
  { key: 'ultimo', source: 'daily', ref: 'ultimo' },
  { key: 'guess_the_goal', source: 'ggt' },
  { key: 'daily_classics', source: 'classics' },
];
const QUIZ_MATCH: CupGame = { key: 'quiz_match', source: 'qm_goals' };

/** Team of the Season: each place is a game (owner 10 Dec: every game, every country). */
export const TOTS_SLOTS: ReadonlyArray<{ slot: string; game: string }> = [
  { slot: 'gk', game: 'minesweeper' }, { slot: 'lb', game: 'played_for_both' }, { slot: 'cb1', game: 'tic_tac_toe' },
  { slot: 'cb2', game: 'dato_falso' }, { slot: 'rb', game: 'tenable' }, { slot: 'dm', game: 'football_draft' },
  { slot: 'cm', game: 'auction' }, { slot: 'cam', game: 'codenames' }, { slot: 'lw', game: 'darts_501' },
  { slot: 'st', game: 'quiz_match' }, { slot: 'rw', game: 'what_minute' },
  { slot: 's1', game: 'closest_wins' }, { slot: 's2', game: 'name_chain' }, { slot: 's3', game: 'clues' },
  { slot: 's4', game: 'connections' }, { slot: 's5', game: 'horserace' }, { slot: 's6', game: 'ultimo' },
  { slot: 's7', game: 'guess_the_goal' }, { slot: 'mgr', game: 'daily_classics' },
];

/* ── input (what the sources read for the season) ─────────────────────── */

export interface MemberActivity {
  userId: string;
  createdAt: string;
  country: string | null;
  /** Season day indexes played (0 = the first day), ascending, unique. */
  days: number[];
  plays: number;
  /** Plays per game (activity mode, coin games left out). */
  games: Record<string, number>;
  bigDay: { day: number; plays: number };
}
/** `archiveRank`: the archived leaderboard's place (RP, then the earlier last ranked match, then the id), from SQL. */
export interface RankedFinal { userId: string; rp: number; tier: string; grade: number; archiveRank?: number }
export interface QuizMatchStats {
  userId: string; matches: number; wins: number; rankedVsHumans: number; rankedWinsVsHumans: number; rankedMatches: number; rankedWins: number;
  goals: number; correct: number; avgMs: number | null; bestGoals: number; bestGoalsAt: string | null;
  night: number; early: number; hours: number; favHour: number | null; favDow: number | null;
}
export interface Score { userId: string; value: number; days?: number; played?: number }
export interface Rival { userId: string; rivalId: string; n: number; w: number; l: number }

export interface SeasonInput {
  season: number;
  from: string;
  to: string;
  /** Georgia days in the season (the story's calendar). */
  seasonDays: number;
  members: MemberActivity[];
  ranked: RankedFinal[];
  quizMatch: QuizMatchStats[];
  /** Per cup game key: every member's score (wins, points, completions). */
  scores: Record<string, Score[]>;
  /** Room games (room_matches.game) → wins per member, rooms with 2+ members only. */
  rooms: Record<string, Score[]>;
  rivals: Rival[];
  /** Left out of every individual award and the team (owner's list: team accounts, duplicates). */
  excluded: string[];
}

/* ── output (the frozen result) ───────────────────────────────────────── */

export interface Story {
  days: number[]; plays: number; games: number; top: Array<{ game: string; plays: number }>;
  streak: { len: number; from: number; to: number }; bigDay: { day: number; plays: number };
  topDaysPct: number; topPlaysPct: number;
  qm: { matches: number; wins: number; goals: number; correct: number; ms: number | null } | null;
  hours: number | null; favHour: number | null; favDow: number | null;
  rival: { userId: string; n: number; w: number; l: number } | null;
}
export interface Recap { userId: string; days: number; plays: number; tier: string | null; rp: number | null; story: Story | null }
export interface AwardRow { userId: string; award: string; scope: string; exclusive: boolean; params: Record<string, string | number> }
export interface TotsRow { slot: string; userId: string; game: string; gameRank: number; params: Record<string, string | number> }
export interface SeasonResult {
  season: number; rulesVersion: number; from: string; to: string; seasonDays: number;
  totals: { members: number; frame: number; regular: number; placed: number };
  recaps: Recap[]; awards: AwardRow[]; tots: TotsRow[];
}

/* ── helpers ──────────────────────────────────────────────────────────── */

/** Longest run of consecutive days. */
export function longestStreak(days: readonly number[]): { len: number; from: number; to: number } {
  let best = { len: 0, from: 0, to: 0 };
  let start = 0;
  for (let i = 0; i < days.length; i++) {
    if (i === 0 || days[i] !== days[i - 1]! + 1) start = i;
    const len = i - start + 1;
    if (len > best.len) best = { len, from: days[start]!, to: days[i]! };
  }
  return best;
}

/** Share of members strictly ahead of `value` (0 = no one ahead), in %, 1 decimal. */
export function topPct(sortedDesc: readonly number[], value: number): number {
  let lo = 0;
  let hi = sortedDesc.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedDesc[mid]! > value) lo = mid + 1;
    else hi = mid;
  }
  return sortedDesc.length ? Math.round((1000 * lo) / sortedDesc.length) / 10 : 0;
}

/** Descending by value, ties by user id (deterministic). */
const ranked = <T extends { userId: string }>(rows: readonly T[], value: (r: T) => number): T[] =>
  [...rows].sort((x, y) => value(y) - value(x) || (x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0));

/**
 * Minimum-cost assignment (Hungarian, O(n²m)) of rows to columns, rows ≤ columns. cost[i][j] = Infinity: not allowed.
 * Returns the column per row (−1 when a row cannot be filled).
 */
export function assign(cost: number[][]): number[] {
  const n = cost.length;
  const m = n ? cost[0]!.length : 0;
  if (n === 0) return [];
  const BIG = 1e9;
  const c = (i: number, j: number) => (Number.isFinite(cost[i]![j]!) ? cost[i]![j]! : BIG);
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(Infinity);
    const used = new Array<boolean>(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = c(i0 - 1, j - 1) - u[i0]! - v[j]!;
        if (cur < minv[j]!) { minv[j] = cur; way[j] = j0; }
        if (minv[j]! < delta) { delta = minv[j]!; j1 = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]!] = u[p[j]!]! + delta; v[j] = v[j]! - delta; } else minv[j] = minv[j]! - delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]!; p[j0] = p[j1]!; j0 = j1; } while (j0);
  }
  const out = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]! > 0 && c(p[j]! - 1, j - 1) < BIG) out[p[j]! - 1] = j - 1;
  return out;
}

/* ── the rules ────────────────────────────────────────────────────────── */

export function computeSeason(input: SeasonInput): SeasonResult {
  const excluded = new Set(input.excluded);
  const memberIds = new Set(input.members.map((m) => m.userId));
  const member = new Map(input.members.map((m) => [m.userId, m]));
  const rankedBy = new Map(input.ranked.map((r) => [r.userId, r]));
  const qmBy = new Map(input.quizMatch.map((q) => [q.userId, q]));
  const rivalBy = new Map(input.rivals.map((r) => [r.userId, r]));
  const daysDesc = input.members.map((m) => m.days.length).sort((x, y) => y - x);
  const playsDesc = input.members.map((m) => m.plays).sort((x, y) => y - x);

  // Recaps: every member who played; the story for active members.
  const recaps: Recap[] = [...input.members]
    .sort((x, y) => (x.userId < y.userId ? -1 : 1))
    .map((m) => {
      const r = rankedBy.get(m.userId);
      let story: Story | null = null;
      if (m.days.length >= REGULAR_MIN_DAYS) {
        const q = qmBy.get(m.userId);
        const rival = rivalBy.get(m.userId);
        story = {
          days: m.days,
          plays: m.plays,
          games: Object.keys(m.games).length,
          top: Object.entries(m.games).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 5).map(([game, plays]) => ({ game, plays })),
          streak: longestStreak(m.days),
          bigDay: m.bigDay,
          topDaysPct: topPct(daysDesc, m.days.length),
          topPlaysPct: topPct(playsDesc, m.plays),
          qm: q && q.matches > 0 ? { matches: q.matches, wins: q.wins, goals: q.goals, correct: q.correct, ms: q.avgMs } : null,
          hours: q ? q.hours : null,
          favHour: q?.favHour ?? null,
          favDow: q?.favDow ?? null,
          rival: rival && rival.n >= RIVAL_MIN_MATCHES && memberIds.has(rival.rivalId) ? { userId: rival.rivalId, n: rival.n, w: rival.w, l: rival.l } : null,
        };
      }
      return { userId: m.userId, days: m.days.length, plays: m.plays, tier: r?.tier ?? null, rp: r?.rp ?? null, story };
    });

  const awards: AwardRow[] = [];
  const give = (userId: string, award: string, params: Record<string, string | number> = {}, scope = '') => {
    awards.push({ userId, award, scope, exclusive: AWARD_BY_KEY.get(award)!.exclusive, params });
  };
  // Everyone.
  for (const m of input.members) {
    give(m.userId, 'member', { days: m.days.length });
    if (m.days.length >= FRAME_MIN_DAYS) give(m.userId, 'frame', { days: m.days.length });
    if (m.days.length >= REGULAR_MIN_DAYS) give(m.userId, 'regular', { days: m.days.length });
  }

  const eligible = (id: string) => memberIds.has(id) && !excluded.has(id);
  // The archived leaderboard's order: RP, then the earlier last ranked match (none last), then the member id.
  const podium = input.ranked.filter((r) => eligible(r.userId)).sort((x, y) =>
    y.rp - x.rp
    || (x.archiveRank ?? Number.MAX_SAFE_INTEGER) - (y.archiveRank ?? Number.MAX_SAFE_INTEGER)
    || (x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0));
  const held = new Set<string>();
  (['champion', 'silver', 'bronze'] as const).forEach((key, i) => {
    const r = podium[i];
    if (!r) return;
    const q = qmBy.get(r.userId);
    give(r.userId, key, { place: i + 1, rp: r.rp, tier: r.tier, ...(q ? { wins: q.rankedWins, matches: q.rankedMatches } : {}) });
    held.add(r.userId);
  });

  const qms = input.quizMatch.filter((q) => eligible(q.userId));
  const best = <T extends { userId: string }>(rows: readonly T[], value: (r: T) => number, skip?: Set<string>): T | undefined =>
    ranked(rows.filter((r) => !skip?.has(r.userId) && value(r) > 0), value)[0];

  const peoples = best(qms, (q) => q.rankedWinsVsHumans);
  if (peoples) give(peoples.userId, 'peoples', { wins: peoples.rankedWinsVsHumans, matches: peoples.rankedVsHumans });

  // Spread awards, in order.
  const spread = (key: (typeof SPREAD_ORDER)[number], winner: { userId: string } | undefined, params: (w: never) => Record<string, string | number>) => {
    if (!winner) return;
    give(winner.userId, key, params(winner as never));
    held.add(winner.userId);
  };
  for (const key of SPREAD_ORDER) {
    if (key === 'invincible') {
      const w = best(qms.filter((q) => q.rankedMatches >= INVINCIBLE_MIN_MATCHES), (q) => q.rankedWins / q.rankedMatches, held);
      spread(key, w, (q: QuizMatchStats) => ({ pct: Math.round((100 * q.rankedWins) / q.rankedMatches), matches: q.rankedMatches }));
    } else if (key === 'lightning') {
      // The lowest average answer time (a positive number: best() only takes positive scores, so not through it).
      const w = qms.filter((q) => !held.has(q.userId) && q.matches >= LIGHTNING_MIN_MATCHES && (q.avgMs ?? 0) > 0)
        .sort((x, y) => x.avgMs! - y.avgMs! || (x.userId < y.userId ? -1 : 1))[0];
      spread(key, w, (q: QuizMatchStats) => ({ ms: Math.round(q.avgMs!) }));
    } else if (key === 'encyclopedia') {
      spread(key, best(qms, (q) => q.correct, held), (q: QuizMatchStats) => ({ correct: q.correct }));
    } else if (key === 'record') {
      // Most goals in one match; a tie goes to whoever scored it first.
      const pool = qms.filter((q) => !held.has(q.userId) && q.bestGoals > 0);
      const top = pool.reduce((m, q) => Math.max(m, q.bestGoals), 0);
      const w = pool.filter((q) => q.bestGoals === top).sort((x, y) => (x.bestGoalsAt ?? '').localeCompare(y.bestGoalsAt ?? '') || (x.userId < y.userId ? -1 : 1))[0];
      spread(key, w, (q: QuizMatchStats) => ({ goals: q.bestGoals }));
    } else if (key === 'breakthrough') {
      const joined = podium.filter((r) => (member.get(r.userId)?.createdAt ?? '') >= input.from);
      const w = joined.find((r) => !held.has(r.userId));
      spread(key, w, (r: RankedFinal) => ({ joined: member.get(r.userId)!.createdAt.slice(0, 10), rank: podium.indexOf(r) + 1, tier: r.tier }));
    } else if (key === 'daily_hero') {
      // Days of daily games finished (ranked runs, one per game a day) + classic dailies completed.
      const runs = new Map<string, number>();
      for (const g of CUP_GAMES) {
        if (g.source !== 'daily' && g.source !== 'classics') continue;
        for (const sc of input.scores[g.key] ?? []) runs.set(sc.userId, (runs.get(sc.userId) ?? 0) + (g.source === 'daily' ? sc.days ?? 0 : sc.value));
      }
      for (const sc of input.scores.daily_grid ?? []) runs.set(sc.userId, (runs.get(sc.userId) ?? 0) + (sc.days ?? 0));
      const pool = [...runs.entries()].filter(([id]) => eligible(id)).map(([userId, n]) => ({ userId, n }));
      spread(key, best(pool, (x) => x.n, held), (x: { userId: string; n: number }) => ({ runs: x.n }));
    } else if (key === 'night_owl') {
      spread(key, best(qms, (q) => q.night, held), (q: QuizMatchStats) => ({ matches: q.night }));
    } else if (key === 'early_bird') {
      spread(key, best(qms, (q) => q.early, held), (q: QuizMatchStats) => ({ matches: q.early }));
    }
  }

  // Joint medals.
  const active = input.members.filter((m) => eligible(m.userId));
  for (const m of active) if (m.days.length === input.seasonDays) give(m.userId, 'ever_present', { days: m.days.length });
  const mostGames = active.reduce((m, a) => Math.max(m, Object.keys(a.games).length), 0);
  if (mostGames > 0) for (const m of active) if (Object.keys(m.games).length === mostGames) give(m.userId, 'explorer', { games: mostGames });

  // Old Guard: the oldest account among the season's regulars.
  const old = [...active].filter((m) => m.days.length >= REGULAR_MIN_DAYS && m.createdAt >= OLD_GUARD_FROM).sort((x, y) => x.createdAt.localeCompare(y.createdAt) || (x.userId < y.userId ? -1 : 1))[0];
  if (old) give(old.userId, 'old_guard', { since: old.createdAt.slice(0, 7) });

  // Cups and the per-game standings (the team picks from them).
  const standings = new Map<string, Score[]>();
  const qmGoals: Score[] = qms.map((q) => ({ userId: q.userId, value: q.goals }));
  standings.set(QUIZ_MATCH.key, ranked(qmGoals.filter((s) => s.value > 0), (s) => s.value));
  for (const g of CUP_GAMES) {
    const rows = (g.source === 'room' ? input.rooms[g.ref!] : input.scores[g.key]) ?? [];
    const table = ranked(rows.filter((s) => eligible(s.userId) && s.value > 0), (s) => s.value);
    standings.set(g.key, table);
    const w = table[0];
    if (w) give(w.userId, 'cup', { value: w.value, ...(w.days !== undefined ? { days: w.days } : {}), ...(w.played !== undefined ? { played: w.played } : {}) }, g.key);
  }

  // All-Rounder: top 3 in the most daily games. Room King: No. 1 of the most room games (2+ to count).
  const top3 = new Map<string, number>();
  for (const g of CUP_GAMES.filter((x) => x.source === 'daily')) for (const s of standings.get(g.key)!.slice(0, 3)) top3.set(s.userId, (top3.get(s.userId) ?? 0) + 1);
  const allRound = [...top3.entries()].filter(([, n]) => n >= 2).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0];
  if (allRound) give(allRound[0], 'all_round', { games: allRound[1] });
  const roomFirsts = new Map<string, number>();
  for (const rows of Object.values(input.rooms)) {
    const w = ranked(rows.filter((s) => eligible(s.userId) && s.value > 0), (s) => s.value)[0];
    if (w) roomFirsts.set(w.userId, (roomFirsts.get(w.userId) ?? 0) + 1);
  }
  const king = [...roomFirsts.entries()].filter(([, n]) => n >= 2).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0];
  if (king) give(king[0], 'room_king', { games: king[1] });

  // Ambassadors: each country's No. 1 of ranked Quiz Match, outside the home country, at Key Player or above.
  const byCountry = new Map<string, RankedFinal>();
  for (const r of podium) {
    const c = member.get(r.userId)?.country;
    if (!c || c === HOME_COUNTRY || byCountry.has(c)) continue;
    byCountry.set(c, r);
  }
  for (const [country, r] of [...byCountry.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    if (r.grade >= AMBASSADOR_MIN_GRADE) give(r.userId, 'ambassador', { country, rp: r.rp }, country);
  }

  // Team of the Season: each place from its game's top 10, every place filled together, no one twice.
  const candidates = TOTS_SLOTS.map((s) => standings.get(s.game)!.slice(0, TOTS_CANDIDATES));
  const people = [...new Set(candidates.flat().map((s) => s.userId))].sort();
  const col = new Map(people.map((id, i) => [id, i]));
  // Padded with empty columns: with fewer candidates than places, the places left over stay empty.
  const width = Math.max(people.length, TOTS_SLOTS.length);
  const cost = candidates.map((list) => {
    const row = new Array<number>(width).fill(Infinity);
    list.forEach((s, rank) => { row[col.get(s.userId)!] = rank; });
    return row;
  });
  const tots: TotsRow[] = [];
  {
    assign(cost).forEach((j, i) => {
      if (j < 0 || j >= people.length) return;
      const userId = people[j]!;
      const s = candidates[i]!.find((x) => x.userId === userId)!;
      const gameRank = candidates[i]!.indexOf(s) + 1;
      tots.push({ slot: TOTS_SLOTS[i]!.slot, userId, game: TOTS_SLOTS[i]!.game, gameRank, params: { value: s.value, ...(s.days !== undefined ? { days: s.days } : {}), ...(s.played !== undefined ? { played: s.played } : {}) } });
      give(userId, 'tots', { slot: TOTS_SLOTS[i]!.slot, game: TOTS_SLOTS[i]!.game, rank: gameRank });
    });
  }

  return {
    season: input.season,
    rulesVersion: SEASON_AWARDS_RULES_VERSION,
    from: input.from,
    to: input.to,
    seasonDays: input.seasonDays,
    totals: {
      members: input.members.length,
      frame: input.members.filter((m) => m.days.length >= FRAME_MIN_DAYS).length,
      regular: input.members.filter((m) => m.days.length >= REGULAR_MIN_DAYS).length,
      placed: input.ranked.filter((r) => memberIds.has(r.userId)).length,
    },
    recaps,
    awards: awards.sort((x, y) => (x.award < y.award ? -1 : x.award > y.award ? 1 : x.scope < y.scope ? -1 : x.scope > y.scope ? 1 : x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0)),
    tots,
  };
}

/** Canonical JSON (sorted keys) → sha256: the digest the owner approves. */
export function digestOf(result: SeasonResult): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
    return v;
  };
  return createHash('sha256').update(JSON.stringify(canon(result))).digest('hex');
}

/** The badge scope of an award's title: 'award:S2:champion', 'award:S2:cup:tenable', 'award:S2:ambassador:AR'. */
export const titleScope = (season: number, award: string, scope: string) => `award:S${season}:${award}${scope ? `:${scope}` : ''}`;
export const parseTitleScope = (s: string): { season: string; award: string; scope?: string } | null => {
  const m = /^award:S(\d+):([a-z][a-z0-9_]*)(?::([A-Za-z0-9_]+))?$/.exec(s);
  return m ? { season: m[1]!, award: m[2]!, ...(m[3] ? { scope: m[3] } : {}) } : null;
};

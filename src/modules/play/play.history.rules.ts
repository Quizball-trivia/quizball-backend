import { fromRankScore } from '../darts501/darts501.rules.js';
import { byNewGame } from '../games/new-games.js';
import { fromScore as draftFromScore } from '../draft/draft.run.js';

/**
 * A member's record in one game, for the game's Season 3 page ("Your record"): solo runs, online matches (the queue)
 * and friend matches (rooms, duels), each summed up, with the latest plays. Pure: the repo reads the rows.
 */

export type HistoryMode = 'solo' | 'online' | 'friends';
export type StatKey = 'lives' | 'darts' | 'secs' | 'exact' | 'longest' | 'rights' | 'perfects' | 'solved' | 'answers' | 'picks' | 'misses' | 'wins';

/** One finished solo run as the player sees it. `value` is the game's score (higher is better); null when it has none. */
export interface SoloResult {
  value: number | null;
  /** The most `value` can be (10 pairs, 9 cells), when the game has one. */
  max: number | null;
  /** The game's second number (lives left, darts thrown…), see `stat` on the game. */
  stat: number | null;
  /** Whether the run reached the game's goal (checkout, all groups, a won race), when the game has one. */
  success: boolean | null;
}

export interface RunSource {
  table: string;
  /** The second column the run table keeps next to `score`. */
  column: string;
  /** Where a run that leaves that column empty keeps it: Draft's free runs, in the finished season of their state. */
  fromState?: 'draftSeason';
}

export interface HistoryGame {
  runs: readonly RunSource[];
  /** `stat` is null when the run has none (a Draft free run whose state lost its season). */
  decode: (score: number, stat: number | null) => SoloResult;
  /** Which second number the page shows, and which way is better (it is summed over successful runs only when the game has success). */
  stat: { key: StatKey; better: 'high' | 'low' } | null;
  rooms: readonly string[];
  duels: readonly string[];
  /** Legacy match table games (Tic Tac Toe, Auction, Quiz Match). */
  legacy: 'football_grid' | 'auction' | 'quiz_match' | null;
  /** A classic Daily Challenge's type: its solo record is the member's daily completions. */
  daily?: string;
  /** False when a room's standings points are not the match score (Draft ranks friends by their seasons' points). */
  roomScore?: false;
  /** Seats placed first together are one side's win (Codenames teams), not a shared first. */
  teams?: true;
  /** A room's round wins are penalty goals: part of the score shown (Quiz Match's shootout). */
  penalties?: true;
  guessTheGoal?: true;
}

const plain = (max: number | null = null) => (score: number, stat: number | null): SoloResult => ({ value: score, max, stat, success: max === null ? null : score >= max });
const game = (g: Partial<HistoryGame> & Pick<HistoryGame, 'decode'>): HistoryGame => ({ runs: [], stat: null, rooms: [], duels: [], legacy: null, ...g });
const run = (table: string, column: string, fromState?: RunSource['fromState']): RunSource => ({ table, column, ...(fromState ? { fromState } : {}) });

/**
 * The games with a record, by the web's card slug (play.games.ts). Quiz Match (the Rank page), the classic Daily
 * Challenges and the coin games have none here.
 */
export const HISTORY_GAMES: Readonly<Record<string, HistoryGame>> = {
  tenable: game({ runs: [run('tenable_runs', 'lives')], decode: plain(10), stat: { key: 'lives', better: 'high' }, rooms: ['tenable'] }),
  'shared-player': game({ runs: [run('shared_player_runs', 'speed')], decode: (score) => ({ value: score, max: 10, stat: null, success: score >= 10 }), rooms: ['shared_player'] }),
  'football-draft': game({
    runs: [run('draft_runs_budget', 'record'), run('draft_runs_classic', 'record'), run('draft_runs_knowledge', 'record'), run('draft_free_runs', 'record', 'draftSeason')],
    decode: (score, stat) => {
      const s = draftFromScore(score, stat ?? 0);
      return { value: s.points, max: null, stat: stat === null ? null : s.w, success: null };
    },
    stat: { key: 'wins', better: 'high' },
    rooms: ['draft'],
    roomScore: false,
  }),
  'football-darts-501': game({
    runs: [run('darts501_runs', 'darts')],
    // Points scored off 501; a checkout is the goal, in as few darts as possible.
    decode: (score, darts) => {
      const r = fromRankScore(score, darts ?? 0);
      return { value: r.checkedOut ? 501 : 501 - r.remaining, max: 501, stat: darts, success: r.checkedOut };
    },
    stat: { key: 'darts', better: 'low' },
    rooms: ['darts501'],
  }),
  'conexiones-futboleras': game({
    runs: [run('conexiones_runs', 'secs')],
    // The game's points: groups found, plus the mistakes left over when all four were (4 + 4 at most).
    decode: (score, secs) => ({ value: score, max: 8, stat: secs, success: score >= 4 }),
    stat: { key: 'secs', better: 'low' },
    rooms: ['conexiones'],
  }),
  minuto: game({ runs: [run('minuto_runs', 'exact')], decode: plain(), stat: { key: 'exact', better: 'high' }, rooms: ['minuto'], duels: ['minuto'] }),
  'name-chain': game({ runs: [run('name_chain_runs', 'longest')], decode: plain(), stat: { key: 'longest', better: 'high' }, rooms: ['name_chain'] }),
  'football-horserace': game({
    runs: [run('football_race_runs', 'picks')],
    // A won race scores 1000 − picks; anything else ranks by position.
    decode: (score, picks) => ({ value: null, max: null, stat: picks, success: picks !== null && score === 1000 - picks }),
    stat: { key: 'picks', better: 'low' },
    rooms: ['football_race'],
  }),
  'dato-falso-futbolero': game({ runs: [run('dato_falso_runs', 'rights')], decode: plain(), stat: { key: 'rights', better: 'high' }, rooms: ['dato_falso'] }),
  buscaminas: game({ runs: [run('buscaminas_runs', 'perfects')], decode: plain(), stat: { key: 'perfects', better: 'high' }, rooms: ['buscaminas'], duels: ['buscaminas'] }),
  pistas: game({ runs: [run('pistas_runs', 'solved')], decode: plain(), stat: { key: 'solved', better: 'high' }, rooms: ['pistas'], duels: ['pistas'] }),
  ultimo: game({ runs: [run('ultimo_runs', 'answers')], decode: plain(), stat: { key: 'answers', better: 'high' }, rooms: ['ultimo'], duels: ['ultimo'] }),
  'football-codenames': game({
    runs: [run('codenames_runs', 'misses')],
    // Agents found × 100, then the misses' tie-break.
    decode: (score, misses) => ({ value: Math.floor(score / 100), max: null, stat: misses, success: null }),
    stat: { key: 'misses', better: 'low' },
    rooms: ['codenames'],
    teams: true,
  }),
  'mini-football-grid': game({ runs: [run('grid_daily_runs', 'speed')], decode: (score) => ({ value: score, max: 9, stat: null, success: score >= 9 }), legacy: 'football_grid' }),
  auction: game({ decode: plain(), legacy: 'auction' }),
  'mini-guess-the-goal': game({ decode: (points, correct) => ({ value: points, max: null, stat: null, success: correct === 1 }), guessTheGoal: true }),
  // Quiz Match: the Ranked 2.0 rooms and the legacy match table (ranked = online, friendly and party quiz = friends).
  match: game({ decode: plain(), rooms: ['zone_match'], legacy: 'quiz_match', penalties: true }),
  // The classic Daily Challenges: today's daily as solo, and the 1v1 rooms some of them have (online + friends).
  'daily-statSniper': game({ decode: plain(), daily: 'statSniper', rooms: ['aproximado'] }),
  'daily-countdown': game({ decode: plain(), daily: 'countdown', rooms: ['countdown'] }),
  'daily-careerPath': game({ decode: plain(), daily: 'careerPath', rooms: ['career_path'] }),
  'daily-moneyDrop': game({ decode: plain(), daily: 'moneyDrop' }),
  // Football Treble: the online table and friend rooms (the game against the computer keeps no record).
  'football-treble': game({ decode: plain(), rooms: ['football_treble'] }),
  'daily-cardDetective': game({ decode: plain(), daily: 'cardDetective' }),
  'daily-passChain': game({ decode: plain(), daily: 'passChain' }),
  'lab-missing-xi': game({ decode: plain(), daily: 'missingXi' }),
  'sky-shot': game({ runs: [run('sky_shot_runs', 'speed')], decode: (score) => ({ value: score, max: null, stat: null, success: null }) }),
  ...byNewGame((g) => game({ runs: [run(g.runs, 'secs')], decode: plain(g.best), stat: { key: 'secs', better: 'low' } })),
};

/**
 * The ways to play this game has a record of (the page offers no tab it can never fill). `hasQueue`: whether a room
 * game has an online queue (Codenames has none).
 */
export function supportedModes(g: HistoryGame, hasQueue: (room: string) => boolean): HistoryMode[] {
  const modes: HistoryMode[] = [];
  if (g.runs.length > 0 || g.guessTheGoal || g.daily) modes.push('solo');
  if (g.rooms.some(hasQueue) || g.legacy) modes.push('online');
  if (g.rooms.length > 0 || g.duels.length > 0 || g.legacy) modes.push('friends');
  return modes;
}

export const historyGame = (slug: string): HistoryGame | null => (Object.hasOwn(HISTORY_GAMES, slug) ? HISTORY_GAMES[slug]! : null);

// ── Rows the repo reads ──────────────────────────────────────────────────────────────────────────────────────────────

export interface SoloRow { at: Date; day: string | null; score: number; stat: number | null }

export interface VersusRow {
  id: string;
  mode: 'online' | 'friends';
  at: Date;
  outcome: 'win' | 'loss' | 'draw' | null;
  walkedOut: boolean;
  place: number | null;
  seats: number;
  points: number | null;
  /** The other side of a 1v1 (rivals); null in bigger rooms. */
  opponentId: string | null;
}

export interface HistoryPlayer {
  id: string | null;
  /** Null for a player with no name (an Auction bot) or a deleted account (`deleted`): the page names them. */
  name: string | null;
  deleted: boolean;
  avatarUrl: string | null;
  avatarCustomization: unknown;
  points: number | null;
  place: number | null;
}

// ── What the page gets ───────────────────────────────────────────────────────────────────────────────────────────────

export interface SoloEntry extends SoloResult { at: string; day: string | null }

export interface SoloSummary {
  plays: number;
  average: number | null;
  best: number | null;
  max: number | null;
  /** Runs that reached the goal, for games with one. */
  successes: number | null;
  /** The best second number (over successful runs only, for games with success). */
  bestStat: number | null;
  /** The last ten scores, oldest first. */
  last: Array<number | null>;
  /** Average of the last five scores minus the five before (null until ten with a score). */
  trend: number | null;
}

export type Letter = 'W' | 'D' | 'L';

export interface VersusSummary {
  plays: number;
  wins: number;
  draws: number;
  losses: number;
  /** Wins over plays with a result. */
  winRate: number | null;
  currentStreak: number;
  bestStreak: number;
  /** The last ten results, oldest first (null: no result, e.g. a cancelled room). */
  last: Array<Letter | null>;
}

export interface VersusEntry {
  id: string;
  at: string;
  outcome: 'win' | 'loss' | 'draw' | null;
  walkedOut: boolean;
  place: number | null;
  seats: number;
  points: number | null;
  opponents: HistoryPlayer[];
}

export interface Rival { player: HistoryPlayer; wins: number; draws: number; losses: number }

export interface GameHistory {
  game: string;
  /** The ways to play this game keeps a record of. */
  supports: HistoryMode[];
  /** The ways the member has played it. */
  modes: HistoryMode[];
  stat: HistoryGame['stat'];
  solo: (SoloSummary & { recent: SoloEntry[] }) | null;
  online: (VersusSummary & { recent: VersusEntry[] }) | null;
  friends: (VersusSummary & { recent: VersusEntry[]; rival: Rival | null }) | null;
  /** Modes counted over their latest ROW_LIMIT plays only (older ones were not read). */
  capped: HistoryMode[];
}

export const ROW_LIMIT = 500;
export const RECENT = 20;
const LAST = 10;

const round1 = (n: number) => Math.round(n * 10) / 10;
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/** `rows` newest first. */
export function soloSummary(g: HistoryGame, rows: readonly SoloRow[]): (SoloSummary & { recent: SoloEntry[] }) | null {
  if (rows.length === 0) return null;
  const entries: SoloEntry[] = rows.map((r) => ({ at: r.at.toISOString(), day: r.day, ...g.decode(r.score, r.stat) }));
  const values = entries.flatMap((e) => (e.value === null ? [] : [e.value]));
  const hasSuccess = entries.some((e) => e.success !== null);
  const counted = hasSuccess ? entries.filter((e) => e.success) : entries;
  const stats = g.stat ? counted.flatMap((e) => (e.stat === null ? [] : [e.stat])) : [];
  const valued = entries.filter((e) => e.value !== null).map((e) => e.value!);
  return {
    plays: entries.length,
    average: values.length ? round1(mean(values)) : null,
    best: values.length ? Math.max(...values) : null,
    max: entries[0]!.max,
    successes: hasSuccess ? entries.filter((e) => e.success).length : null,
    bestStat: stats.length ? (g.stat!.better === 'low' ? Math.min(...stats) : Math.max(...stats)) : null,
    last: entries.slice(0, LAST).map((e) => e.value).reverse(),
    trend: valued.length >= LAST ? round1(mean(valued.slice(0, 5)) - mean(valued.slice(5, 10))) : null,
    recent: entries.slice(0, RECENT),
  };
}

const letter = (o: VersusRow['outcome']): Letter | null => (o === 'win' ? 'W' : o === 'draw' ? 'D' : o === 'loss' ? 'L' : null);

/** `rows` newest first. */
export function versusSummary(rows: readonly VersusRow[]): VersusSummary | null {
  if (rows.length === 0) return null;
  let wins = 0, draws = 0, losses = 0, best = 0, run = 0;
  for (const r of [...rows].reverse()) {
    if (r.outcome === 'win') { wins += 1; run += 1; best = Math.max(best, run); continue; }
    if (r.outcome === 'draw') draws += 1;
    if (r.outcome === 'loss') losses += 1;
    if (r.outcome !== null) run = 0;
  }
  const decided = wins + draws + losses;
  let current = 0;
  for (const r of rows) {
    if (r.outcome === null) continue;
    if (r.outcome !== 'win') break;
    current += 1;
  }
  return {
    plays: rows.length,
    wins,
    draws,
    losses,
    winRate: decided ? Math.round((wins / decided) * 100) : null,
    currentStreak: current,
    bestStreak: best,
    last: rows.slice(0, LAST).map((r) => letter(r.outcome)).reverse(),
  };
}

/** The friend most played 1v1 (at least two games), with the member's record against them. */
export function topRival(rows: readonly VersusRow[]): { opponentId: string; wins: number; draws: number; losses: number } | null {
  const by = new Map<string, { opponentId: string; games: number; wins: number; draws: number; losses: number; lastAt: number }>();
  for (const r of rows) {
    if (!r.opponentId || r.seats !== 2 || r.outcome === null) continue;
    const h = by.get(r.opponentId) ?? { opponentId: r.opponentId, games: 0, wins: 0, draws: 0, losses: 0, lastAt: r.at.getTime() };
    h.games += 1;
    if (r.outcome === 'win') h.wins += 1;
    else if (r.outcome === 'draw') h.draws += 1;
    else h.losses += 1;
    h.lastAt = Math.max(h.lastAt, r.at.getTime());
    by.set(r.opponentId, h);
  }
  const top = [...by.values()].filter((h) => h.games >= 2).sort((a, b) => b.games - a.games || b.lastAt - a.lastAt)[0];
  return top ? { opponentId: top.opponentId, wins: top.wins, draws: top.draws, losses: top.losses } : null;
}

export const versusEntry = (r: VersusRow, opponents: HistoryPlayer[]): VersusEntry => ({
  id: r.id, at: r.at.toISOString(), outcome: r.outcome, walkedOut: r.walkedOut, place: r.place, seats: r.seats, points: r.points, opponents,
});

// ── Room matches ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A room match as stored: its settled standings, and the rated outcome a queue match has (rank layer). */
export interface RoomRaw {
  id: string;
  mode: 'online' | 'friends';
  at: Date;
  status: string;
  standings: unknown;
  rated: unknown;
  seatPlace: number | null;
  seatPoints: number | null;
  seatCount: number;
  /** Seats placed first, from the seats (for a room that wrote no standings). */
  seatFirsts: number;
  /** Whether the engine says this seat quit while the match was still open; null when it does not say. */
  quit: boolean | null;
}

interface RatedSide { userId: string; result: 'win' | 'loss' | 'draw'; forfeit?: boolean; points?: number }
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^-?[0-9]+$/.test(v) ? Number(v) : null);

/**
 * One room match from the member's side, or null when it was no contest.
 *
 * - A rated match (the queue) reads its rated outcome, as the rank does: a forfeit is a loss for the side that quit
 *   while the match was open (also in a match cancelled after it started), and no contest is no play.
 * - Otherwise a completed room's standings decide: a lone first place is a win, a first place shared is a draw (in a
 *   team game the winning team's seats share first: a draw only when every seat is first). Leaving after the result was settled keeps the
 *   place: a seat is marked as having left when the engine says it forfeited while the match was open (an idle seat that
 *   never left too), or, for an engine that does not say, when it left and did not win.
 */
/** `seatUser`: the member's seat's user id (their own, or a guest id whose ranked matches they claimed at sign-up). */
export function roomRow(raw: RoomRaw, seatUser: string, g: Pick<HistoryGame, 'teams' | 'penalties'> = {}): VersusRow | null {
  const own = seatUser.toLowerCase();
  const isMe = (v: unknown) => typeof v === 'string' && v.toLowerCase() === own;
  const rows = Array.isArray(raw.standings) ? (raw.standings as Array<Record<string, unknown>>) : [];
  const mine = rows.find((r) => isMe(r.userId));
  const withPens = (points: number | null) => (g.penalties && points !== null ? points + (int(mine?.roundWins) ?? 0) : points);
  const rated = raw.rated as { kind?: unknown; sides?: unknown } | null;
  if (rated && typeof rated === 'object') {
    if (rated.kind !== 'result' || !Array.isArray(rated.sides)) return null;
    const sides = rated.sides as RatedSide[];
    const me = sides.find((side) => isMe(side.userId));
    if (!me || !['win', 'loss', 'draw'].includes(me.result)) return null;
    const other = sides.find((side) => side !== me);
    return {
      id: raw.id, mode: raw.mode, at: raw.at, outcome: me.result, walkedOut: me.forfeit === true,
      place: me.result === 'loss' ? 2 : 1, seats: 2, points: withPens(int(me.points)), opponentId: typeof other?.userId === 'string' ? other.userId.toLowerCase() : null,
    };
  }
  if (raw.status !== 'completed') return null;
  const seats = rows.length > 0 ? rows.length : raw.seatCount;
  const place = int(mine?.place) ?? raw.seatPlace;
  const firsts = rows.length > 0 ? rows.filter((r) => int(r.place) === 1).length : raw.seatFirsts;
  const outcome: VersusRow['outcome'] = place === null || seats < 2 ? null
    : place !== 1 ? 'loss'
    : (g.teams ? firsts === seats : firsts > 1) ? 'draw' : 'win';
  const others = rows.filter((r) => r !== mine);
  return {
    id: raw.id, mode: raw.mode, at: raw.at, outcome, walkedOut: raw.quit ?? (mine?.withdrawn === true && (place !== 1 || g.teams === true)),
    place, seats, points: withPens(int(mine?.points) ?? raw.seatPoints),
    opponentId: seats === 2 && others.length === 1 && typeof others[0]!.userId === 'string' ? (others[0]!.userId as string).toLowerCase() : null,
  };
}

export interface SourceRead { mode: HistoryMode; rows: VersusRow[]; full: boolean }

/**
 * The plays of every source, newest first, at most ROW_LIMIT per way to play. Each source gave its own newest
 * ROW_LIMIT, so the newest ROW_LIMIT of their merge is exact; a way to play past that is capped.
 */
export function mergeSources(reads: readonly SourceRead[]): { rows: VersusRow[]; capped: HistoryMode[] } {
  const capped: HistoryMode[] = [];
  const rows: VersusRow[] = [];
  for (const mode of ['online', 'friends'] as const) {
    const mine = reads.filter((r) => r.mode === mode);
    const merged = mine.flatMap((r) => r.rows)
      .map((r) => ({ ...r, place: r.place ?? null, points: r.points ?? null, seats: Number(r.seats) }))
      .sort((a, b) => b.at.getTime() - a.at.getTime());
    if (merged.length > ROW_LIMIT || mine.some((r) => r.full)) capped.push(mode);
    rows.push(...merged.slice(0, ROW_LIMIT));
  }
  return { rows: rows.sort((a, b) => b.at.getTime() - a.at.getTime()), capped };
}

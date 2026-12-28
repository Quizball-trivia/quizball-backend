import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { indexDay, isReservedDay } from '../grid-daily/grid-daily.content.js';
import { releaseDay } from '../grid-daily/grid-daily.days.js';
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { DEALS_CHECKED_BOARDS_ONLY } from './football-grid-dealing.js';
import { footballGridJudge } from './football-grid-judge.service.js';
import { footballGridHqRepo, type HqGridBoardRow, type HqGridCriterion } from './football-grid-hq.repo.js';
import { labelGaps, playerNameGaps } from './football-grid.languages.js';
import { IMPLIED_MIN_MEMBERS, IMPLIED_SHARE, impliedSquares } from './football-grid-implied-squares.js';

/** Tic Tac Toe in HQ: which boards players meet, what is in every square, what was refused, and why. */

export type HqBoardState = 'live' | 'daily' | 'pointless' | 'unanswerable' | 'off';
export interface HqBoard {
  id: string; releaseId: string; theme: string; difficulty: string; state: HqBoardState; inPool: boolean;
  /** The active answers can judge it: its names can be shown and tried. */
  judged: boolean;
  rows: string[]; columns: string[]; cells: number[]; pointless: number[]; offReason: string | null;
  /** Why the active answers do not deal it, in plain words; empty when they do. */
  blockedWhy: string[];
}
interface Loaded {
  versionId: string; activatedAt: string | null; players: number;
  /** Footballers without a name in a language, the languages named. */
  unnamed: Array<{ player: string; missing: string[] }>;
  today: string;
  boards: HqBoard[]; /** A board's state when no switch holds it. */ unswitched: Map<string, HqBoardState>; criteria: Map<string, HqGridCriterion>; labelOf: Map<string, string>; bindingsOf: Map<string, { rows: string[]; columns: string[] }>;
}

const REFUSAL_DAYS = 3;
const NIGHTS_SHOWN = 30;
const RUNS_SHOWN = 40;
const LIVE_CHECK_DAYS = 7;
const UNNAMED_SHOWN = 500;
/** The nightly update runs every morning: past this it did not run. */
const NIGHT_LATE_MS = 36 * 60 * 60_000;
const contentCache = ttlCache<string, Loaded>(60_000);
const activityCache = ttlCache<string, unknown>(15 * 60_000);
/** A version never changes once sealed, so its own disagreements are worked out once. */
const makeupCache = ttlCache<string, Awaited<ReturnType<typeof footballGridHqRepo.makeup>>>(24 * 60 * 60_000);
const disagreementCache = ttlCache<string, Awaited<ReturnType<typeof footballGridHqRepo.disagreements>>>(24 * 60 * 60_000);

/** What a night read, as HQ may show it: a date and two counts, nothing else. */
function nightSourcesShown(value: Record<string, unknown> | null): { footballDb?: string; typedNights?: number; freshPlayers?: number } | null {
  if (!value) return null;
  const out: { footballDb?: string; typedNights?: number; freshPlayers?: number } = {};
  if (typeof value.footballDb === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.footballDb)) out.footballDb = value.footballDb;
  for (const key of ['typedNights', 'freshPlayers'] as const) if (Number.isSafeInteger(value[key]) && (value[key] as number) >= 0) out[key] = value[key] as number;
  return Object.keys(out).length > 0 ? out : null;
}

export function boardState(board: Pick<HqGridBoardRow, 'status' | 'metrics'> & { daily?: boolean }, off: boolean): HqBoardState {
  if (off) return 'off';
  if (board.status !== 'certified') return 'unanswerable';
  if (board.metrics?.dealable === false) return 'pointless';
  return board.daily ? 'daily' : 'live';
}

function blockedWhy(board: Pick<HqGridBoardRow, 'status' | 'metrics'>): string[] {
  if (board.status === null) return ['The answers in use were not checked against this board.'];
  if (board.status === 'unbound') return ['A row or column is not linked to the answers.'];
  if (board.status !== 'certified') return board.metrics?.errors?.length ? board.metrics.errors : ['It failed the answer check.'];
  return [];
}

async function load(today: string): Promise<Loaded> {
  const version = await footballGridHqRepo.version();
  if (!version) throw new NotFoundError('No answers are active for Tic Tac Toe');
  const [boards, criteriaRows, offRows, nameRows] = await Promise.all([
    footballGridHqRepo.boards(version.id, today), footballGridHqRepo.criteria(version.id), footballGridHqRepo.offBoards(), footballGridHqRepo.playerNames(version.id),
  ]);
  const criteria = new Map(criteriaRows.map((row) => [row.id, row]));
  const labelOf = new Map(criteriaRows.flatMap((row) => (row.definitionId ? [[row.definitionId, row.label] as const] : [])));
  const bindingsOf = new Map<string, { rows: string[]; columns: string[] }>();
  const offReason = new Map(offRows.map((row) => [row.boardId, row.reason]));
  const unswitched = new Map(boards.map((board) => [board.id, boardState(board, false)]));
  return {
    unswitched,
    versionId: version.id, activatedAt: version.activatedAt, players: version.players, criteria, today,
    unnamed: nameRows.map((row) => ({ player: row.name, missing: playerNameGaps(row.names) as string[] })).filter((row) => row.missing.length > 0),
    labelOf, bindingsOf,
    boards: boards.map((board) => {
      bindingsOf.set(board.id, { rows: board.rows, columns: board.columns });
      const view = (id: string) => {
        const row = criteria.get(id);
        return { key: row?.key ?? '', family: row?.family ?? '', members: row?.members ?? 0 };
      };
      const cells = board.metrics?.cellSizes ?? [];
      return {
        id: board.id, releaseId: board.releaseId, theme: board.theme, difficulty: board.difficulty, inPool: board.inPool, state: boardState(board, offReason.has(board.id)),
        judged: board.status === 'certified',
        rows: board.rows.map((id) => criteria.get(id)?.label ?? '?'), columns: board.columns.map((id) => criteria.get(id)?.label ?? '?'),
        cells,
        // A version sealed before the check existed carries no mark: worked out here, so the page names the square either way.
        pointless: (board.metrics?.implied ?? (cells.length === 9 ? impliedSquares(board.rows.map(view), board.columns.map(view), cells) : [])).map((square) => square.cell),
        offReason: offReason.get(board.id) ?? null,
        blockedWhy: blockedWhy(board),
      };
    }),
  };
}

/** `id`: one per row and column shown (a shared meaning, or the row itself when it has none). */
interface HqCondition { id: string; key: string; label: string; family: string; players: number | null; boards: number; missing: string[] }
/**
 * Every row and column a board players can still see uses (in play, blocked, or a coming daily day's board from a
 * replaced release), with the size of its list and the languages it lacks.
 */
function usedConditions(data: Loaded): HqCondition[] {
  const seen = new Map<string, HqCondition>();
  for (const board of data.boards) {
    const axes = data.bindingsOf.get(board.id)!;
    for (const id of [...axes.rows, ...axes.columns]) {
      const row = data.criteria.get(id);
      if (!row) continue;
      // An unbound row has no shared meaning yet: counted on its own, so its missing languages still show.
      const group = row.definitionId ?? `criterion:${id}`;
      const entry = seen.get(group);
      const missing = labelGaps(row.family, row.labels);
      if (entry) {
        entry.boards += 1;
        // The packs hold their own copy of a label: a language any of them lacks is missing.
        for (const locale of missing) if (!entry.missing.includes(locale)) entry.missing.push(locale);
      } else seen.set(group, { id: group, key: row.key, label: row.label, family: row.family, players: row.members, boards: 1, missing });
    }
  }
  return [...seen.values()].sort((a, b) => b.boards - a.boards);
}

/** Whether the daily game serves a stored day: not reserved, and a board it can read (its own check). */
const playableDay = (day: { day: string; board: unknown }) => !isReservedDay({ board: day.board }) && indexDay({ day: day.day, number: 1, contentVersion: 1, board: day.board }) !== null;

/** The last day of the unbroken run of days players get, from today: a reserved, unreadable or missing day ends it. */
export function readyUntil(today: string, days: Array<{ day: string; board: unknown }>): string | null {
  const playable = new Set(days.filter(playableDay).map((day) => day.day));
  let last: string | null = null;
  for (let at = Date.parse(`${today}T00:00:00Z`); ; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    if (!playable.has(day)) return last;
    last = day;
  }
}

/** One copy, read again when the daily game's day changes, so its boards roll over with it. */
let contentDay: string | null = null;
const content = async (today = releaseDay()): Promise<Loaded> => {
  // Cleared once when the day changes, so requests arriving together share one load.
  if (contentDay !== today) {
    contentCache.clear();
    contentDay = today;
  }
  return contentCache.get('content', () => load(today));
};
const POINTLESS_LISTED: HqBoardState[] = ['live', 'pointless', 'daily'];
/** A pointless square is listed whether or not the active answers already stop the board. */
const hasPointless = (board: HqBoard) => board.pointless.length > 0 && POINTLESS_LISTED.includes(board.state);
const find = (data: Loaded, boardId: string): HqBoard => {
  const board = data.boards.find((item) => item.id === boardId);
  if (!board) throw new NotFoundError('Board not found');
  return board;
};
/** Null when the read failed; kept as long as a result, so an open page does not start a slow read again and again. */
const activity = <T>(key: string, compute: () => Promise<T>): Promise<T | null> => activityCache.get(key, () => compute().catch((error: unknown) => {
  logger.warn({ err: error, key }, 'Tic Tac Toe HQ: a read over recent play failed');
  return null;
})) as Promise<T | null>;

export const footballGridHqService = {
  async overview(now = new Date()) {
    const today = releaseDay(now);
    const data = await content(today);
    const [days, counts] = await Promise.all([
      footballGridHqRepo.days(today), activity('counts', () => footballGridHqRepo.answerCounts(1)),
    ]);
    const packs = new Map<string, { theme: string; boards: number; live: number; daily: number; pointless: number; unanswerable: number; off: number }>();
    const pool = data.boards.filter((board) => board.inPool);
    for (const board of pool) {
      const pack = packs.get(board.theme) ?? { theme: board.theme, boards: 0, live: 0, daily: 0, pointless: 0, unanswerable: 0, off: 0 };
      pack.boards += 1;
      pack[board.state] += 1;
      packs.set(board.theme, pack);
    }
    const byId = new Map(data.boards.map((board) => [board.id, board]));
    const conditions = usedConditions(data);
    const sum = (test: (row: { outcome: string; reason: string | null }) => boolean) => (counts ?? []).filter(test).reduce((total, row) => total + row.n, 0);
    return {
      answersUpdatedAt: data.activatedAt, players: data.players,
      conditions: conditions.length,
      untranslated: { conditions: conditions.filter((row) => row.missing.length > 0).length, players: data.unnamed.length },
      packs: [...packs.values()].sort((a, b) => b.boards - a.boards),
      liveWithPointless: pool.filter((board) => board.state === 'live' && board.pointless.length > 0).length,
      withPointless: pool.filter(hasPointless).length,
      // Too slow to count: said so, never shown as nobody typing. Right or wrong only: an ambiguous name or one used
      // already is neither. A wrong name that is not one footballer outside the square (a typo near one too) is not known.
      typed: counts === null ? null : {
        accepted: sum((row) => row.outcome === 'correct'),
        known: sum((row) => row.outcome === 'wrong' && row.reason === 'recognized_not_in_cell'),
        unknown: sum((row) => row.outcome === 'wrong' && row.reason !== 'recognized_not_in_cell'),
      },
      // A day whose board is not there fails in the game: it ends the run like a missing day.
      checksEnforced: DEALS_CHECKED_BOARDS_ONLY,
      readyUntil: readyUntil(today, days.filter((day) => day.found)),
      days: days.map((day) => {
        const board = day.boardId ? byId.get(day.boardId) : undefined;
        // `found` without a state: a board of a retired release, which the daily game still plays.
        return { day: day.day, boardId: day.boardId, reserved: day.reserved, found: day.found, pointless: (board?.pointless.length ?? 0) > 0, state: board?.state ?? null };
      }),
    };
  },

  async boards(query: { theme?: string; state?: HqBoardState; pointless?: boolean; q?: string; ids?: readonly string[]; limit: number; offset: number }) {
    const data = await content();
    const words = (query.q ?? '').toLowerCase().split(' ').filter(Boolean);
    const rows = data.boards.filter((board) => {
      if (!board.inPool || (query.ids && !query.ids.includes(board.id))) return false;
      if (query.theme && board.theme !== query.theme) return false;
      if (query.state === 'pointless' ? !hasPointless(board) : query.state && board.state !== query.state) return false;
      if (query.pointless && board.pointless.length === 0) return false;
      const text = [...board.rows, ...board.columns].join(' | ').toLowerCase();
      return words.every((word) => text.includes(word)) || board.id === query.q;
    });
    return { total: rows.length, boards: rows.slice(query.offset, query.offset + query.limit) };
  },

  /** The headings of one board and how many footballers count in each square; null: it is in no pool and on no coming day. */
  async headings(boardId: string): Promise<Pick<HqBoard, 'rows' | 'columns' | 'cells'> | null> {
    const board = (await content()).boards.find((b) => b.id === boardId);
    return board ? { rows: board.rows, columns: board.columns, cells: board.cells } : null;
  },

  /** Row and column headings a board in the game or a coming day uses that lack a language. */
  async headingGaps(): Promise<Array<{ key: string; missing: string[] }>> {
    return usedConditions(await content()).filter((c) => c.missing.length > 0).map(({ key, missing }) => ({ key, missing }));
  },

  async board(boardId: string) {
    const data = await content();
    const off = await footballGridHqRepo.offBoard(boardId);
    const cached = find(data, boardId);
    // The switch as it is now, not as this server's copy last saw it: a switch through another server shows at once.
    const board: HqBoard = off !== null ? { ...cached, state: 'off', offReason: off } : { ...cached, state: data.unswitched.get(boardId) ?? cached.state, offReason: null };
    if (!board.judged) return { board, squares: [] };
    // The squares alone, not the whole name index a game loads to judge.
    const cells = await footballGridJudge.getBoardAnswers(boardId, data.versionId);
    return { board, squares: Array.from({ length: 9 }, (_, cell) => (cells?.get(cell) ?? []).map((player) => player.name)) };
  },

  /** What the game would say to a typed name in a square, and what the footballer lacks when it refuses him. */
  async test(boardId: string, cell: number, text: string) {
    const data = await content();
    if (!find(data, boardId).judged) throw new ConflictError('The active answers do not cover this board, so a name cannot be tried on it');
    const judged = await footballGridJudge.getJudgedBoard(boardId, data.versionId);
    const result = footballGridJudge.resolveTyped(judged, cell, text, []);
    // A typo near someone outside the square is a suggestion, not the player typed.
    const playerId = result.playerId ?? (result.diagnostics.reason === 'recognized_not_in_cell' && result.diagnostics.candidateCount === 1 ? result.diagnostics.candidatePlayerIds[0] : null);
    const player = playerId ? await footballGridHqRepo.playerName(data.versionId, playerId) : null;
    const axes = data.bindingsOf.get(boardId)!;
    const conditions = [axes.rows[Math.floor(cell / 3)], axes.columns[cell % 3]].map((id) => data.criteria.get(id)!);
    const held = playerId && result.outcome === 'wrong'
      ? await footballGridHqRepo.definitionsHeld(data.versionId, playerId, conditions.flatMap((condition) => condition.definitionId ?? []))
      : null;
    return {
      accepted: result.outcome === 'correct', ambiguous: result.outcome === 'ambiguous', player,
      sharedBy: result.outcome === 'wrong' ? result.diagnostics.candidateCount : 0,
      lacks: held ? conditions.filter((condition) => !condition.definitionId || !held.has(condition.definitionId)).map((condition) => condition.label) : [],
    };
  },

  /**
   * How the answers grow: the set in use (with the run that compared and switched it on, if one did), every run of an
   * update, every set with what it added to the one before, and the last nights of the nightly check.
   */
  async updates(now = Date.now()) {
    const [rows, nightRows, runRows, inUse, lastNightly] = await boundedAll([
      () => footballGridHqRepo.updates(13), () => footballGridHqRepo.nights(NIGHTS_SHOWN), () => footballGridHqRepo.runs(RUNS_SHOWN),
      () => footballGridHqRepo.inUse(), () => footballGridHqRepo.lastNightly(),
    ]);
    // Counts only leave this page: what a night read is kept to its known keys, and why a run broke is not shown.
    const nights = nightRows.map((night) => ({ ...night, note: night.status === 'failed' ? null : night.note, sources: nightSourcesShown(night.sources) }));
    const runs = runRows.map((run) => ({ ...run, note: run.status === 'failed' ? null : run.note }));
    const versions = rows.map((row, i) => {
      const older = rows[i + 1];
      const change = (key: 'players' | 'facts' | 'names') => (row[key] !== null && older?.[key] != null ? row[key] - older[key] : null);
      return { ...row, added: older ? { players: change('players'), facts: change('facts'), names: change('names') } : null };
    });
    const [switchedOnBy, makeup, liveChecks] = inUse
      ? await boundedAll([
        () => footballGridHqRepo.switchedOnBy(inUse.label),
        () => activity(`makeup:${inUse.id}`, () => makeupCache.get(inUse.id, () => footballGridHqRepo.makeup(inUse.id))),
        () => activity(`live:${LIVE_CHECK_DAYS}`, () => footballGridHqRepo.liveChecks(LIVE_CHECK_DAYS)),
      ])
      : [null, null, await activity(`live:${LIVE_CHECK_DAYS}`, () => footballGridHqRepo.liveChecks(LIVE_CHECK_DAYS))];
    return {
      inUse: inUse && { ...inUse, check: switchedOnBy, makeup },
      runs, liveChecks,
      versions: versions.slice(0, 12), nights,
      // Freshness is the nightly update's own: a big update the same day does not make a missed morning look on time.
      // No nightly run at all is not late: the nightly update does not run here (yet).
      nightly: lastNightly !== null, lastNightlyAt: lastNightly,
      late: lastNightly !== null && now - Date.parse(lastNightly) > NIGHT_LATE_MS,
    };
  },

  async conditions() {
    const data = await content();
    return { conditions: usedConditions(data), unnamed: data.unnamed.slice(0, UNNAMED_SHOWN), unnamedTotal: data.unnamed.length };
  },

  /** Refusals worth a person's look: our own data disagrees, a short name we do not know, then what is refused most. */
  async refused() {
    const data = await content();
    // One after another: three heavy reads at once is more than this page is worth.
    const rows = await activity(`refusals:${data.versionId}`, () => footballGridHqRepo.refusals(data.versionId, REFUSAL_DAYS));
    const shortNames = await activity(`short:${data.versionId}`, () => footballGridHqRepo.shortNames(data.versionId, REFUSAL_DAYS));
    const disagreements = await activity(`doubts:${data.versionId}`, () => disagreementCache.get(data.versionId, () => footballGridHqRepo.disagreements(data.versionId, IMPLIED_SHARE, IMPLIED_MIN_MEMBERS)));
    // A footballer refused for the same missing condition alongside different others: every time counts.
    const refusedOf = new Map<string, number>();
    for (const row of rows ?? []) refusedOf.set(`${row.playerId}:${row.lacksId}`, (refusedOf.get(`${row.playerId}:${row.lacksId}`) ?? 0) + row.times);
    // Unknown when the read over recent play failed: never shown as nobody hitting it.
    const doubts = disagreements && disagreements.map((row) => ({
      player: row.player, has: data.labelOf.get(row.hasId) ?? '?', lacks: data.labelOf.get(row.lacksId) ?? '?',
      refused: rows === null ? null : refusedOf.get(`${row.playerId}:${row.lacksId}`) ?? 0,
    })).sort((a, b) => (b.refused ?? 0) - (a.refused ?? 0));
    return {
      days: REFUSAL_DAYS, shortNames,
      doubts: doubts && { total: doubts.length, rows: doubts.slice(0, 500) },
      most: rows && rows.slice(0, 60).map(({ player, lacks, withLabel, times, people }) => ({ player, lacks, withLabel, times, people })),
    };
  },

  /** After a board is switched on or off. */
  forgetBoards(): void {
    contentCache.clear();
  },
};

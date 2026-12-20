import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { ttlCache } from '../hq/hq.cache.js';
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
}
interface Loaded {
  versionId: string; activatedAt: string | null; players: number;
  /** Footballers without a name in a language, the languages named. */
  unnamed: Array<{ player: string; missing: string[] }>;
  boards: HqBoard[]; criteria: Map<string, HqGridCriterion>; labelOf: Map<string, string>; bindingsOf: Map<string, { rows: string[]; columns: string[] }>;
}

const REFUSAL_DAYS = 3;
const NIGHTS_SHOWN = 30;
/** The nightly update runs every morning: past this it did not run. */
const NIGHT_LATE_MS = 36 * 60 * 60_000;
const contentCache = ttlCache<string, Loaded>(60_000);
const activityCache = ttlCache<string, unknown>(15 * 60_000);
/** A version never changes once sealed, so its own disagreements are worked out once. */
const disagreementCache = ttlCache<string, Awaited<ReturnType<typeof footballGridHqRepo.disagreements>>>(24 * 60 * 60_000);

export function boardState(board: Pick<HqGridBoardRow, 'status' | 'metrics'> & { daily?: boolean }, off: boolean): HqBoardState {
  if (off) return 'off';
  if (board.status !== 'certified') return 'unanswerable';
  if (board.metrics?.dealable === false) return 'pointless';
  return board.daily ? 'daily' : 'live';
}

async function load(): Promise<Loaded> {
  const version = await footballGridHqRepo.version();
  if (!version) throw new NotFoundError('No answers are active for Tic Tac Toe');
  const [boards, criteriaRows, offRows, nameRows] = await Promise.all([
    footballGridHqRepo.boards(version.id), footballGridHqRepo.criteria(version.id), footballGridHqRepo.offBoards(), footballGridHqRepo.playerNames(version.id),
  ]);
  const criteria = new Map(criteriaRows.map((row) => [row.id, row]));
  const labelOf = new Map(criteriaRows.flatMap((row) => (row.definitionId ? [[row.definitionId, row.label] as const] : [])));
  const bindingsOf = new Map<string, { rows: string[]; columns: string[] }>();
  const offReason = new Map(offRows.map((row) => [row.boardId, row.reason]));
  return {
    versionId: version.id, activatedAt: version.activatedAt, players: version.players, criteria,
    unnamed: nameRows.map((row) => ({ player: row.name, missing: playerNameGaps(row.names) as string[] })).filter((row) => row.missing.length > 0),
    labelOf, bindingsOf,
    boards: boards.map((board) => {
      bindingsOf.set(board.id, { rows: board.rows, columns: board.columns });
      const view = (id: string) => criteria.get(id) ?? { key: '', family: '', members: 0 };
      const cells = board.metrics?.cellSizes ?? [];
      return {
        id: board.id, releaseId: board.releaseId, theme: board.theme, difficulty: board.difficulty, inPool: board.inPool, state: boardState(board, offReason.has(board.id)),
        judged: board.status === 'certified',
        rows: board.rows.map((id) => criteria.get(id)?.label ?? '?'), columns: board.columns.map((id) => criteria.get(id)?.label ?? '?'),
        cells,
        // A version sealed before the check existed carries no mark: worked out here, so the page names the square either way.
        pointless: (board.metrics?.implied ?? (cells.length === 9 ? impliedSquares(board.rows.map(view), board.columns.map(view), cells) : [])).map((square) => square.cell),
        offReason: offReason.get(board.id) ?? null,
      };
    }),
  };
}

interface HqCondition { key: string; label: string; family: string; players: number; boards: number; missing: string[] }
/** Every row and column at least one board in play or blocked uses, with the size of its list and the languages it lacks. */
function usedConditions(data: Loaded): HqCondition[] {
  const seen = new Map<string, HqCondition>();
  for (const board of data.boards) {
    if (!board.inPool) continue;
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
      } else seen.set(group, { key: row.key, label: row.label, family: row.family, players: row.members, boards: 1, missing });
    }
  }
  return [...seen.values()].sort((a, b) => b.boards - a.boards);
}

const content = () => contentCache.get('content', load);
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
  async overview() {
    const data = await content();
    const [days, counts] = await Promise.all([
      footballGridHqRepo.days(), activity('counts', () => footballGridHqRepo.answerCounts(1)),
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
      // Too slow to count: said so, never shown as nobody typing.
      typed: counts === null ? null : {
        accepted: sum((row) => row.outcome === 'correct'),
        known: sum((row) => row.outcome === 'wrong' && row.reason === 'recognized_not_in_cell'),
        unknown: sum((row) => row.outcome === 'wrong' && row.reason === 'no_matching_alias'),
      },
      days: days.map((day) => ({ day: day.day, boardId: day.boardId, pointless: (byId.get(day.boardId)?.pointless.length ?? 0) > 0, state: byId.get(day.boardId)?.state ?? null })),
    };
  },

  async boards(query: { theme?: string; state?: HqBoardState; q?: string; limit: number; offset: number }) {
    const data = await content();
    const words = (query.q ?? '').toLowerCase().split(' ').filter(Boolean);
    const rows = data.boards.filter((board) => {
      if (!board.inPool) return false;
      if (query.theme && board.theme !== query.theme) return false;
      // A pointless square is listed whether or not the active answers already stop the board.
      if (query.state === 'pointless' ? board.pointless.length === 0 || !['live', 'pointless', 'daily'].includes(board.state) : query.state && board.state !== query.state) return false;
      const text = [...board.rows, ...board.columns].join(' | ').toLowerCase();
      return words.every((word) => text.includes(word)) || board.id === query.q;
    });
    return { total: rows.length, boards: rows.slice(query.offset, query.offset + query.limit) };
  },

  async board(boardId: string) {
    const data = await content();
    const board = find(data, boardId);
    if (!board.judged) return { board, squares: [] };
    const judged = await footballGridJudge.getJudgedBoard(boardId, data.versionId);
    return {
      board,
      squares: Array.from({ length: 9 }, (_, cell) => (judged.validPlayerIdsByCell.get(cell) ?? []).map((id) => judged.playerNamesById.get(id)?.nameEn ?? '?')),
    };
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

  /** How the answers grow: every update with what it added to the one before, and the last nights of the nightly check. */
  async updates(now = Date.now()) {
    const [rows, nights] = await Promise.all([footballGridHqRepo.updates(13), footballGridHqRepo.nights(NIGHTS_SHOWN)]);
    const versions = rows.map((row, i) => {
      const older = rows[i + 1];
      return { ...row, added: older ? { players: row.players - older.players, facts: row.facts - older.facts, names: row.names - older.names } : null };
    });
    return {
      versions: versions.slice(0, 12), nights,
      // No night at all is not late: the nightly update has not started here.
      late: nights.length > 0 && now - Date.parse(nights[0].ranAt) > NIGHT_LATE_MS,
    };
  },

  async conditions() {
    const data = await content();
    return { conditions: usedConditions(data), unnamed: data.unnamed.slice(0, 500) };
  },

  /** Refusals worth a person's look: our own data disagrees, a short name we do not know, then what is refused most. */
  async refused() {
    const data = await content();
    // One after another: three heavy reads at once is more than this page is worth.
    const rows = await activity(`refusals:${data.versionId}`, () => footballGridHqRepo.refusals(data.versionId, REFUSAL_DAYS));
    const shortNames = await activity(`short:${data.versionId}`, () => footballGridHqRepo.shortNames(data.versionId, REFUSAL_DAYS));
    const disagreements = await activity(`doubts:${data.versionId}`, () => disagreementCache.get(data.versionId, () => footballGridHqRepo.disagreements(data.versionId, IMPLIED_SHARE, IMPLIED_MIN_MEMBERS)));
    const refusedOf = new Map((rows ?? []).map((row) => [`${row.playerId}:${row.lacksId}`, row]));
    const doubts = disagreements && disagreements.map((row) => ({
      player: row.player, has: data.labelOf.get(row.hasId) ?? '?', lacks: data.labelOf.get(row.lacksId) ?? '?',
      refused: refusedOf.get(`${row.playerId}:${row.lacksId}`)?.times ?? 0,
    })).sort((a, b) => b.refused - a.refused);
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

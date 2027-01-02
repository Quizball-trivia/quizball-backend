import { createHash } from 'node:crypto';
import { ExternalServiceError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { currentFootballerNames } from '../footballers/footballers.names.js';
import {
  footballGridNameUniverse,
  footballGridUniverseSnapshot,
  normalizeFootballGridAnswer,
  resolveFootballGridAnswer,
  FootballGridSharedSpellings,
  type FootballGridNameUniverse,
  type FootballGridPlayerNameRecord,
} from './football-grid.answer-resolver.js';
import { loadFootballGridAnswerListNames, type FootballGridSharedIndexes } from './football-grid-answer-list.js';
import {
  footballGridEligibilityRepo,
  type FootballGridJudgeCellRow,
  type FootballGridJudgeRollout,
  type FootballGridJudgeSurface,
} from './football-grid-eligibility.repo.js';
import type { FootballGridBoardPlayer, FootballGridBoardPlayers } from './football-grid-options.js';
import type { FootballGridAliasRecord, FootballGridResolvedAnswer } from './football-grid.types.js';

/**
 * The active version and older ones that runs still open are judged by (a daily run keeps its version until it is
 * finished, and several versions are built a day). They share the names they have in common, so one more costs little.
 */
const VERSION_CACHE_MAX = 12;
/** Of those, how many may have whole indexes of their own (hundreds of MB each). */
const SHARED_INDEXES_MAX = 3;
/** Versions read from the database at one time: a new server is asked for many at once. */
const LOADS_AT_ONCE = 2;
const BOARD_CACHE_MAX = 512;
const ROLLOUT_CACHE_MS = 10_000;

/**
 * A judge version cannot be read right now (missing, revoked, still building, or a board it does not bind). Never
 * answered with another answer set: the caller retries, nothing is spent.
 */
export class FootballGridJudgeUnavailableError extends ExternalServiceError {
  constructor(reason: string) {
    super('Football Grid answers are temporarily unavailable; try again', { gridCode: 'GRID_JUDGE_UNAVAILABLE', reason });
  }
}

interface VersionData {
  aliasesByPlayer: ReadonlyMap<string, readonly FootballGridAliasRecord[]>;
  /** The whole indexes it reads: its own, or those of a version it differs little from. */
  shared: FootballGridSharedIndexes;
  namesakes: FootballGridNameUniverse;
  /** The version-wide name universe, its alias index built once at load (not on a board's first answer). */
  universe: FootballGridNameUniverse;
  /** Folded duplicate records: a stub id recorded before the fold (legacy claim, pick) reads as its canonical record. */
  canonicalOf: Map<string, string>;
  /** How well known each footballer is (see resolveFootballGridAnswer). */
  renown: Map<string, number>;
  spellings: FootballGridSharedSpellings;
}

/** The footballers of the boards judged so far: every board of every version shares their names. */
const people = new Map<string, SharedPerson>();
type SharedPerson = Required<FootballGridPlayerNameRecord> & { imageUrl: string | null };

/** One board judged under one version: the same shape every surface (online, bot, choice, solo, daily) reads. */
export interface FootballGridJudgedBoard {
  boardId: string;
  judgeVersionId: string;
  aliases: FootballGridAliasRecord[];
  validPlayerIdsByCell: Map<number, string[]>;
  boardPlayerIds: string[];
  playerNamesById: Map<string, SharedPerson>;
  boardPlayerNames: FootballGridPlayerNameRecord[];
  universe: FootballGridNameUniverse;
  /** Per cell, best known first: the choice-mode options and the bot read these. */
  boardPlayers: FootballGridBoardPlayers;
  /** Identifies exactly what judged an answer (shadow log, gap context). */
  checksum: string;
  /** Folded duplicate records of the version (stub id -> canonical record). */
  canonicalOf?: ReadonlyMap<string, string>;
  renown?: ReadonlyMap<string, number>;
}

function lru<V>(map: Map<string, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Load once per key; a failed load is forgotten so the next caller tries again. */
function memo<V>(cache: Map<string, Promise<V>>, max: number, key: string, load: () => Promise<V>): Promise<V> {
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const value = load();
  cache.set(key, value);
  lru(cache, max);
  value.catch(() => { if (cache.get(key) === value) cache.delete(key); });
  return value;
}

const versionCache = new Map<string, Promise<VersionData>>();
/** Those of versionCache that are read, by version. */
const loadedVersions = new Map<string, VersionData>();
const boardCache = new Map<string, Promise<FootballGridJudgedBoard>>();
/** Still being read: never dropped, or every further answer on it would start another full load beside the first. */
const loadingVersions = new Set<string>();
/** The version the warmer keeps loaded: answers on older pinned versions never evict it (loaded or still loading). */
let keptVersionId: string | null = null;
/** While another version warms, the one kept before it stays cached too (a failed warm-up falls back to it, warm). */
let previousKeptVersionId: string | null = null;

const mustStay = (versionId: string): boolean => versionId === keptVersionId || versionId === previousKeptVersionId || loadingVersions.has(versionId);

function trimVersionCache(): void {
  for (const key of [...versionCache.keys()]) {
    // Those still loading do not count: many asked for at once would push each other out as soon as they are read.
    if (versionCache.size - loadingVersions.size <= VERSION_CACHE_MAX) break;
    if (!mustStay(key)) forgetVersion(key);
  }
  // Whole indexes leave memory only with every version that reads them: those unused for longest go first, together.
  const readers = new Map<FootballGridSharedIndexes, string[]>();
  for (const key of versionCache.keys()) {
    const shared = loadedVersions.get(key)?.shared;
    if (!shared) continue;
    const keys = [...(readers.get(shared) ?? []), key];
    readers.delete(shared);
    readers.set(shared, keys);
  }
  for (const [shared, keys] of [...readers]) {
    if (readers.size <= SHARED_INDEXES_MAX) break;
    if (keys.some(mustStay)) continue;
    keys.forEach(forgetVersion);
    readers.delete(shared);
  }
}

/** A judged board points at its version's names (hundreds of MB): boards left behind would keep a dropped version in memory. */
function forgetVersion(versionId: string): void {
  versionCache.delete(versionId);
  loadedVersions.delete(versionId);
  for (const key of [...boardCache.keys()]) if (key.endsWith(`:${versionId}`)) boardCache.delete(key);
}

/** Used now: the version unused for longest is the one that goes. */
function touchVersion(versionId: string): Promise<VersionData> | undefined {
  const cached = versionCache.get(versionId);
  if (cached) {
    versionCache.delete(versionId);
    versionCache.set(versionId, cached);
  }
  return cached;
}

function versionData(versionId: string): Promise<VersionData> {
  const cached = touchVersion(versionId);
  if (cached) return cached;
  const value = loadVersionData(versionId);
  versionCache.set(versionId, value);
  loadingVersions.add(versionId);
  trimVersionCache();
  const settled = (failed: boolean) => {
    // A load that was forgotten or replaced says nothing about the one in its place.
    if (versionCache.get(versionId) === value) {
      loadingVersions.delete(versionId);
      if (failed) versionCache.delete(versionId);
    }
    trimVersionCache();
  };
  value.then(() => settled(false), () => settled(true));
  return value;
}

let loadsRunning = 0;
const waitingLoads: Array<{ versionId: string; go: () => void }> = [];
/** The active version, which most games wait for, has a place of its own. */
const loadsAllowed = (versionId: string): number => (loadedVersions.size === 0 ? 1 : LOADS_AT_ONCE + (versionId === keptVersionId ? 1 : 0));

/** The first version of the process is read alone, so that the ones waiting for it can share its names; then a few at a time. */
async function loadVersionData(versionId: string): Promise<VersionData> {
  const asked = performance.now();
  while (loadsRunning >= loadsAllowed(versionId)) await new Promise<void>((go) => { waitingLoads.push({ versionId, go }); });
  loadsRunning += 1;
  try {
    const data = await readVersionData(versionId, Math.round(performance.now() - asked));
    if (versionCache.has(versionId)) loadedVersions.set(versionId, data);
    return data;
  } finally {
    loadsRunning -= 1;
    const waiting = waitingLoads.splice(0);
    for (const { go } of [...waiting.filter((load) => load.versionId === keptVersionId), ...waiting.filter((load) => load.versionId !== keptVersionId)]) go();
  }
}

async function readVersionData(versionId: string, waitedMs: number): Promise<VersionData> {
  const started = performance.now();
  // The kept version's first: it stays in memory anyway.
  const kept = keptVersionId ? loadedVersions.get(keptVersionId) : undefined;
  const bases = [...new Set([...(kept ? [kept] : []), ...loadedVersions.values()].map((data) => data.shared))];
  const names = await loadFootballGridAnswerListNames(versionId, bases);
  const { aliasesByPlayer } = names;
  // Fully loaded before any verdict: unlike the live index there is no "still loading" window that switches typos off.
  const namesakes: FootballGridNameUniverse = { holders: (key) => names.namesakes.get(key) ?? [], pending: () => false, complete: () => true };
  const [canonicalOf, renown] = await Promise.all([
    footballGridEligibilityRepo.getPlayerIdentities(versionId), footballGridEligibilityRepo.getRenown(versionId),
  ]);
  logger.info({
    versionId, ms: Math.round(performance.now() - started), waitedMs, maxIndexSliceMs: names.maxSliceMs, aliasPlayers: aliasesByPlayer.size,
    changed: names.changed, shares: bases.includes(names.shared),
  }, 'Football Grid judge version loaded');
  return {
    aliasesByPlayer, shared: names.shared, namesakes, universe: footballGridNameUniverse([aliasesByPlayer], namesakes), canonicalOf, renown,
    spellings: new FootballGridSharedSpellings(aliasesByPlayer),
  };
}

async function assertServable(versionId: string): Promise<void> {
  const status = await footballGridEligibilityRepo.getVersionStatus(versionId);
  if (status !== 'ready' && status !== 'active') throw new FootballGridJudgeUnavailableError(`version ${status ?? 'missing'}`);
}

function cellPlayers(rows: Array<{ cellIndex: number; unshown?: boolean; person: Omit<FootballGridJudgeCellRow, 'cellIndex' | 'unshown'> }>): Map<number, FootballGridBoardPlayer[]> {
  const boardPlayers = new Map<number, FootballGridBoardPlayer[]>();
  for (const { cellIndex, unshown, person } of rows) {
    const shown = boardPlayers.get(cellIndex) ?? [];
    shown.push({ cellIndex, playerId: person.playerId, name: person.nameEn, nameKa: person.nameKa, nameRu: person.nameRu, nameEl: person.nameEl, nameAr: person.nameAr, imageUrl: person.imageUrl, ...(unshown ? { unshown } : {}) });
    boardPlayers.set(cellIndex, shown);
  }
  return boardPlayers;
}

/** One record per footballer for all boards; a new one only when his names or picture changed since. */
function sharedPerson(row: FootballGridJudgeCellRow): SharedPerson {
  const known = people.get(row.playerId);
  const nameAr = row.nameAr ?? null;
  if (known && known.nameEn === row.nameEn && known.nameKa === row.nameKa && known.nameRu === row.nameRu && known.nameEl === row.nameEl
    && known.nameAr === nameAr && known.imageUrl === row.imageUrl) return known;
  const person = { playerId: row.playerId, nameEn: row.nameEn, nameKa: row.nameKa, nameRu: row.nameRu, nameEl: row.nameEl, nameAr, imageUrl: row.imageUrl };
  people.set(row.playerId, person);
  return person;
}

async function loadJudgedBoard(boardId: string, versionId: string): Promise<FootballGridJudgedBoard> {
  // Only a board the version certified (every cell answerable): bound criteria with empty cells never judge.
  if (!await footballGridEligibilityRepo.isBoardCertified(boardId, versionId)) {
    throw new FootballGridJudgeUnavailableError('board not certified by version');
  }
  const bindings = await footballGridEligibilityRepo.getBoardBindings(boardId, versionId);
  if (!bindings || [...bindings.rows, ...bindings.columns].some((definition) => definition === null)) {
    throw new FootballGridJudgeUnavailableError('board criteria not bound by version');
  }
  const [data, cells] = await Promise.all([
    versionData(versionId),
    footballGridEligibilityRepo.getBoardCells(boardId, versionId, bindings.rows as string[], bindings.columns as string[]),
  ]);
  const validPlayerIdsByCell = new Map<number, string[]>();
  const playerNamesById = new Map<string, SharedPerson>();
  const rows = cells.map((row) => ({ cellIndex: row.cellIndex, unshown: row.unshown, person: sharedPerson(row) }));
  for (const { cellIndex, person } of rows) {
    const cell = validPlayerIdsByCell.get(cellIndex) ?? [];
    cell.push(person.playerId);
    validPlayerIdsByCell.set(cellIndex, cell);
    playerNamesById.set(person.playerId, person);
  }
  const boardPlayers = cellPlayers(rows);
  const boardPlayerIds = [...playerNamesById.keys()];
  const boardPlayerNames = [...playerNamesById.values()];
  const aliases = await data.spellings.of(boardPlayerIds);
  await data.spellings.prepare(aliases, boardPlayerNames);
  const checksum = createHash('sha256')
    .update(JSON.stringify([versionId, boardId, [...validPlayerIdsByCell.entries()].sort((a, b) => a[0] - b[0])]))
    .digest('hex').slice(0, 32);
  return {
    boardId,
    judgeVersionId: versionId,
    aliases,
    validPlayerIdsByCell,
    boardPlayerIds,
    playerNamesById,
    boardPlayerNames,
    universe: data.universe,
    boardPlayers,
    checksum,
    canonicalOf: data.canonicalOf,
    renown: data.renown,
  };
}

/** A picked option names its footballer outright, so there is nothing to resolve: it is in the cell or it is not. */
export function resolvePickedOption(
  playerId: string,
  cellPlayerIds: readonly string[],
  submittedText: string,
): FootballGridResolvedAnswer {
  const correct = cellPlayerIds.includes(playerId);
  return {
    outcome: correct ? 'correct' : 'wrong',
    playerId: correct ? playerId : null,
    aliasId: null,
    normalizedInput: normalizeFootballGridAnswer(submittedText),
    diagnostics: {
      version: 1,
      reason: correct ? 'accepted' : 'recognized_not_in_cell',
      method: 'exact',
      candidatePlayerIds: [playerId],
      candidateCount: 1,
      candidatesTruncated: false,
      cellCandidateCount: correct ? 1 : 0,
    },
  };
}

/**
 * One answer judged against one board content, the way every match reads it: used footballers are consulted only
 * for an otherwise-correct answer (wrong and ambiguous never turn correct), and a typed name is then read again with
 * them (a name several right answers share is only credited while none of them is used).
 */
export async function footballGridJudgeAnswer(
  content: Pick<FootballGridJudgedBoard, 'aliases' | 'validPlayerIdsByCell' | 'boardPlayerIds' | 'boardPlayerNames' | 'universe' | 'canonicalOf' | 'renown'>,
  cellIndex: number,
  submittedText: string,
  pickedPlayerId: string | null,
  usedPlayerIds: () => Promise<string[]>,
  /**
   * The footballer whose line the player tapped in the name suggestions. It only ever says which of the footballers
   * the typed name already means is the one meant (two of one name, a surname two share): see `meantBySuggestion`.
   */
  suggestedPlayerId: string | null = null,
): Promise<FootballGridResolvedAnswer> {
  // Ids recorded before a fold (a legacy claim of a stub record, a picked stub) name the record the version judges.
  const canonical = (id: string): string => content.canonicalOf?.get(id) ?? id;
  if (pickedPlayerId) pickedPlayerId = canonical(pickedPlayerId);
  const rawUsed = usedPlayerIds;
  usedPlayerIds = async () => (content.canonicalOf?.size ? (await rawUsed()).map(canonical) : rawUsed());
  const cellPlayerIds = content.validPlayerIdsByCell.get(cellIndex) ?? [];
  const universe = footballGridUniverseSnapshot(content.universe);
  // Held for both readings of one answer. A tapped name is spelt as meant: no better-known man is looked for.
  const names = suggestedPlayerId ? null : currentFootballerNames();
  const resolveTyped = (used: readonly string[]) => resolveFootballGridAnswer({
    submittedText,
    aliases: content.aliases,
    validPlayerIds: cellPlayerIds,
    boardPlayerIds: content.boardPlayerIds,
    usedPlayerIds: used,
    boardPlayerNames: content.boardPlayerNames,
    universe,
    renown: content.renown,
    names,
  });
  let resolution = pickedPlayerId ? resolvePickedOption(pickedPlayerId, cellPlayerIds, submittedText) : resolveTyped([]);
  if (resolution.outcome === 'correct' && resolution.playerId) {
    const used = await usedPlayerIds();
    if (!pickedPlayerId && used.length > 0) {
      resolution = resolveTyped(used);
    } else if (used.includes(resolution.playerId)) {
      resolution = { ...resolution, outcome: 'already_used',
        diagnostics: { ...resolution.diagnostics, reason: 'player_already_used' } };
    }
  }
  if (suggestedPlayerId && !pickedPlayerId) {
    const suggested = canonical(suggestedPlayerId);
    // The claimed footballers are read only when the tap can change the reading.
    if (suggestionApplies(resolution, suggested, cellPlayerIds, canonical)) {
      resolution = meantBySuggestion(resolution, suggested, cellPlayerIds, canonical, await usedPlayerIds());
    } else if (resolution.outcome === 'ambiguous' && !cellPlayerIds.includes(suggested) && readAs(resolution, suggested, canonical)) {
      // He said which one he meant, and that one does not fit: a wrong answer, not a question (or each line could be
      // tried for nothing).
      resolution = { ...resolution, outcome: 'wrong', playerId: null, aliasId: null, diagnostics: { ...resolution.diagnostics, reason: 'recognized_not_in_cell' } };
    }
  }
  return resolution;
}

/** The typed name was read as the tapped footballer, alone or among others. */
const readAs = (resolution: FootballGridResolvedAnswer, suggestedPlayerId: string, canonical: (id: string) => string): boolean => (
  [...resolution.diagnostics.candidatePlayerIds, ...(resolution.namesakeIds ?? []), ...(resolution.playerId ? [resolution.playerId] : [])].some((id) => canonical(id) === suggestedPlayerId)
);

/** The typed name was read as several footballers, the tapped one among them, and he fits the square. */
function suggestionApplies(
  resolution: FootballGridResolvedAnswer,
  suggestedPlayerId: string,
  cellPlayerIds: readonly string[],
  canonical: (id: string) => string,
): boolean {
  if (resolution.outcome === 'wrong' || resolution.playerId === suggestedPlayerId) return false;
  return readAs(resolution, suggestedPlayerId, canonical) && cellPlayerIds.includes(suggestedPlayerId);
}

/**
 * A tapped suggestion is the "more specific" the game otherwise asks for. Where the typed name is read as one of
 * several footballers who fit the square (credited to the best known, or refused as ambiguous once one of them is
 * used), the tapped one is the one meant. It never makes a right answer of a name that was not read as him, and never
 * of a footballer who does not fit the square, so it gives nothing a fuller name would not.
 */
export function meantBySuggestion(
  resolution: FootballGridResolvedAnswer,
  suggestedPlayerId: string,
  cellPlayerIds: readonly string[],
  canonical: (id: string) => string,
  usedPlayerIds: readonly string[],
): FootballGridResolvedAnswer {
  if (!suggestionApplies(resolution, suggestedPlayerId, cellPlayerIds, canonical)) return resolution;
  const used = usedPlayerIds.includes(suggestedPlayerId);
  return {
    ...resolution,
    outcome: used ? 'already_used' : 'correct',
    playerId: suggestedPlayerId,
    aliasId: null,
    diagnostics: { ...resolution.diagnostics, reason: used ? 'player_already_used' : 'accepted' },
  };
}

let rolloutCache: { value: Promise<FootballGridJudgeRollout>; expiresAt: number } | null = null;

/** Deterministic cohort: the same key always lands on the same side of a percentage. */
export function footballGridJudgeCohort(key: string): number {
  return createHash('sha256').update(`football-grid-judge:${key}`).digest().readUInt32BE(0) % 100;
}

export const footballGridJudge = {
  /** Shared by every match, run and replica reading the same (board, version): built once per process. */
  async getJudgedBoard(boardId: string, versionId: string): Promise<FootballGridJudgedBoard> {
    // Every call, warm cache or not: a revoked version stops judging at once on every surface.
    await assertServable(versionId);
    touchVersion(versionId);
    return memo(boardCache, BOARD_CACHE_MAX, `${boardId}:${versionId}`, () => loadJudgedBoard(boardId, versionId));
  },

  /**
   * The answers of each cell under a version, for showing them once a game is over: what the game was judged by,
   * even if that version was revoked since. From memory while the board is still judged there, else the board's cells
   * only: a finished game never loads a version's names.
   * Null when the version did not certify the board (every row and column bound, every cell answerable).
   */
  async getBoardAnswers(boardId: string, versionId: string): Promise<FootballGridBoardPlayers | null> {
    const judged = loadedVersions.has(versionId) ? await boardCache.get(`${boardId}:${versionId}`)?.catch(() => null) : null;
    if (judged) return judged.boardPlayers;
    if (!await footballGridEligibilityRepo.isBoardCertified(boardId, versionId)) return null;
    const bindings = await footballGridEligibilityRepo.getBoardBindings(boardId, versionId);
    if (!bindings || [...bindings.rows, ...bindings.columns].some((definition) => definition === null)) return null;
    const cells = await footballGridEligibilityRepo.getBoardCells(boardId, versionId, bindings.rows as string[], bindings.columns as string[]);
    return cellPlayers(cells.map((row) => ({ cellIndex: row.cellIndex, unshown: row.unshown, person: row })));
  },

  /**
   * The version a new match or run gets: the active one, when it certified the board and the cohort is in the
   * surface's rollout. Read in the creating transaction, so both replicas decide from the same committed row.
   */
  async pinForNew(executor: TransactionSql | undefined, input: { boardId: string; surface: FootballGridJudgeSurface; cohortKey: string; requireChoice?: boolean }): Promise<string | null> {
    const run = executor ?? sql;
    const rollout = await footballGridEligibilityRepo.getRollout(run);
    if (footballGridJudgeCohort(input.cohortKey) >= rollout[input.surface]) return null;
    return footballGridEligibilityRepo.getActiveVersionForBoard(run, input.boardId, input.requireChoice ?? false);
  },

  /** Shadow sampling only (never pins): a short cache keeps the rollout read off every answer. */
  async shadowRollout(): Promise<FootballGridJudgeRollout> {
    const now = Date.now();
    if (!rolloutCache || rolloutCache.expiresAt <= now) {
      const value = footballGridEligibilityRepo.getRollout();
      rolloutCache = { value, expiresAt: now + ROLLOUT_CACHE_MS };
      value.catch(() => { if (rolloutCache?.value === value) rolloutCache = null; });
    }
    return rolloutCache.value;
  },

  resolveTyped(board: FootballGridJudgedBoard, cellIndex: number, text: string, usedPlayerIds: readonly string[]): FootballGridResolvedAnswer {
    const cellPlayerIds = board.validPlayerIdsByCell.get(cellIndex) ?? [];
    return resolveFootballGridAnswer({
      submittedText: text,
      aliases: board.aliases,
      validPlayerIds: cellPlayerIds,
      boardPlayerIds: board.boardPlayerIds,
      usedPlayerIds,
      boardPlayerNames: board.boardPlayerNames,
      universe: board.universe,
      renown: board.renown,
    });
  },

  assertServable,

  /** Names, typo rules and folded records of a version (the shared cache): for judging a square without a board. */
  versionNames: versionData,

  /**
   * Loads a version's shared data (aliases and the typo-veto names: the slow part of a first answer) into this
   * process's cache. An answer that arrives meanwhile awaits the same load instead of starting another.
   */
  async warmVersion(versionId: string): Promise<void> {
    const previous = keptVersionId;
    if (previous !== versionId) previousKeptVersionId = previous;
    keptVersionId = versionId;
    try {
      await versionData(versionId);
    } catch (error) {
      // A version that could not load must not displace the one kept before it (a rollback to it keeps it pinned).
      if (keptVersionId === versionId) keptVersionId = previous;
      throw error;
    } finally {
      if (previousKeptVersionId === previous) previousKeptVersionId = null;
      trimVersionCache();
    }
  },

  /** True while the version's shared data is cached and kept (never evicted); otherwise the warmer warms it again. */
  isVersionLoaded(versionId: string): boolean {
    return keptVersionId === versionId && versionCache.has(versionId);
  },

  /** Tests and tools: forget everything this process loaded. */
  resetCaches(): void {
    versionCache.clear();
    loadedVersions.clear();
    boardCache.clear();
    loadingVersions.clear();
    people.clear();
    keptVersionId = null;
    previousKeptVersionId = null;
    rolloutCache = null;
  },
};

export const JUDGE_WARM_POLL_MS = 30_000;

/**
 * Keeps the active judge version loaded on this replica, so the first answer after a deploy or an activation does not
 * pay the load. Polls the active version id (one primary-key read; every replica sees the same committed row) and
 * loads a version the first time it is active. Never blocks start-up or health checks, never throws: until a load
 * lands, answers take the ordinary cold path, which waits on the same load.
 */
export function createFootballGridJudgeWarmer(deps: {
  getActiveVersion: () => Promise<string | null>;
  warmVersion: (versionId: string) => Promise<void>;
  /** Whether the version is still cached: answers on older pinned versions can evict it, and then it is warmed again. */
  isLoaded?: (versionId: string) => boolean;
  intervalMs?: number;
  log?: { info: (meta: object, message: string) => void; warn: (meta: object, message: string) => void };
  now?: () => number;
}) {
  let warmed: string | null = null;
  let running: Promise<void> | null = null;
  /** The first check has finished (warmed, nothing active, or failed): a new replica may take traffic. */
  let firstCheckSettled = false;
  let timer: NodeJS.Timeout | null = null;
  const now = deps.now ?? (() => performance.now());

  async function tick(): Promise<void> {
    const versionId = await deps.getActiveVersion();
    if (!versionId || (versionId === warmed && (deps.isLoaded?.(versionId) ?? true))) return;
    const started = now();
    await deps.warmVersion(versionId);
    warmed = versionId;
    deps.log?.info({ versionId, ms: Math.round(now() - started) }, 'Football Grid judge version warmed');
  }

  return {
    /** One check; overlapping calls share it. Resolves either way: a failure is logged and retried on the next poll. */
    check(): Promise<void> {
      if (!running) {
        running = tick()
          .catch((error: unknown) => deps.log?.warn({ err: error }, 'Football Grid judge version could not be warmed'))
          .finally(() => { running = null; firstCheckSettled = true; });
      }
      return running;
    },
    start(): void {
      if (timer) return;
      void this.check();
      timer = setInterval(() => { void this.check(); }, deps.intervalMs ?? JUDGE_WARM_POLL_MS);
      timer.unref();
    },
    /** Stops polling; resolves once a load in progress has settled (shutdown drains it before the pool closes). */
    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running;
    },
    warmedVersion: () => warmed,
    isFirstCheckSettled: () => firstCheckSettled,
  };
}

/** The process's warmer (started in main.ts, after the server listens). */
export const footballGridJudgeWarmer = createFootballGridJudgeWarmer({
  getActiveVersion: () => footballGridEligibilityRepo.getActiveVersion(),
  warmVersion: (versionId) => footballGridJudge.warmVersion(versionId),
  isLoaded: (versionId) => footballGridJudge.isVersionLoaded(versionId),
  log: logger,
});

import { sql } from '../../db/index.js';
import { footballGridJudge } from './football-grid-judge.service.js';
import { footballGridMatchKey, normalizeFootballGridAnswer, resolveFootballGridAnswer, type FootballGridNameUniverse, type FootballGridPlayerNameRecord } from './football-grid.answer-resolver.js';

/** A name a player typed in a square, the square named by its row and column keys. */
export interface TypedName { row: string; column: string; text: string; n: number; kind: 'accepted' | 'refused' }

/**
 * What a new version changed, footballer by footballer, against the one it was built on: `changed` gained a fact, a
 * spelling, a name in a language he lacked, or joined; `renamed` had a name replaced (which can take away a spelling his
 * typed names relied on). `before` reads a name under the base version: whom it credited there.
 */
export interface VersionChanges { changed: string[]; renamed: string[] }
export interface SquareJudgeGuard extends VersionChanges { before: SquareReader }

/**
 * How a typed name reads in its square: the footballer it is credited to, how many footballers of the square it could
 * name and which (null when the resolver's list was cut short before all of them), and whether the text is one of his
 * spellings whole; false when not accepted, null when unknown.
 */
export interface SquareReading { id: string; cellCount: number; cell: string[] | null; whole: boolean }
export type SquareReader = (typed: Pick<TypedName, 'row' | 'column' | 'text'>) => SquareReading | false | null;

/**
 * Judges typed names under one version by the two conditions of their square, with the game's own resolver. Null when
 * the version does not know a condition. The typed names do not say which board they were on, nor which footballers
 * were played already, so with `guard` a name the base version accepted counts as lost (stricter than the game) when
 * it now credits another footballer or names other footballers of the square, when a footballer the night changed,
 * other than the one it credited, has that name or (for a name read only with a typo) one near it, unless the name reads
 * without typos to the same footballers of the square as before, or when that footballer was renamed and the name is
 * not one of his spellings exactly.
 */
export async function footballGridSquareJudge(
  versionId: string, guard?: SquareJudgeGuard, answers?: VersionAnswers,
): Promise<(typed: Pick<TypedName, 'row' | 'column' | 'text'>) => boolean | null> {
  const read = await footballGridSquareReader(versionId, guard, answers);
  return (typed) => {
    const reading = read(typed);
    return reading === null ? null : reading !== false;
  };
}

/** Everything a version judges by, in memory: whom each condition holds and every way to write each footballer. */
export interface VersionAnswers {
  versionId: string;
  data: Awaited<ReturnType<typeof footballGridJudge.versionNames>>;
  definitionOf: Map<string, string>;
  membersOf: Map<string, Set<string>>;
  nameOf: Map<string, FootballGridPlayerNameRecord>;
  rankOf: Map<string, number>;
  identities: Map<string, string>;
}

export async function footballGridVersionAnswers(versionId: string): Promise<VersionAnswers> {
  const read = <T extends object>(query: string) => sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = '300s'`);
    return tx.unsafe<T[]>(query, [versionId]);
  }) as unknown as Promise<T[]>;
  const data = await footballGridJudge.versionNames(versionId);
  const keys = await read<{ key: string; definition: string }>(
    `SELECT DISTINCT c.criterion_key AS key, b.definition_id AS definition FROM football_grid_criterion_bindings b
       JOIN football_grid_criteria c ON c.id = b.criterion_id WHERE b.judge_version_id = $1 AND b.status = 'bound'`);
  const members = await read<{ definition: string; player: string }>(
    `SELECT definition_id AS definition, football_player_id AS player FROM football_grid_criterion_players WHERE judge_version_id = $1
      ORDER BY football_player_id`);
  const players = await read<FootballGridPlayerNameRecord & { rankScore: number }>(
    `SELECT p.rank_score::float8 AS "rankScore", p.football_player_id AS "playerId", p.name_en AS "nameEn", p.name_ka AS "nameKa", p.name_ru AS "nameRu", p.name_el AS "nameEl", a.name_ar AS "nameAr"
       FROM football_grid_judge_players p LEFT JOIN football_grid_ar_names a ON a.football_player_id = p.football_player_id WHERE p.judge_version_id = $1`);
  const identities = new Map((await read<{ stub: string; canonical: string }>(
    `SELECT stub_player_id AS stub, canonical_player_id AS canonical FROM football_grid_judge_player_identities WHERE judge_version_id = $1`)).map((row) => [row.stub, row.canonical]));
  const membersOf = new Map<string, Set<string>>();
  for (const { definition, player } of members) {
    const set = membersOf.get(definition);
    if (set) set.add(player);
    else membersOf.set(definition, new Set([player]));
  }
  return {
    versionId, data, membersOf, identities,
    definitionOf: new Map(keys.map((row) => [row.key, row.definition])), nameOf: new Map(players.map((player) => [player.playerId, player])),
    rankOf: new Map(players.map((player) => [player.playerId, player.rankScore])),
  };
}

export async function footballGridSquareReader(versionId: string, guard?: SquareJudgeGuard, answers?: VersionAnswers): Promise<SquareReader> {
  const { data, definitionOf, membersOf, nameOf, identities } = answers ?? await footballGridVersionAnswers(versionId);
  const canonicalId = (id: string) => identities.get(id) ?? id;
  const canonical = (ids: string[]) => new Set(ids.map(canonicalId).filter((id) => nameOf.has(id)));
  const renamed = canonical(guard?.renamed ?? []);
  // A renamed footballer's new names can take a name too, so he is read around like the others.
  const aroundIds = [...new Set([...canonical(guard?.changed ?? []), ...renamed])];
  // The changed footballers but one, prepared once per one left out (the resolver indexes them by identity).
  const aroundOf = new Map<string, { ids: string[]; names: FootballGridPlayerNameRecord[]; aliases: NonNullable<ReturnType<typeof data.aliasesByPlayer.get>> }>();
  const aroundSet = new Set(aroundIds);
  const around = (credited: string) => {
    // A footballer the night did not change leaves the whole list: they share one index. Only a few are kept.
    const except = aroundSet.has(credited) ? credited : '';
    let found = aroundOf.get(except);
    if (!found) {
      if (aroundOf.size >= 16) for (const key of aroundOf.keys()) if (key !== '') { aroundOf.delete(key); break; }
      const ids = aroundIds.filter((id) => id !== except);
      found = { ids, names: ids.flatMap((id) => nameOf.get(id) ?? []), aliases: ids.flatMap((id) => data.aliasesByPlayer.get(id) ?? []) };
      aroundOf.set(except, found);
    }
    return found;
  };
  // Whether the text names or comes near any of the changed footballers except one, read by the same resolver. A name
  // read without typos wins in the game before any near one is read, so for it only readings without typos count.
  const nearChanged = (text: string, except: string, exactOnly: boolean): boolean => {
    const others = around(except);
    if (others.ids.length === 0) return false;
    const hit = resolveFootballGridAnswer({
      submittedText: text, aliases: others.aliases, validPlayerIds: others.ids, boardPlayerIds: others.ids,
      usedPlayerIds: [], validPlayerNames: others.names, boardPlayerNames: others.names, universe: data.universe, exactOnly,
    });
    return hit.outcome !== 'wrong';
  };
  // Only the last square is kept (the resolver's index of one is large): ask for the names of a square one after another.
  let last: {
    key: string; ids: string[]; board: string[]; names: FootballGridPlayerNameRecord[]; boardNames: FootballGridPlayerNameRecord[];
    aliases: NonNullable<ReturnType<typeof data.aliasesByPlayer.get>>;
    own?: { aliases: NonNullable<ReturnType<typeof data.aliasesByPlayer.get>>; universe: FootballGridNameUniverse };
  } | null = null;
  // The square's footballers a name reads as, read among the square's names alone (no typos, no shortened reading): the
  // full read credited one of them at the first fidelity anything matched, so the same fidelity matches here, and only them.
  const ownCell = (square: NonNullable<typeof last>, text: string, count: number): string[] | null => {
    if (!square.own) {
      const members = new Set(square.ids);
      square.own = {
        aliases: square.ids.flatMap((id) => data.aliasesByPlayer.get(id) ?? []),
        universe: { holders: (key) => data.universe.holders(key).filter((holder) => members.has(holder.playerId)), pending: () => false },
      };
    }
    const own = resolveFootballGridAnswer({
      submittedText: text, aliases: square.own.aliases, validPlayerIds: square.ids, boardPlayerIds: square.ids, usedPlayerIds: [],
      validPlayerNames: square.names, boardPlayerNames: square.names, universe: square.own.universe, exactOnly: true,
    });
    const ids = own.diagnostics.candidatePlayerIds;
    return own.diagnostics.candidatesTruncated || ids.length !== count ? null : [...ids].sort();
  };
  return (typed) => {
    const { row, column, text } = typed;
    const key = `${row}|${column}`;
    let square = last?.key === key ? last : null;
    if (!square) {
      const [a, b] = [definitionOf.get(row), definitionOf.get(column)];
      if (!a || !b) return null;
      const other = membersOf.get(b) ?? new Set<string>();
      const ids = [...(membersOf.get(a) ?? [])].filter((id) => other.has(id));
      const board = [...new Set([...ids, ...aroundIds])];
      square = last = {
        key, ids, board, names: ids.flatMap((id) => nameOf.get(id) ?? []), boardNames: board.flatMap((id) => nameOf.get(id) ?? []),
        aliases: board.flatMap((id) => data.aliasesByPlayer.get(id) ?? []),
      };
    }
    const resolve = (exactOnly: boolean) => resolveFootballGridAnswer({
      submittedText: text, aliases: square!.aliases, validPlayerIds: square!.ids, boardPlayerIds: square!.board, usedPlayerIds: [],
      validPlayerNames: square!.names, boardPlayerNames: square!.boardNames, universe: data.universe, exactOnly,
    });
    const result = resolve(false);
    if (result.outcome !== 'correct') return false;
    const credited = result.playerId!;
    const cellCount = result.diagnostics.cellCandidateCount ?? 1;
    // The resolver lists 20 candidates at most, the whole board's: the square's are all there when as many as it counted.
    const listed = result.diagnostics.candidatePlayerIds.filter((id) => square!.ids.includes(id));
    const cell = cellCount === 1 ? [credited] : listed.length === cellCount ? listed.sort() : ownCell(square, text, cellCount);
    const ownSpelling = (data.aliasesByPlayer.get(credited) ?? []).some((alias) => alias.normalizedAlias === result.normalizedInput);
    const reading: SquareReading = { id: credited, cellCount, cell, whole: ownSpelling };
    if (!guard) return reading;
    // Only a name the base version accepted can be lost; one it refused is counted as the new version reads it.
    const was = guard.before(typed);
    if (was === null || was === false) return reading;
    if (canonicalId(was.id) !== credited) return false;
    // It could name a different number of footballers of the square: on a board, which one it takes, or whether one
    // of them was played already, may have changed.
    // Two records of one man, since folded into one, were one footballer all along.
    const wasCount = was.cell ? new Set(was.cell.map(canonicalId)).size : was.cellCount;
    if (wasCount !== reading.cellCount) return false;
    // A Russian name of three words or more is also read without its middle name, and only the winning reading's count
    // is known: unless it was and is one of his spellings whole, a night that changed anyone may have changed it.
    const middleName = /\p{Script=Cyrillic}/u.test(result.normalizedInput) && result.normalizedInput.split(' ').length >= 3;
    if (aroundIds.length > 0 && middleName && !(ownSpelling && was.whole)) return false;
    // His name was replaced: only a spelling he still has, whole as typed, is sure to read the same on any board.
    if (renamed.has(credited) && !ownSpelling) return false;
    const plain = resolve(true);
    const typo = !(plain.outcome === 'correct' && plain.playerId === credited);
    const sameCell = was.cell !== null && reading.cell !== null
      && [...new Set(was.cell.map(canonicalId))].sort().join() === reading.cell.join();
    // Read without typos it names the same footballers of the square as before, with every changed footballer on the
    // board: one outside the square cannot take it. Only a slip can land on a changed footballer's spelling instead.
    // A name also read without its middle name reports one reading's footballers only, so it is never let through here.
    if (!typo && sameCell && !middleName) return reading;
    return nearChanged(text, credited, !typo) ? false : reading;
  };
}

/** Boards one check may read: a night that would need more is not a night's worth. */
export const BOARD_READS_MAX = 10_000;

/** The board's well-known answers of each cell, in the order the version keeps them: they come first in the cell. */
export type BoardHints = ReadonlyMap<number, ReadonlyMap<string, number>>;

/** One whole board of a version, put together from its answers, read the way the game reads it. */
export function footballGridBoardReader(answers: VersionAnswers, rows: string[], columns: string[], hints: BoardHints = new Map()) {
  const held = (key: string) => answers.membersOf.get(answers.definitionOf.get(key) ?? '') ?? new Set<string>();
  const [rowSets, columnSets] = [rows.map(held), columns.map(held)];
  // The order of the game's own read (getBoardCells): it decides who of several right footballers is credited.
  const inOrder = (cell: number) => (a: string, b: string): number => {
    const place = (id: string) => hints.get(cell)?.get(id) ?? Infinity;
    if (place(a) !== place(b)) return place(a) - place(b);
    return (answers.rankOf.get(b) ?? 0) - (answers.rankOf.get(a) ?? 0) || (a < b ? -1 : 1);
  };
  const cells = rowSets.flatMap((row, i) => columnSets.map((column, j) => [...row].filter((id) => column.has(id) && answers.nameOf.has(id)).sort(inOrder(i * 3 + j))));
  const board = [...new Set(cells.flat())];
  const named = (ids: string[]) => ids.flatMap((id) => answers.nameOf.get(id) ?? []);
  const aliases = board.flatMap((id) => answers.data.aliasesByPlayer.get(id) ?? []);
  const [boardNames, cellNames] = [named(board), cells.map(named)];
  return {
    cells,
    /** `squareDecidesSlips`: how the daily and solo games read a slip; matches do not. */
    read: (cell: number, text: string, options: { used?: string[]; squareDecidesSlips?: boolean } = {}) => resolveFootballGridAnswer({
      submittedText: text, aliases, validPlayerIds: cells[cell], boardPlayerIds: board, usedPlayerIds: options.used ?? [],
      validPlayerNames: cellNames[cell], boardPlayerNames: boardNames, universe: answers.data.universe, renown: answers.data.renown,
      ...(options.squareDecidesSlips ? { squareDecidesSlips: true } : {}),
    }),
  };
}
type BoardReader = ReturnType<typeof footballGridBoardReader>;

/** A name now credited to another footballer means him when it is his own whole name, or when the game's own rule (clearlyBestKnown) would not put the earlier one before him. */
function meansHim(next: VersionAnswers, id: string, was: string, normalizedText: string): boolean {
  const words = (text: string) => footballGridMatchKey(text).split(' ').sort().join(' ');
  const player = next.nameOf.get(id);
  const own = [player?.nameEn, player?.nameKa, player?.nameRu, player?.nameEl, player?.nameAr];
  if (own.some((name) => name && words(normalizeFootballGridAnswer(name)) === words(normalizedText))) return true;
  return 2 * (next.data.renown.get(id) ?? 0) > (next.data.renown.get(was) ?? 0);
}

const BOARD_SQUARES = 9;

/**
 * Whether a name right in this square before may now be refused, or credited to the wrong footballer: in a match or a
 * solo game, with any of its readings played already.
 */
function lostInCell(answers: VersionAnswers, base: () => BoardReader, next: BoardReader, cell: number, text: string): boolean {
  for (const squareDecidesSlips of [false, true]) {
    const was = base().read(cell, text, { squareDecidesSlips });
    if (was.outcome !== 'correct') continue;
    const now = next.read(cell, text, { squareDecidesSlips });
    if (now.outcome !== 'correct') return true;
    const before = answers.identities.get(was.playerId!) ?? was.playerId!;
    if (now.playerId !== before && !meansHim(answers, now.playerId!, before, now.normalizedInput)) return true;
    const count = now.diagnostics.cellCandidateCount ?? 1;
    const right = count === 1 ? [now.playerId!] : now.diagnostics.candidatePlayerIds.filter((id) => next.cells[cell].includes(id));
    // More of them than a board has squares are never all played.
    const neverAll = count > BOARD_SQUARES;
    // The list of readings was cut short: the others show when those before them have been played.
    for (let known = 0; right.length < count && known !== right.length;) {
      known = right.length;
      const { playerId } = next.read(cell, text, { squareDecidesSlips, used: right });
      if (playerId && !right.includes(playerId)) right.push(playerId);
    }
    if (right.length !== count && !neverAll) return true;
    for (const used of count > 1 ? [...right.map((id) => [id]), ...(neverAll ? [] : [right])] : [right]) {
      const { outcome } = next.read(cell, text, { squareDecidesSlips, used });
      // Ambiguous costs nothing: the player is asked for the full name.
      if (outcome !== 'correct' && outcome !== 'ambiguous' && base().read(cell, text, { squareDecidesSlips, used }).outcome === 'correct') return true;
    }
  }
  return false;
}

async function boardHints(versionId: string, boardIds: string[]): Promise<Map<string, Map<number, Map<string, number>>>> {
  const rows = await sql<Array<{ board: string; cell: number; player: string }>>`
    SELECT board_id::text AS board, cell_index AS cell, football_player_id::text AS player FROM football_grid_judge_board_hints
     WHERE judge_version_id = ${versionId} AND board_id = ANY(${boardIds}::uuid[])
     ORDER BY board_id, cell_index, coalesce(is_sample, false) DESC, recognizable_rank ASC NULLS LAST`;
  const hints = new Map<string, Map<number, Map<string, number>>>();
  for (const { board, cell, player } of rows) {
    if (!hints.has(board)) hints.set(board, new Map());
    const cells = hints.get(board)!;
    if (!cells.has(cell)) cells.set(cell, new Map());
    cells.get(cell)!.set(player, cells.get(cell)!.size);
  }
  return hints;
}

const HINT_PAGE = 200;

/**
 * Which of the names a guarded square judge counted as lost are still accepted in the game itself: on every board the
 * new version judges with that square, in matches and in solo games, the name is right and still means the footballer it
 * meant, or was not right there before either. A name on no board is not among them, nor (`unread`) one whose boards would pass `maxBoards`.
 */
export async function footballGridKeptOnBoards(
  base: VersionAnswers, next: VersionAnswers, names: TypedName[], maxBoards = BOARD_READS_MAX,
): Promise<{ kept: Set<TypedName>; boards: number; unread: number }> {
  const bySquare = new Map<string, TypedName[]>();
  for (const name of names) {
    const square = bySquare.get(`${name.row}|${name.column}`);
    if (square) square.push(name);
    else bySquare.set(`${name.row}|${name.column}`, [name]);
  }
  const boards = new Map<string, { rows: string[]; columns: string[]; names: TypedName[] }>();
  const kept = new Set<TypedName>();
  let unread = 0;
  for (const square of bySquare.values()) {
    const { row, column } = square[0];
    const found = await sql<Array<{ id: string; rows: string[]; columns: string[] }>>`
      WITH keyed AS (SELECT id, criterion_key FROM football_grid_criteria WHERE criterion_key IN (${row}, ${column}))
      SELECT b.id::text AS id,
             ARRAY(SELECT c.criterion_key FROM unnest(b.row_criteria) WITH ORDINALITY x(id, at) JOIN football_grid_criteria c ON c.id = x.id ORDER BY x.at) AS rows,
             ARRAY(SELECT c.criterion_key FROM unnest(b.column_criteria) WITH ORDINALITY x(id, at) JOIN football_grid_criteria c ON c.id = x.id ORDER BY x.at) AS columns
        FROM football_grid_boards b
        JOIN football_grid_board_certifications v ON v.board_id = b.id AND v.judge_version_id = ${next.versionId} AND v.status = 'certified'
       WHERE (b.row_criteria && (SELECT array_agg(id) FROM keyed WHERE criterion_key = ${row}) AND b.column_criteria && (SELECT array_agg(id) FROM keyed WHERE criterion_key = ${column}))
          OR (b.row_criteria && (SELECT array_agg(id) FROM keyed WHERE criterion_key = ${column}) AND b.column_criteria && (SELECT array_agg(id) FROM keyed WHERE criterion_key = ${row}))`;
    if (found.length === 0) continue;
    if (boards.size + found.filter(({ id }) => !boards.has(id)).length > maxBoards) {
      unread += square.length;
      continue;
    }
    square.forEach((name) => kept.add(name));
    for (const { id, rows, columns } of found) {
      const board = boards.get(id);
      if (board) board.names.push(...square);
      else boards.set(id, { rows, columns, names: [...square] });
    }
  }
  const all = [...boards];
  for (let at = 0; at < all.length; at += HINT_PAGE) {
    const page = all.slice(at, at + HINT_PAGE).filter(([, board]) => board.names.some((name) => kept.has(name)));
    const ids = page.map(([id]) => id);
    const [nextHints, baseHints] = [await boardHints(next.versionId, ids), await boardHints(base.versionId, ids)];
    for (const [id, { rows, columns, names: onBoard }] of page) {
      const open = onBoard.filter((name) => kept.has(name));
      if (open.length === 0) continue;
      // Each board takes long enough to read that the database connection needs its turn in between.
      await new Promise((resolve) => { setImmediate(resolve); });
      const nextBoard = footballGridBoardReader(next, rows, columns, nextHints.get(id));
      let baseBoard: BoardReader | null = null;
      const readBase = () => (baseBoard ??= footballGridBoardReader(base, rows, columns, baseHints.get(id)));
      for (const name of open) {
        const cells = rows.flatMap((r, i) => columns.flatMap((c, j) => ((r === name.row && c === name.column) || (r === name.column && c === name.row) ? [i * 3 + j] : [])));
        if (cells.length === 0 || cells.some((cell) => lostInCell(next, readBase, nextBoard, cell, name.text))) kept.delete(name);
      }
    }
  }
  return { kept, boards: boards.size, unread };
}

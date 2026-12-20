import { sql } from '../../db/index.js';
import { footballGridJudge } from './football-grid-judge.service.js';
import { resolveFootballGridAnswer, type FootballGridPlayerNameRecord } from './football-grid.answer-resolver.js';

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
 * How a typed name reads in its square: the footballer it is credited to and how many footballers of the square it could
 * name; false when it is not accepted, null when unknown.
 */
export interface SquareReading { id: string; cellCount: number }
export type SquareReader = (typed: Pick<TypedName, 'row' | 'column' | 'text'>) => SquareReading | false | null;

/**
 * Judges typed names under one version by the two conditions of their square, with the game's own resolver. Null when
 * the version does not know a condition. The typed names do not say which board they were on, nor which footballers
 * were played already, so with `guard` a name the base version accepted counts as lost (stricter than the game) when
 * it now credits another footballer, when a footballer the night changed, other than the one it credited, has that
 * name or one near it, or when that footballer was renamed and the name is not one of his spellings exactly.
 */
export async function footballGridSquareJudge(versionId: string, guard?: SquareJudgeGuard): Promise<(typed: Pick<TypedName, 'row' | 'column' | 'text'>) => boolean | null> {
  const read = await footballGridSquareReader(versionId, guard);
  return (typed) => {
    const reading = read(typed);
    return reading === null ? null : reading !== false;
  };
}

export async function footballGridSquareReader(versionId: string, guard?: SquareJudgeGuard): Promise<SquareReader> {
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
  const players = await read<FootballGridPlayerNameRecord>(
    `SELECT p.football_player_id AS "playerId", p.name_en AS "nameEn", p.name_ka AS "nameKa", p.name_ru AS "nameRu", p.name_el AS "nameEl", a.name_ar AS "nameAr"
       FROM football_grid_judge_players p LEFT JOIN football_grid_ar_names a ON a.football_player_id = p.football_player_id WHERE p.judge_version_id = $1`);
  const identities = new Map((await read<{ stub: string; canonical: string }>(
    `SELECT stub_player_id AS stub, canonical_player_id AS canonical FROM football_grid_judge_player_identities WHERE judge_version_id = $1`)).map((row) => [row.stub, row.canonical]));
  const definitionOf = new Map(keys.map((row) => [row.key, row.definition]));
  const nameOf = new Map(players.map((player) => [player.playerId, player]));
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
  const membersOf = new Map<string, Set<string>>();
  for (const { definition, player } of members) {
    const set = membersOf.get(definition);
    if (set) set.add(player);
    else membersOf.set(definition, new Set([player]));
  }
  // Only the last square is kept (the resolver's index of one is large): ask for the names of a square one after another.
  let last: {
    key: string; ids: string[]; board: string[]; names: FootballGridPlayerNameRecord[]; boardNames: FootballGridPlayerNameRecord[];
    aliases: NonNullable<ReturnType<typeof data.aliasesByPlayer.get>>;
  } | null = null;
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
    const reading = { id: credited, cellCount: result.diagnostics.cellCandidateCount ?? 1 };
    if (!guard) return reading;
    // Only a name the base version accepted can be lost; one it refused is counted as the new version reads it.
    const was = guard.before(typed);
    if (was === null || was === false) return reading;
    if (canonicalId(was.id) !== credited) return false;
    // It could name a different number of footballers of the square: on a board, which one it takes, or whether one
    // of them was played already, may have changed.
    if (was.cellCount !== reading.cellCount) return false;
    // A Russian name of three words or more is also read without its middle name, and only the winning reading's count
    // is known: unless it is one of his spellings whole, a night that changed anyone may have changed it.
    const ownSpelling = (data.aliasesByPlayer.get(credited) ?? []).some((alias) => alias.normalizedAlias === result.normalizedInput);
    if (aroundIds.length > 0 && !ownSpelling && /\p{Script=Cyrillic}/u.test(result.normalizedInput) && result.normalizedInput.split(' ').length >= 3) return false;
    // His name was replaced: only a spelling he still has, whole as typed, is sure to read the same on any board.
    if (renamed.has(credited) && !ownSpelling) return false;
    const plain = resolve(true);
    const typo = !(plain.outcome === 'correct' && plain.playerId === credited);
    return nearChanged(text, credited, !typo) ? false : reading;
  };
}

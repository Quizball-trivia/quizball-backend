import { sql } from '../../db/index.js';
import { footballGridJudge } from './football-grid-judge.service.js';
import { resolveFootballGridAnswer, type FootballGridPlayerNameRecord } from './football-grid.answer-resolver.js';

/** A name a player typed in a square, the square named by its row and column keys. */
export interface TypedName { row: string; column: string; text: string; n: number; kind: 'accepted' | 'refused' }

/**
 * What a new version changed, footballer by footballer, against the one it was built on: `changed` gained a fact, a
 * spelling or joined; `renamed` had a name replaced (which can take away a spelling his typed names relied on).
 */
export interface SquareJudgeGuard { changed: string[]; renamed: string[] }

/**
 * Judges typed names under one version by the two conditions of their square, with the game's own resolver. Null when
 * the version does not know a condition. The typed names do not say which board they were on, nor which footballers
 * were played already, so with `guard` a name is not accepted (counted as lost) when a footballer the night changed,
 * other than the one it names, has that name or one near it, or when the footballer it names was renamed and the name
 * is a typo of his names: what a board or a used footballer could turn against it. Stricter than the game.
 */
export async function footballGridSquareJudge(versionId: string, guard?: SquareJudgeGuard): Promise<(typed: Pick<TypedName, 'row' | 'column' | 'text'>) => boolean | null> {
  const read = <T extends object>(query: string) => sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = '300s'`);
    return tx.unsafe<T[]>(query, [versionId]);
  }) as unknown as Promise<T[]>;
  const data = await footballGridJudge.versionNames(versionId);
  const keys = await read<{ key: string; definition: string }>(
    `SELECT DISTINCT c.criterion_key AS key, b.definition_id AS definition FROM football_grid_criterion_bindings b
       JOIN football_grid_criteria c ON c.id = b.criterion_id WHERE b.judge_version_id = $1 AND b.status = 'bound'`);
  const members = await read<{ definition: string; player: string }>(
    `SELECT definition_id AS definition, football_player_id AS player FROM football_grid_criterion_players WHERE judge_version_id = $1`);
  const players = await read<FootballGridPlayerNameRecord>(
    `SELECT p.football_player_id AS "playerId", p.name_en AS "nameEn", p.name_ka AS "nameKa", p.name_ru AS "nameRu", p.name_el AS "nameEl", a.name_ar AS "nameAr"
       FROM football_grid_judge_players p LEFT JOIN football_grid_ar_names a ON a.football_player_id = p.football_player_id WHERE p.judge_version_id = $1`);
  const identities = new Map((await read<{ stub: string; canonical: string }>(
    `SELECT stub_player_id AS stub, canonical_player_id AS canonical FROM football_grid_judge_player_identities WHERE judge_version_id = $1`)).map((row) => [row.stub, row.canonical]));
  const definitionOf = new Map(keys.map((row) => [row.key, row.definition]));
  const nameOf = new Map(players.map((player) => [player.playerId, player]));
  const canonical = (ids: string[]) => new Set(ids.map((id) => identities.get(id) ?? id).filter((id) => nameOf.has(id)));
  const changed = canonical(guard?.changed ?? []);
  const renamed = canonical(guard?.renamed ?? []);
  const aroundIds = [...changed];
  // Whether the text names or comes near any of the changed footballers except one, read by the same resolver. A name
  // read without typos wins in the game before any near one is read, so for it only the same name counts.
  const nearChanged = (text: string, except: string, exactOnly: boolean): boolean => {
    const others = aroundIds.filter((id) => id !== except);
    if (others.length === 0) return false;
    const names = others.flatMap((id) => nameOf.get(id) ?? []);
    const hit = resolveFootballGridAnswer({
      submittedText: text, aliases: others.flatMap((id) => data.aliasesByPlayer.get(id) ?? []), validPlayerIds: others, boardPlayerIds: others,
      usedPlayerIds: [], validPlayerNames: names, boardPlayerNames: names, universe: data.universe, exactOnly,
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
  return ({ row, column, text }) => {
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
    const read = (exactOnly: boolean) => resolveFootballGridAnswer({
      submittedText: text, aliases: square!.aliases, validPlayerIds: square!.ids, boardPlayerIds: square!.board, usedPlayerIds: [],
      validPlayerNames: square!.names, boardPlayerNames: square!.boardNames, universe: data.universe, exactOnly,
    });
    const result = read(false);
    if (result.outcome !== 'correct') return false;
    if (!guard) return true;
    const plain = read(true);
    const typo = !(plain.outcome === 'correct' && plain.playerId === result.playerId);
    if (renamed.has(result.playerId!) && typo) return false;
    return !nearChanged(text, result.playerId!, !typo);
  };
}

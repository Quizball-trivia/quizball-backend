import { sql } from '../../db/index.js';
import { footballGridJudge } from './football-grid-judge.service.js';
import { resolveFootballGridAnswer, type FootballGridPlayerNameRecord } from './football-grid.answer-resolver.js';

/** A name a player typed in a square, the square named by its row and column keys. */
export interface TypedName { row: string; column: string; text: string; n: number; kind: 'accepted' | 'refused' }

/**
 * Judges typed names under one version by the two conditions of their square, with the game's own resolver. Null when
 * the version does not know a condition. Only the square's own answers are weighed (no board around it).
 */
export async function footballGridSquareJudge(versionId: string): Promise<(typed: Pick<TypedName, 'row' | 'column' | 'text'>) => boolean | null> {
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
  const definitionOf = new Map(keys.map((row) => [row.key, row.definition]));
  const nameOf = new Map(players.map((player) => [player.playerId, player]));
  const membersOf = new Map<string, Set<string>>();
  for (const { definition, player } of members) {
    const set = membersOf.get(definition);
    if (set) set.add(player);
    else membersOf.set(definition, new Set([player]));
  }
  // Only the last square is kept (the resolver's index of one is large): ask for the names of a square one after another.
  let last: { key: string; ids: string[]; names: FootballGridPlayerNameRecord[]; aliases: NonNullable<ReturnType<typeof data.aliasesByPlayer.get>> } | null = null;
  return ({ row, column, text }) => {
    const key = `${row}|${column}`;
    let square = last?.key === key ? last : null;
    if (!square) {
      const [a, b] = [definitionOf.get(row), definitionOf.get(column)];
      if (!a || !b) return null;
      const other = membersOf.get(b) ?? new Set<string>();
      const ids = [...(membersOf.get(a) ?? [])].filter((id) => other.has(id));
      square = last = { key, ids, names: ids.flatMap((id) => nameOf.get(id) ?? []), aliases: ids.flatMap((id) => data.aliasesByPlayer.get(id) ?? []) };
    }
    return resolveFootballGridAnswer({
      submittedText: text, aliases: square.aliases, validPlayerIds: square.ids, boardPlayerIds: square.ids, usedPlayerIds: [],
      validPlayerNames: square.names, boardPlayerNames: square.names, universe: data.universe,
    }).outcome === 'correct';
  };
}

/** The roster's names in their own alphabets, at hand for the footballers claimed in a match. */
export interface FootballGridLocalNames { nameKa?: string; nameRu?: string; nameEl?: string; nameAr?: string }
type Nullable = { [K in keyof FootballGridLocalNames]?: string | null };

let names: ReadonlyMap<string, Nullable> = new Map();

export function setFootballGridRosterNames(players: ReadonlyArray<Nullable & { id: string }>): void {
  names = new Map(players.map((player) => [player.id, player]));
}

/** The roster's name first (it carries the names HQ corrected), then the match's own answer version. */
export function footballGridLocalNames(playerId: string, version: Nullable = {}): FootballGridLocalNames {
  const roster = names.get(playerId) ?? {};
  const result: FootballGridLocalNames = {};
  for (const key of ['nameKa', 'nameRu', 'nameEl', 'nameAr'] as const) {
    const name = roster[key] ?? version[key];
    if (name) result[key] = name;
  }
  return result;
}

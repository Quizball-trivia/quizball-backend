/** The roster's names in their own alphabets, at hand for the footballers claimed in a match. */
export interface FootballGridLocalNames { nameKa?: string; nameRu?: string; nameEl?: string; nameAr?: string }
type Nullable = { [K in keyof FootballGridLocalNames]?: string | null };

let names: ReadonlyMap<string, Nullable & { nameEn?: string }> = new Map();

export function setFootballGridRosterNames(players: ReadonlyArray<Nullable & { id: string; nameEn?: string }>): void {
  names = new Map(players.map((player) => [player.id, player]));
}

/** A roster footballer's name as it is written, with his other alphabets; null when the roster does not hold him. */
export function footballGridRosterName(playerId: string): ({ name: string } & FootballGridLocalNames) | null {
  const name = names.get(playerId)?.nameEn;
  return name ? { name, ...footballGridLocalNames(playerId) } : null;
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

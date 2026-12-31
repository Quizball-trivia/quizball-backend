import type { FootballGridAliasRecord } from './football-grid.types.js';

type Aliases = readonly FootballGridAliasRecord[];

const FIELD = '\u0001';
const RECORD = '\u0002';
type Fields = [normalizedAlias: string, alias: string, locale: string, acceptancePolicy: string];

/**
 * Everything of the spellings but the ids, which differ from list to list. A spelling with one of the two separators in
 * it (nothing forbids that) has its footballer written as JSON after a RECORD, which no other text begins with.
 */
function pack(rows: Aliases): string {
  const fields = rows.map((row): Fields => [row.normalizedAlias, row.alias, row.locale, row.acceptancePolicy]);
  if (rows.some((row) => /[\u0001\u0002]/.test(row.normalizedAlias + row.alias))) return RECORD + JSON.stringify(fields);
  // An alias that is the normalised spelling is left out; an empty one would look the same, so it is a RECORD's work too.
  if (rows.some((row) => row.alias === '' && row.normalizedAlias !== '')) return RECORD + JSON.stringify(fields);
  return fields.map(([normalized, alias, ...rest]) => [normalized, alias === normalized ? '' : alias, ...rest].join(FIELD)).join(RECORD);
}

function unpack(text: string): Fields[] {
  if (text.startsWith(RECORD)) return JSON.parse(text.slice(1)) as Fields[];
  return text.split(RECORD).map((record) => {
    const [normalized, alias, locale, policy] = record.split(FIELD) as Fields;
    return [normalized, alias || normalized, locale, policy];
  });
}

/**
 * One footballer's spellings, packed into two texts until somebody asks for them. A list holds some 85,000 footballers
 * with ten spellings each and the boards ever played name a fraction of them; as records they were millions of objects
 * for every full memory clean-up to walk. Unpacked once, the records stay and are the same objects for everybody:
 * boards share them, and what is worked out from them is kept by them.
 */
export class FootballGridPlayerSpellings {
  readonly playerId: string;
  private spelled: string | null;
  private ids: string | null;
  private unpacked: Aliases | null = null;

  /** `rows` in the order they are to be read in; at least one. */
  constructor(playerId: string, rows: Aliases) {
    this.playerId = playerId;
    this.spelled = pack(rows);
    this.ids = rows.map((row) => row.id).join(FIELD);
  }

  get records(): Aliases {
    if (this.unpacked) return this.unpacked;
    // A text cut from a longer one keeps all of that in memory: through JSON each becomes its own.
    const [ids, fields] = JSON.parse(JSON.stringify([this.ids!.split(FIELD), unpack(this.spelled!)])) as [string[], Fields[]];
    this.unpacked = fields.map(([normalizedAlias, alias, locale, acceptancePolicy], i) =>
      ({ id: ids[i], playerId: this.playerId, alias: alias === normalizedAlias ? normalizedAlias : alias, normalizedAlias, locale, acceptancePolicy }) as FootballGridAliasRecord);
    this.spelled = this.ids = null;
    return this.unpacked;
  }

  spelledLike(other: FootballGridPlayerSpellings): boolean { return this.text() === other.text(); }
  private text(): string { return this.spelled ?? pack(this.unpacked!); }
}

/** The footballers of a list with their spellings, each unpacked when he is first asked for. */
export class FootballGridSpellingsMap implements ReadonlyMap<string, Aliases> {
  private readonly players = new Map<string, FootballGridPlayerSpellings>();

  add(player: FootballGridPlayerSpellings): void { this.players.set(player.playerId, player); }
  packed(playerId: string): FootballGridPlayerSpellings | undefined { return this.players.get(playerId); }

  get size(): number { return this.players.size; }
  has(playerId: string): boolean { return this.players.has(playerId); }
  get(playerId: string): Aliases | undefined { return this.players.get(playerId)?.records; }
  keys(): MapIterator<string> { return this.players.keys(); }
  *values(): MapIterator<Aliases> { for (const player of this.players.values()) yield player.records; }
  *entries(): MapIterator<[string, Aliases]> { for (const [id, player] of this.players) yield [id, player.records]; }
  [Symbol.iterator](): MapIterator<[string, Aliases]> { return this.entries(); }
  forEach(callback: (value: Aliases, key: string, map: ReadonlyMap<string, Aliases>) => void): void { for (const [id, records] of this) callback(records, id, this); }
}

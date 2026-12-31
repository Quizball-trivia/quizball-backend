import type { FootballGridAliasRecord } from './football-grid.types.js';

type Aliases = readonly FootballGridAliasRecord[];

const FIELD = '\u0001';
const RECORD = '\u0002';

/**
 * One footballer's spellings, packed into two texts until somebody asks for them. A list holds some 85,000 footballers
 * with ten spellings each and the boards ever played name a fraction of them; as records they were millions of objects
 * for every full memory clean-up to walk. Unpacked once, the records stay and are the same objects for everybody:
 * boards share them, and what is worked out from them is kept by them.
 */
export class FootballGridPlayerSpellings {
  readonly playerId: string;
  /** Everything but the ids, which differ from list to list. */
  private readonly spelled: string;
  private ids: string | null;
  private unpacked: Aliases | null = null;

  /** `rows` in the order they are to be read in. */
  constructor(playerId: string, rows: Aliases) {
    this.playerId = playerId;
    this.spelled = rows.map((row) => [row.normalizedAlias, row.alias === row.normalizedAlias ? '' : row.alias, row.locale, row.acceptancePolicy].join(FIELD)).join(RECORD);
    this.ids = rows.map((row) => row.id).join(FIELD);
  }

  get records(): Aliases {
    if (this.unpacked) return this.unpacked;
    const ids = this.ids!.split(FIELD);
    this.ids = null;
    this.unpacked = this.spelled.split(RECORD).map((record, i) => {
      const [normalizedAlias, alias, locale, acceptancePolicy] = record.split(FIELD) as [string, string, FootballGridAliasRecord['locale'], FootballGridAliasRecord['acceptancePolicy']];
      return { id: ids[i], playerId: this.playerId, alias: alias || normalizedAlias, normalizedAlias, locale, acceptancePolicy };
    });
    return this.unpacked;
  }

  spelledLike(other: FootballGridPlayerSpellings): boolean { return this.spelled === other.spelled; }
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

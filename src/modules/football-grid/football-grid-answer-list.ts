import {
  footballGridMatchKey,
  setGridAliasIndex,
  FootballGridNameIndex,
  FootballGridNameIndexOver,
  type FootballGridNameLookup,
} from './football-grid.answer-resolver.js';
import { footballGridEligibilityRepo, FOOTBALL_GRID_LIST_PARTS } from './football-grid-eligibility.repo.js';
import type { FootballGridAliasRecord } from './football-grid.types.js';

/**
 * The names of a judge version (an answer list) in memory. A list is about 900,000 spellings, a few new ones are built
 * every day, and two in a row differ by a handful of footballers: each new one shares with the list before it every
 * footballer whose spellings are the same, and reads that list's indexes past the few who changed. A full copy per list
 * is what filled the servers' memory on 26 December 2026.
 */
type Aliases = readonly FootballGridAliasRecord[];

/** Two whole indexes and the list they were made of. Lists that differ little from it read them too. */
export interface FootballGridSharedIndexes {
  readonly aliasesByPlayer: ReadonlyMap<string, Aliases>;
  readonly aliases: FootballGridNameIndex;
  readonly namesakes: FootballGridNameIndex;
  /** How many names each footballer has among the namesakes (a name no answer can be read as does not count). */
  readonly namesakeCounts: ReadonlyMap<string, number>;
}

export interface FootballGridAnswerListNames {
  aliasesByPlayer: ReadonlyMap<string, Aliases>;
  namesakes: FootballGridNameLookup;
  shared: FootballGridSharedIndexes;
  /** Footballers whose spellings or names are not those of `shared`. */
  changed: number;
  /** The longest the process was busy at one go. */
  maxSliceMs: number;
}

/** From this share of changed footballers on, a list gets whole indexes of its own. */
const MAX_CHANGED = 0.1;
const SLICE_MS = 8;

/** Lets other requests run whenever this much work was done at one go. */
class Slices {
  longest = 0;
  private start = performance.now();
  async pause(): Promise<void> {
    const spent = performance.now() - this.start;
    if (spent < SLICE_MS) return;
    this.longest = Math.max(this.longest, spent);
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.start = performance.now();
  }
  /** After waiting for something else. */
  resume(): void { this.start = performance.now(); }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** A footballer's spellings in one order whatever list they are of: their ids differ from list to list. */
const inOrder = (a: FootballGridAliasRecord, b: FootballGridAliasRecord): number =>
  compare(a.normalizedAlias, b.normalizedAlias) || compare(a.locale, b.locale) || compare(a.acceptancePolicy, b.acceptancePolicy);
const sameSpellings = (a: Aliases, b: Aliases): boolean => a.length === b.length && a.every((alias, i) =>
  alias.normalizedAlias === b[i].normalizedAlias && alias.alias === b[i].alias && alias.locale === b[i].locale && alias.acceptancePolicy === b[i].acceptancePolicy);

function groupByPlayer<T extends { playerId: string }>(rows: readonly T[]): Map<string, T[]> {
  const byPlayer = new Map<string, T[]>();
  for (const row of rows) {
    const list = byPlayer.get(row.playerId);
    if (list) list.push(row);
    else byPlayer.set(row.playerId, [row]);
  }
  return byPlayer;
}

/** `own` over the shared index, or a whole index of its own when too many footballers changed (or nothing is shared). */
async function indexOver(shared: FootballGridNameIndex | null, changed: ReadonlySet<string>, own: FootballGridNameIndex, whole: boolean, slices: Slices): Promise<{ lookup: FootballGridNameLookup; index: FootballGridNameIndex | null }> {
  if (!shared) return { lookup: own, index: own };
  if (!whole) return { lookup: changed.size === 0 ? shared : new FootballGridNameIndexOver(shared, changed, own), index: null };
  const index = new FootballGridNameIndex();
  for (const from of [shared, own]) {
    for (const holder of from.holders()) {
      if (from === own || !changed.has(holder.playerId)) index.add(holder.playerId, holder.raw);
      await slices.pause();
    }
  }
  return { lookup: index, index };
}

/** Of the lists in memory, the one a new list's first footballers are most like (the first of equals). */
function closest(bases: readonly FootballGridSharedIndexes[], first: ReadonlyMap<string, Aliases>): FootballGridSharedIndexes | null {
  let best: { base: FootballGridSharedIndexes; same: number } | null = null;
  for (const base of bases) {
    let same = 0;
    for (const [playerId, spellings] of first) {
      const known = base.aliasesByPlayer.get(playerId);
      if (known && sameSpellings(known, spellings)) same += 1;
    }
    if (!best || same > best.same) best = { base, same };
  }
  return best?.base ?? null;
}

/** Reads a version's names, sharing with the closest of `bases` whatever is the same. */
export async function loadFootballGridAnswerListNames(versionId: string, bases: readonly FootballGridSharedIndexes[]): Promise<FootballGridAnswerListNames> {
  const slices = new Slices();
  let base: FootballGridSharedIndexes | null = null;
  const aliasesByPlayer = new Map<string, Aliases>();
  const newSpellings = new Set<string>();
  const ownAliases = new FootballGridNameIndex();
  for (const part of FOOTBALL_GRID_LIST_PARTS) {
    const rows = await footballGridEligibilityRepo.getAliasesPart(versionId, part);
    slices.resume();
    const players = groupByPlayer(rows);
    for (const spellings of players.values()) spellings.sort(inOrder);
    // The ids of the first range that holds anybody are as good as random: enough to tell the lists apart.
    if (!base && players.size > 0) base = closest(bases, players);
    for (const [playerId, spellings] of players) {
      const known = base?.aliasesByPlayer.get(playerId);
      if (known && sameSpellings(known, spellings)) {
        aliasesByPlayer.set(known[0].playerId, known);
      } else {
        aliasesByPlayer.set(playerId, spellings);
        newSpellings.add(playerId);
        for (const alias of spellings) ownAliases.add(playerId, alias.normalizedAlias);
      }
      await slices.pause();
    }
  }
  if (base) for (const playerId of base.aliasesByPlayer.keys()) if (!aliasesByPlayer.has(playerId)) newSpellings.add(playerId);

  const namesakeCounts = new Map<string, number>();
  const newNames = new Set<string>();
  const ownNamesakes = new FootballGridNameIndex();
  for (const part of FOOTBALL_GRID_LIST_PARTS) {
    const rows = await footballGridEligibilityRepo.getNamesakesPart(versionId, part);
    slices.resume();
    for (const [id, names] of groupByPlayer(rows)) {
      // His id and most of his names are in memory with his spellings already.
      const spellings = aliasesByPlayer.get(id);
      const playerId = spellings?.[0]?.playerId ?? id;
      const readable = names.filter(({ normalized }) => footballGridMatchKey(normalized))
        .map(({ normalized }) => ({ normalized: spellings?.find((spelling) => spelling.normalizedAlias === normalized)?.normalizedAlias ?? normalized }));
      const same = base !== null && base.namesakeCounts.get(playerId) === readable.length && readable.every(({ normalized }) =>
        base.namesakes.get(footballGridMatchKey(normalized))?.some((holder) => holder.playerId === playerId && holder.raw === normalized));
      if (!same) {
        newNames.add(playerId);
        for (const { normalized } of readable) ownNamesakes.add(playerId, normalized);
      }
      namesakeCounts.set(playerId, readable.length);
      await slices.pause();
    }
  }
  if (base) for (const playerId of base.namesakeCounts.keys()) if (!namesakeCounts.has(playerId)) newNames.add(playerId);

  const changed = Math.max(newSpellings.size, newNames.size);
  const whole = base === null || newSpellings.size > MAX_CHANGED * base.aliasesByPlayer.size || newNames.size > MAX_CHANGED * base.namesakeCounts.size;
  const aliases = await indexOver(base?.aliases ?? null, newSpellings, ownAliases, whole, slices);
  const namesakes = await indexOver(base?.namesakes ?? null, newNames, ownNamesakes, whole, slices);
  setGridAliasIndex(aliasesByPlayer, aliases.lookup);
  const shared = whole || !base ? { aliasesByPlayer, aliases: aliases.index!, namesakes: namesakes.index!, namesakeCounts } : base;
  return { aliasesByPlayer, namesakes: namesakes.lookup, shared, changed, maxSliceMs: Math.ceil(slices.longest) };
}

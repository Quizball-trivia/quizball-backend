import { inSlices } from '../../core/index-build.js';
import { foldLatin } from '../../lib/latin-fold.js';
import { currentFootballerNames, holdersOfText, namesPending, type FootballerNames } from '../footballers/footballers.names.js';
import { nameList, readName } from '../name-reader/name-reader.js';
import { JUNIOR } from '../name-reader/name-text.js';
import { normalizeAnswerString } from './answer-normalize.js';

export interface PassChainNamed {
  id: string;
  normalized_aliases: string[];
}

/** Where the chain stands: a name two players share is read as the one that fits this step. */
export interface PassChainStep<Row> {
  /** Shares a club or coach with the chain's current end. */
  links?: (row: Row) => boolean;
  /** Is the target or shares a club or coach with it. */
  reaches?: (row: Row) => boolean;
  /** Already in the chain: a namesake who is not is meant before them. */
  used?: (row: Row) => boolean;
  /** Orders namesakes that all link: the highest is taken. */
  weight?: (row: Row) => number;
  /** Every record of the footballer with this id: the pool's own map, the same on every server. */
  records?: (id: string) => readonly string[];
}

// Stored keys predate the folding of ø, ł, ı …: folded once per row, so both sides compare the same way.
const keysOf = new WeakMap<PassChainNamed, string[]>();
function keys(row: PassChainNamed): string[] {
  let found = keysOf.get(row);
  if (!found) keysOf.set(row, (found = row.normalized_aliases.map(foldLatin)));
  return found;
}

/** Folds every row's names ahead, with pauses: the first answer after each load of the pool did it for thousands at once. */
export const preparePassChainNames = (rows: readonly PassChainNamed[]): Promise<void> => inSlices(rows, (row) => { keys(row); });

export function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]; prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/**
 * One player among several a name fits: the only one that links from the chain's end, else the only one of those that
 * also reaches the target. Several linking are told apart only when the text is a name of each of them (`namesakes`):
 * whoever is taken is then a right answer to this step. A word out of longer names (a first name) stays unknown.
 */
function fitting<Row extends PassChainNamed>(found: readonly Row[], step: PassChainStep<Row>, namesakes = true): Row | null {
  const unique = [...new Map(found.map((row) => [row.id, row])).values()];
  const linking = step.links && unique.length > 1 ? unique.filter(step.links) : [];
  if (linking.length === 0) return onlyMan(unique, step);
  const one = onlyMan(linking, step);
  if (one || !namesakes) return one ?? (step.reaches ? onlyMan(linking.filter(step.reaches), step) : null);
  const { used, reaches } = step;
  const unused = used ? linking.filter((row) => !used(row)) : linking;
  const open = unused.length > 0 ? unused : linking;
  const reaching = reaches ? open.filter(reaches) : [];
  return heaviest(reaching.length > 0 ? reaching : open, step);
}

function heaviest<Row extends PassChainNamed>(rows: readonly Row[], step: PassChainStep<Row>): Row {
  const weight = step.weight ?? (() => 0);
  return rows.reduce((best, row) => {
    const more = weight(row) - weight(best);
    return more > 0 || (more === 0 && row.id < best.id) ? row : best;
  });
}

/** The footballer these rows are, when they are one man (he may be held under several ids); null for nobody or several. */
function onlyMan<Row extends PassChainNamed>(rows: readonly Row[], step: PassChainStep<Row>): Row | null {
  if (rows.length === 0) return null;
  const his = new Set([rows[0].id, ...step.records?.(rows[0].id) ?? []]);
  return rows.every((row) => his.has(row.id)) ? heaviest(rows, step) : null;
}

/** Shorter texts are never read, so a shorter alias key can never be answered. */
export const PASS_CHAIN_MIN_INPUT = 3;

/** Why a text names nobody: several players it may be, or only a first name. */
export type PassChainUnread = 'which_one' | 'surname_needed';
export interface PassChainRead<Row> { row: Row | null; why: PassChainUnread | null }

/**
 * Same tolerance as the web answer matcher: an exact alias (or, failing that, a name the footballer release gives only
 * players of the pool), then a whole-word surname, then 1–2 typos on names ≥ 5 chars with a unique nearest. A name two
 * players share is read against the step (fitting); the tier decides even when that leaves it unknown. A text that is,
 * as typed, a footballer's name is never forgiven as a typo of another one. (The shared reader only gets the players who
 * fit the step, in fitsStep: the table holds records whose Georgian names are other players', and a whole pool is read
 * more loosely than one question's list.)
 */
export function resolvePassChainPlayer<Row extends PassChainNamed>(
  players: readonly Row[],
  text: string,
  step: PassChainStep<Row> = {},
  names: FootballerNames | null = currentFootballerNames(),
): PassChainRead<Row> {
  const his = names && step.records ? withRecords(names, step.records) : names;
  const own = resolveByOwnRules(players, text, step, his);
  return own.row || !his ? own : fitsStep(players, text, step, his) ?? own;
}

const views = new WeakMap<NonNullable<PassChainStep<never>['records']>, { names: FootballerNames; view: FootballerNames }>();
/** The shared names with the pool's own map of who is held twice, whichever release this server has. */
function withRecords(names: FootballerNames, records: (id: string) => readonly string[]): FootballerNames {
  const known = views.get(records);
  if (known?.names === names) return known.view;
  const view = Object.create(names, { player: { value: (id: string) => { const man = names.player?.(id); return man && { ...man, records: records(id) }; } } }) as FootballerNames;
  views.set(records, { names, view });
  return view;
}

/**
 * A text the table's own rules leave open, read by the reader every game shares (name-reader.ts) against the players who
 * fit this step only: by its sound, by the spelling list, or badly misspelt when exactly one of them is that near.
 */
function fitsStep<Row extends PassChainNamed>(players: readonly Row[], text: string, { links, used }: PassChainStep<Row>, names: FootballerNames): PassChainRead<Row> | null {
  if (!links || (normalizeAnswerString(text) ?? '').replace(/ /g, '').length < 4) return null;
  const fit = players.filter((row) => links(row) && !used?.(row));
  if (fit.length === 0) return null;
  const read = readName(nameList(fit.map((row) => ({ names: [], aliases: row.normalized_aliases, pid: row.id })), { people: true }), text, names);
  return read.kind === 'one' ? { row: fit[read.index]!, why: null } : null;
}

function resolveByOwnRules<Row extends PassChainNamed>(
  players: readonly Row[],
  text: string,
  step: PassChainStep<Row>,
  names: FootballerNames | null,
): PassChainRead<Row> {
  const normalized = normalizeAnswerString(text);
  if (!normalized || normalized.length < PASS_CHAIN_MIN_INPUT) return { row: null, why: null };
  const input = foldLatin(normalized);
  const oneOf = (found: readonly Row[], namesakes = true): PassChainRead<Row> => {
    const row = fitting(found, step, namesakes);
    if (row) return { row, why: null };
    const first = found.every((p) => !keys(p).some((key) => key === input || key.endsWith(` ${input}`)));
    return { row, why: first ? 'surname_needed' : 'which_one' };
  };
  const exact = players.filter((p) => keys(p).includes(input));
  if (exact.length > 0) return oneOf(exact);
  if (JUNIOR.has(input)) return { row: null, why: 'surname_needed' };
  // A name the release gives, as typed, only players of the pool; one it also gives an
  // outsider may mean the outsider.
  const own = names?.holders(text) ?? [];
  const holders = names && own.length === 0 ? holdersOfText(names, text) : own;
  const recordsOf = step.records ?? ((id: string): readonly string[] => names?.player?.(id)?.records ?? [id]);
  const ids = new Set(holders.flatMap(recordsOf));
  const inPool = new Set(players.filter((p) => ids.has(p.id)).map((p) => p.id));
  const onlyPool = holders.every((id) => recordsOf(id).some((record) => inPool.has(record)));
  if (own.length > 0 && onlyPool) return oneOf(players.filter((p) => ids.has(p.id)));
  // A text that is, as typed, somebody's own name never stands for several words inside a longer name; nor for a typo,
  // also when its spaces placed anew name somebody who is not in the pool.
  const someone = own.length > 0 || (holders.length > 0 && !players.some((p) => ids.has(p.id)));
  const contained = own.length > 0 && input.includes(' ') ? [] : players.filter((p) => keys(p).some((alias) => alias.startsWith(`${input} `) || alias.endsWith(` ${input}`) || alias.includes(` ${input} `)));
  if (contained.length > 0) return oneOf(contained, false);
  // Spaces never decide: a player's own key typed with other spacing is that key (before the re-spaced holders below,
  // whose ids need not be this game's).
  const spaceless = input.replace(/ /g, '');
  const respaced = own.length > 0 ? [] : players.filter((p) => keys(p).some((key) => key.replace(/ /g, '') === spaceless));
  if (respaced.length > 0) return oneOf(respaced);
  // With its spaces placed anew it names only players of the pool: it is them, never a typo of another one.
  if (own.length === 0 && holders.length > 0 && onlyPool) return oneOf(players.filter((p) => ids.has(p.id)));
  // While the names are loading no typo is forgiven: it cannot be told from somebody else's name yet.
  if (input.length < 4 || someone || namesPending(names, text)) return { row: null, why: null };
  const allowed = (target: string) => (target.length < 5 ? 0 : target.length > 6 ? 2 : 1);
  let best: { rows: Row[]; distance: number } | null = null;
  for (const p of players) {
    for (const alias of keys(p)) {
      const max = allowed(alias);
      if (max === 0 || Math.abs(alias.length - input.length) > max) continue;
      const distance = levenshtein(input, alias);
      if (distance > max) continue;
      if (!best || distance < best.distance) best = { rows: [p], distance };
      else if (distance === best.distance) best.rows.push(p);
    }
  }
  // Two different names equally near is a guess, whatever the step: only a unique nearest counts.
  if (!best) return { row: null, why: null };
  const only = onlyMan(best.rows, step);
  return { row: only, why: only ? null : 'which_one' };
}

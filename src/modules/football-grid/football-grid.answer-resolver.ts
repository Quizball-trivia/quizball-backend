import { NameHolders } from '../../core/name-holders.js';
import { grownNumbers, PackedTexts } from '../../core/packed-texts.js';
import { foldArabic } from '../../lib/arabic-fold.js';
import { currentFootballerNames, holdersOfText, MAX_RESPACED_LETTERS, namesPending, scriptOf, type FootballerNames } from '../footballers/footballers.names.js';
import { NAME_RULES, nameList, mayBeNearest, nearestListed, readName, withoutFirstNames, type NameEntry, type NameList } from '../name-reader/name-reader.js';
import { listedInPlace, mayBePartOfName } from '../name-reader/listed-spelling.js';
import { boundedTypoDistance, compact, normalizeAnswer, PARTICLES } from '../name-reader/name-text.js';
import type {
  FootballGridAliasRecord,
  FootballGridResolvedAnswer,
  FootballGridResolutionDiagnostics,
} from './football-grid.types.js';

export { boundedTypoDistance };

export function normalizeFootballGridAnswer(input: string): string {
  return foldArabic(input.normalize('NFKC'))
    .toLocaleLowerCase('und')
    .replace(/[’'`´]/g, '')
    .replace(/[._,;:!?()[\]{}\-/\\]+/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

export function footballGridTypoDistanceLimit(normalizedInput: string): number {
  if (normalizedInput.length < 4) return 0;
  if (normalizedInput.length <= 7) return 1;
  return 2;
}

/** Keyboard/case equivalence, separate from immutable stored alias keys. */
export function footballGridOrthographicKey(normalized: string): string {
  return normalized.replace(/ı/g, 'i').replace(/ß/g, 'ss').replace(/œ/g, 'oe');
}

/** Letters NFD cannot strip to a base letter, as players type them on a plain keyboard. */
const GRID_LETTER_FOLDS: Record<string, string> = {
  ı: 'i', ß: 'ss', œ: 'oe', æ: 'ae', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ħ: 'h', ŧ: 't', ŋ: 'n', ſ: 's',
};

/**
 * The Grid's comparison key: the keyboard key plus the Nordic/Slavic/Icelandic letters ("Ødvik" typed
 * "Odvik"), with typographic dashes and apostrophes the stored keys keep read as plain ones. Applied to the
 * input and to every stored key alike, so stored keys stay byte-for-byte as published.
 */
export function footballGridMatchKey(normalized: string): string {
  return normalized
    .replace(/[ıßœæøłđðþħŧŋſ]/g, (letter) => GRID_LETTER_FOLDS[letter] ?? letter)
    // Greek final sigma is the same letter as σ (typed either way at a word's end).
    .replace(/ς/g, 'σ')
    .replace(/[‘ʻʼ]/g, '')
    .replace(/[‐‑‒–—―]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface FootballGridPlayerNameRecord {
  playerId: string;
  nameEn: string;
  nameKa: string | null;
  nameRu?: string | null;
  nameEl?: string | null; nameAr?: string | null;
}

/** Suffix forms a name is reasonably typed as: the full normalised name plus
 *  every token suffix ("ramiro funes mori" → "funes mori" → "mori"). Shared by
 *  the Grid and Squad Spin resolvers so the acceptance rule cannot drift. */
export function nameSuffixForms(name: string): string[] {
  const normalized = normalizeFootballGridAnswer(name);
  if (!normalized) return [];
  const tokens = normalized.split(' ');
  const forms: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const form = tokens.slice(i).join(' ');
    if (form.length >= 2) forms.push(form);
  }
  return forms;
}

/** Only name forms long enough that a one-edit neighbour is overwhelmingly a
 *  misspelling of this very name may absorb typos; short forms ("mori", "min")
 *  sit one edit from unrelated real players ("mari", "mina") and stay
 *  exact-only. */
const NAME_FORM_TYPO_MIN_LENGTH = 5;

/**
 * Name forms of a valid answer, en and ka. The alias releases are missing
 * surname aliases for many players (and compound surnames never got one), so
 * typed surnames of valid answers were marked wrong even though the cell's
 * reveal then showed exactly that name. Synthetic candidates carry an empty
 * alias id, persisted as NULL on the claim.
 */
export function footballGridNameFormCandidates(players: FootballGridPlayerNameRecord[]): FootballGridAliasRecord[] {
  const forms: FootballGridAliasRecord[] = [];
  for (const player of players) {
    for (const [name, locale] of [[player.nameEn, 'en'], [player.nameKa, 'ka'], [player.nameRu ?? null, 'ru'], [player.nameEl ?? null, 'el'], [player.nameAr ?? null, 'ar']] as Array<[string | null, 'en' | 'ka' | 'ru' | 'el' | 'ar']>) {
      if (!name) continue;
      for (const form of nameSuffixForms(name)) {
        forms.push({ id: '', playerId: player.playerId, alias: form, normalizedAlias: form, locale, acceptancePolicy: 'exact' });
      }
    }
  }
  return forms;
}

export function boundedLevenshtein(left: string, right: string, limit: number): number {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let rowMin = current[0];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      const value = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[right.length];
}

const PATRONYMIC = /(ович|евич|ьич|овна|евна|ична|инична)$/;

/** One word left out at a time (a surname can look like a patronymic too), then the middle word of three. */
function withoutMiddleName(normalized: string): string[] {
  if (!/\p{Script=Cyrillic}/u.test(normalized)) return [];
  const words = normalized.split(' ');
  if (words.length < 3) return [];
  const without = (skip: number) => words.filter((_, i) => i !== skip).join(' ');
  const readings = words.flatMap((word, i) => (i > 0 && PATRONYMIC.test(word) ? [without(i)] : []));
  if (words.length === 3) readings.push(without(1));
  return [...new Set(readings)];
}

/** Words in a fixed order, so "Surname Name" (the usual order in Russian and Georgian) meets "Name Surname". */
const wordSetKey = (key: string): string | null => {
  const words = key.split(' ');
  return words.length < 2 ? null : [...words].sort().join(' ');
};

/** The text's words in every other order, up to five words (120 lookups); longer texts keep their order only. */
function otherWordOrders(key: string): string[] {
  const words = key.split(' ');
  if (words.length < 2 || words.length > 5) return [];
  const orders = new Set<string>();
  const permute = (rest: string[], taken: string[]): void => {
    if (rest.length === 0) { orders.add(taken.join(' ')); return; }
    rest.forEach((word, i) => permute([...rest.slice(0, i), ...rest.slice(i + 1)], [...taken, word]));
  };
  permute(words, []);
  orders.delete(key);
  return [...orders];
}

/** A footballer's name as some universe knows it: `raw` is the normalised name, before footballGridMatchKey folding. */
export interface FootballGridNamesake {
  playerId: string;
  raw: string;
}

/**
 * Footballers beyond the board, by name. Their names take part in the exact and folded readings like the board's own,
 * so a text that is, as typed, another footballer's name is read as that footballer and never forgiven as a typo of a
 * right answer (a sibling one letter from the answer is a different player, not a slip): the word games' tier-2 veto
 * (footballers.universe.ts pickAmong).
 */
export interface FootballGridNameUniverse {
  holders(matchKey: string): readonly FootballGridNamesake[];
  /** Everything a footballer of the releases is called. */
  spellingsOf?(playerId: string): readonly FootballGridAliasRecord[];
  /** Whether it is the name he goes by, whole. */
  isWholeName?(playerId: string, matchKey: string): boolean;
  /** True while footballers beyond the board are still loading: a typo cannot be told from their names, so none is forgiven. */
  pending?(): boolean;
  /** True once every footballer's name is loaded: only then can a name be said to be one man's. */
  complete?(): boolean;
}

/** Who has a name, by its key. */
export interface FootballGridNameLookup {
  get(key: string): readonly FootballGridNamesake[] | undefined;
}

/** A list holds about a million of these names: kept in blocks of numbers and letters (see NameHolders), told as records when asked. */
export class FootballGridNameIndex implements FootballGridNameLookup {
  /** By key: the numbers of the entries, in the order they were added. */
  private readonly byKey = new NameHolders();
  private entries = 0;
  private players: string[] = [];
  /** The number of each footballer, while names are added. */
  private numbers: Map<string, number> | null = new Map();
  private playerOf = new Int32Array(16);
  /** The name as it was given, by number; -1 when that is the key itself. */
  private rawOf = new Int32Array(16);
  private readonly raws = new PackedTexts();

  get size(): number { return this.byKey.size; }

  get(key: string): readonly FootballGridNamesake[] | undefined {
    return this.byKey.get(key)?.map((entry) => this.entry(entry, key));
  }

  private entry(entry: number, key: string): FootballGridNamesake {
    const raw = this.rawOf[entry];
    return { playerId: this.players[this.playerOf[entry]], raw: raw === -1 ? key : this.raws.at(raw) };
  }

  add(playerId: string, raw: string): void {
    const key = footballGridMatchKey(raw);
    if (!key) return;
    this.numbers ??= new Map(this.players.map((id, n) => [id, n]));
    let player = this.numbers.get(playerId);
    if (player === undefined) this.numbers.set(playerId, (player = this.players.push(playerId) - 1));
    const id = this.byKey.idOf(key);
    if (id >= 0) for (const held of this.byKey.at(id)) if (this.playerOf[held] === player && this.isRaw(held, key, raw)) return;
    const entry = this.entries++;
    if (entry === this.playerOf.length) {
      const length = Math.max(16, entry * 2);
      this.playerOf = grownNumbers(this.playerOf, length);
      this.rawOf = grownNumbers(this.rawOf, length);
    }
    this.playerOf[entry] = player;
    this.rawOf[entry] = raw === key ? -1 : this.raws.push(raw);
    this.byKey.add(key, entry);
  }

  private isRaw(entry: number, key: string, raw: string): boolean {
    return this.rawOf[entry] === -1 ? raw === key : this.raws.is(this.rawOf[entry], raw);
  }

  /** Nothing more is coming: gives back what is only needed to add names, and the room kept for them. */
  finish(): this {
    this.numbers = null;
    this.playerOf = grownNumbers(this.playerOf, this.entries);
    this.rawOf = grownNumbers(this.rawOf, this.entries);
    this.raws.trim();
    this.byKey.trim();
    return this;
  }

  /** Everybody in it, name by name. */
  *holders(): IterableIterator<FootballGridNamesake> {
    for (const key of this.byKey.keys()) yield* this.get(key)!;
  }
}

/**
 * The index of an answer list told as the few differences from another list's: `changed` footballers are read from `own`,
 * everybody else from `base`. Two lists in a row differ by a few names of tens of thousands.
 */
export class FootballGridNameIndexOver implements FootballGridNameLookup {
  constructor(
    private readonly base: FootballGridNameIndex,
    private readonly changed: ReadonlySet<string>,
    private readonly own: FootballGridNameIndex,
  ) {}

  get(key: string): readonly FootballGridNamesake[] | undefined {
    const before = this.base.get(key);
    const kept = before?.some((holder) => this.changed.has(holder.playerId)) ? before.filter((holder) => !this.changed.has(holder.playerId)) : before;
    const own = this.own.get(key);
    if (!own) return kept?.length ? kept : undefined;
    return kept?.length ? [...kept, ...own] : own;
  }
}

export function footballGridNameIndex(names: Iterable<{ playerId: string; normalized: string }>): FootballGridNameIndex {
  return footballGridAddNames(new FootballGridNameIndex(), names);
}

export function footballGridAddNames(index: FootballGridNameIndex, names: Iterable<{ playerId: string; normalized: string }>): FootballGridNameIndex {
  for (const { playerId, normalized } of names) index.add(playerId, normalized);
  return index;
}

type AliasesByPlayer = ReadonlyMap<string, readonly FootballGridAliasRecord[]>;
const releaseIndexes = new WeakMap<AliasesByPlayer, FootballGridNameLookup>();

/** The loader of an answer list has its index ready: answers read it instead of building one. */
export function setGridAliasIndex(aliasesByPlayer: AliasesByPlayer, index: FootballGridNameLookup): void {
  releaseIndexes.set(aliasesByPlayer, index);
}

function releaseIndex(aliasesByPlayer: AliasesByPlayer): FootballGridNameLookup {
  const known = releaseIndexes.get(aliasesByPlayer);
  if (known) return known;
  const index = new FootballGridNameIndex();
  for (const [playerId, aliases] of aliasesByPlayer) {
    for (const alias of aliases) index.add(playerId, alias.normalizedAlias);
  }
  index.finish();
  releaseIndexes.set(aliasesByPlayer, index);
  return index;
}

/** The universe as it stands now, kept for one command: a background reload cannot change a re-reading of the same answer. */
export function footballGridUniverseSnapshot(universe: FootballGridNameUniverse): FootballGridNameUniverse {
  const seen = new Map<string, readonly FootballGridNamesake[]>();
  const pending = universe.pending?.() ?? false;
  const complete = universe.complete?.() ?? false;
  return {
    holders(matchKey) {
      let holders = seen.get(matchKey);
      if (!holders) seen.set(matchKey, (holders = universe.holders(matchKey)));
      return holders;
    },
    spellingsOf: (playerId) => universe.spellingsOf?.(playerId) ?? [],
    isWholeName: (playerId, matchKey) => universe.isWholeName?.(playerId, matchKey) ?? false,
    pending: () => pending,
    complete: () => complete,
  };
}

/**
 * Every footballer of the Grid alias releases a board reads (indexed once per release map, cached by identity), plus
 * `more` (football-grid-namesakes.ts: every footballer's name).
 */
export function footballGridNameUniverse(
  releases: Iterable<AliasesByPlayer>,
  more?: FootballGridNameUniverse | null,
): FootballGridNameUniverse {
  const lists = [...new Set(releases)];
  const indexes = lists.map(releaseIndex);
  return {
    holders(matchKey) {
      const found = indexes.flatMap((index) => index.get(matchKey) ?? []);
      return more ? [...found, ...more.holders(matchKey)] : found;
    },
    spellingsOf: (playerId) => lists.flatMap((aliases) => aliases.get(playerId) ?? []),
    isWholeName: (playerId, matchKey) => (more?.holders(matchKey) ?? []).some((holder) => holder.playerId === playerId),
    pending: () => more?.pending?.() ?? false,
    complete: () => more?.complete?.() ?? false,
  };
}

interface Entry {
  alias: FootballGridAliasRecord;
  key: string;
  /** See wordSetKey. */
  wordSet: string | null;
  /** Which letters the key has, one bit each (letters 32 apart share one): see lettersFit. */
  letters: number;
}

/** A board's spellings, footballer by footballer. The lists are shared by every board that has him. */
type EntryIndex = readonly (readonly Entry[])[];

function lettersOf(key: string): number {
  let letters = 0;
  for (let i = 0; i < key.length; i += 1) letters |= 1 << (key.charCodeAt(i) & 31);
  return letters;
}

/** False only for texts more than `limit` slips apart: one slip takes away or brings in at most two letters. */
function lettersFit(one: number, other: number, limit: number): boolean {
  let differ = one ^ other;
  for (let allowed = 2 * limit; differ !== 0; allowed -= 1) {
    if (allowed === 0) return false;
    differ &= differ - 1;
  }
  return true;
}

function entriesOf(aliases: readonly FootballGridAliasRecord[]): Entry[] {
  const entries: Entry[] = [];
  for (const alias of aliases) {
    const key = footballGridMatchKey(alias.normalizedAlias);
    if (!key) continue;
    const wordSet = wordSetKey(key);
    entries.push({ alias, key, wordSet: wordSet === key ? key : wordSet, letters: lettersOf(key) });
  }
  return entries;
}

/** The board's spellings that are the text, and those with its words in any order. */
function spellingsLike(indexes: readonly EntryIndex[], key: string, wordSet: string | null): { named: FootballGridAliasRecord[]; reordered: FootballGridAliasRecord[] } {
  const [named, reordered]: FootballGridAliasRecord[][] = [[], []];
  for (const index of indexes) {
    for (const entries of index) {
      for (const entry of entries) {
        if (entry.key === key) named.push(entry.alias);
        if (wordSet !== null && entry.wordSet === wordSet) reordered.push(entry.alias);
      }
    }
  }
  return { named, reordered };
}

/** The spellings up to `limit` letters longer or shorter that `near` lets through, by key: added to `found`, in the board's order. */
function addNearKeys(found: Map<string, Entry[]>, index: EntryIndex, text: string, limit: number, near: (key: string) => boolean): Map<string, Entry[]> {
  const letters = lettersOf(text);
  for (const entries of index) {
    for (const entry of entries) {
      if (Math.abs(entry.key.length - text.length) > limit || !lettersFit(letters, entry.letters, limit)) continue;
      const same = found.get(entry.key);
      if (same) same.push(entry);
      else if (near(entry.key)) found.set(entry.key, [entry]);
    }
  }
  return found;
}

// Board content (its alias array and its names array) is cached per board/match: the index work runs once per board.
const aliasIndexes = new WeakMap<readonly FootballGridAliasRecord[], EntryIndex>();
const formIndexes = new WeakMap<readonly FootballGridPlayerNameRecord[], EntryIndex>();

function cachedIndex<T extends object>(cache: WeakMap<T, EntryIndex>, source: T, build: () => readonly FootballGridAliasRecord[]): EntryIndex {
  let index = cache.get(source);
  if (!index) cache.set(source, (index = [entriesOf(build())]));
  return index;
}

/** Work between two pauses of FootballGridSharedSpellings.prepare. */
const PREPARE_SLICE_MS = 4;

const NO_ALIASES: readonly FootballGridAliasRecord[] = [];
/** By the footballer's own list of spellings and his names record: gone with them, and shared by every answer list that shares those. */
const publishedOf = new WeakMap<readonly FootballGridAliasRecord[], readonly Entry[]>();
const formsOf = new WeakMap<FootballGridPlayerNameRecord, readonly Entry[]>();

/**
 * The spellings of an answer list's footballers, worked out once per footballer: thousands of boards list the same men,
 * and working them out again for each board cost it megabytes and stopped the process for its first answer.
 */
export class FootballGridSharedSpellings {
  constructor(private readonly aliasesByPlayer: AliasesByPlayer) {}

  /** The spellings of these footballers. Reading them for the first time is work, so other requests run in between. */
  async of(playerIds: readonly string[]): Promise<FootballGridAliasRecord[]> {
    const aliases: FootballGridAliasRecord[] = [];
    let start = performance.now();
    for (const playerId of playerIds) {
      for (const alias of this.aliasesByPlayer.get(playerId) ?? NO_ALIASES) aliases.push(alias);
      if (performance.now() - start > PREPARE_SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        start = performance.now();
      }
    }
    return aliases;
  }

  /** Before a board's first answer, letting other requests run in between. Both arrays keep their identity: answers are read by them. */
  async prepare(aliases: readonly FootballGridAliasRecord[], players: readonly FootballGridPlayerNameRecord[]): Promise<void> {
    let start = performance.now();
    const published: Array<readonly Entry[]> = [];
    const forms: Array<readonly Entry[]> = [];
    for (const player of players) {
      const spelled = this.aliasesByPlayer.get(player.playerId) ?? NO_ALIASES;
      let own = publishedOf.get(spelled);
      let ownForms = formsOf.get(player);
      if (!own || !ownForms) {
        if (!own) publishedOf.set(spelled, (own = entriesOf(spelled)));
        if (!ownForms) formsOf.set(player, (ownForms = entriesOf(footballGridNameFormCandidates([player]))));
        if (performance.now() - start > PREPARE_SLICE_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          start = performance.now();
        }
      }
      published.push(own);
      forms.push(ownForms);
    }
    aliasIndexes.set(aliases, published);
    formIndexes.set(players, forms);
  }
}

function diagnostics(
  reason: FootballGridResolutionDiagnostics['reason'],
  method: FootballGridResolutionDiagnostics['method'],
  candidates: Array<{ playerId: string }> = [],
  cellCandidateCount = 0,
): FootballGridResolvedAnswer['diagnostics'] {
  const ids = [...new Set(candidates.map((candidate) => candidate.playerId))].sort();
  return {
    version: 1, reason, method, candidatePlayerIds: ids.slice(0, 20),
    candidateCount: ids.length, candidatesTruncated: ids.length > 20, cellCandidateCount,
  };
}

type Method = Exclude<FootballGridResolutionDiagnostics['method'], 'none'>;

/** "Ph" for "f" is two letters apart. */
const BORROWED_DISTANCE = 2;

const shownNames = (player: FootballGridPlayerNameRecord): string[] =>
  [player.nameEn, player.nameKa, player.nameRu, player.nameEl, player.nameAr].filter((name): name is string => !!name);

const ownNames = (player: FootballGridPlayerNameRecord): string[] =>
  shownNames(player).map((name) => footballGridMatchKey(normalizeFootballGridAnswer(name)));

/**
 * A spelling can be one footballer's whole name and, as an extra accepted spelling, also stand for another whose own
 * name is nearly the same. With the first right for the cell, the text means him. A footballer whose own name has those
 * words in it (a shared first name or surname), or who goes by them (a nickname, nothing like his name), is as good a
 * reading and stays. Latin letters only: other alphabets write one and the same name in several ways ("Ronaldo" and
 * "Ronaldu" in Georgian), so there it proves nothing.
 */
function withoutBorrowedSpellings(
  candidates: FootballGridAliasRecord[],
  players: readonly FootballGridPlayerNameRecord[],
  validRank: ReadonlyMap<string, number>,
): FootballGridAliasRecord[] {
  const ids = new Set(candidates.map((alias) => alias.playerId));
  if (ids.size < 2) return candidates;
  const namesById = new Map(players.filter((player) => ids.has(player.playerId)).map((player) => [player.playerId, ownNames(player)]));
  const words = (key: string): string => key.split(' ').sort().join(' ');
  const keyOf = (alias: FootballGridAliasRecord): string => words(footballGridMatchKey(alias.normalizedAlias));
  const owned = new Set(candidates.filter((alias) => validRank.has(alias.playerId)
    && /^[\p{Script=Latin}\d ]+$/u.test(keyOf(alias)) && namesById.get(alias.playerId)?.some((name) => words(name) === keyOf(alias))).map(keyOf));
  if (owned.size === 0) return candidates;
  return candidates.filter((alias) => {
    const key = keyOf(alias);
    const names = namesById.get(alias.playerId);
    if (!owned.has(key) || !names) return true;
    const shares = names.some((name) => key.split(' ').every((word) => name.split(' ').includes(word)));
    return shares || !names.some((name) => boundedLevenshtein(key, words(name), BORROWED_DISTANCE) <= BORROWED_DISTANCE);
  });
}

/**
 * The first in the cell's order, unless another is at least twice as well known: that order puts the board's own known
 * answers first, and close counts say nothing about whom people mean.
 */
function clearlyBestKnown<T extends { playerId: string | null }>(inCellOrder: T[], known: (id: string) => number): T {
  const best = inCellOrder.reduce((a, b) => (known(b.playerId!) > known(a.playerId!) ? b : a));
  return known(best.playerId!) >= 2 * known(inCellOrder[0].playerId!) ? best : inCellOrder[0];
}

/**
 * Several footballers right for the cell answer to the typed name (a surname two qualifying players share): every one of
 * them is right, so the best known is credited, as Squad Spin does: among well-known ones whose whole name it is,
 * if any, else among all, the clearly best known by `renown`. Only while none of them is used yet: once one is, the
 * name may well mean that one again, and the player is asked for more (free) instead of being handed the other.
 */
function classifyCandidates(input: {
  candidates: FootballGridAliasRecord[];
  validRank: Map<string, number>;
  usedPlayerIds: Set<string>;
  normalizedInput: string;
  method: Method;
  players: readonly FootballGridPlayerNameRecord[];
  renown?: ReadonlyMap<string, number>;
}): FootballGridResolvedAnswer {
  // One record per player, a published alias (it has an id) over a name form or a universe name.
  const byPlayer = new Map<string, FootballGridAliasRecord>();
  for (const alias of withoutBorrowedSpellings(input.candidates, input.players, input.validRank)) {
    if (!input.validRank.has(alias.playerId)) continue;
    const kept = byPlayer.get(alias.playerId);
    if (!kept || (!kept.id && alias.id)) byPlayer.set(alias.playerId, alias);
  }
  const known = (id: string): number => input.renown?.get(id) ?? 0;
  const wholeName = new Set<string>();
  if (byPlayer.size > 1) {
    const words = (key: string): string => wordSetKey(key) ?? key;
    const typed = words(footballGridMatchKey(input.normalizedInput));
    for (const player of input.players) {
      if (byPlayer.has(player.playerId) && known(player.playerId) > LITTLE_KNOWN && ownNames(player).some((name) => words(name) === typed)) wholeName.add(player.playerId);
    }
  }
  // More footballers carry the name than the diagnostics list: all of them are told, whatever the verdict, so a tapped
  // one is found among them.
  const namesakes = (read: { candidatesTruncated?: boolean }) => (read.candidatesTruncated ? { namesakeIds: [...new Set(input.candidates.map((alias) => alias.playerId))] } : {});
  const cellCandidates = [...byPlayer.values()].sort((a, b) => input.validRank.get(a.playerId)! - input.validRank.get(b.playerId)!);

  if (cellCandidates.length === 0) {
    const read = diagnostics('recognized_not_in_cell', input.method, input.candidates);
    return { outcome: 'wrong', playerId: null, aliasId: null, normalizedInput: input.normalizedInput, diagnostics: read, ...namesakes(read) };
  }
  const usedCount = cellCandidates.filter((alias) => input.usedPlayerIds.has(alias.playerId)).length;
  if (usedCount > 0 && usedCount < cellCandidates.length) {
    return { outcome: 'ambiguous', playerId: null, aliasId: null, normalizedInput: input.normalizedInput,
      diagnostics: diagnostics('multiple_cell_candidates', input.method, input.candidates, cellCandidates.length), ...namesakes(diagnostics('multiple_cell_candidates', input.method, input.candidates, cellCandidates.length)) };
  }
  const candidate = clearlyBestKnown(wholeName.size > 0 ? cellCandidates.filter((alias) => wholeName.has(alias.playerId)) : cellCandidates, known);
  const method = !candidate.id && (input.method === 'exact' || input.method === 'orthographic') ? 'name_form' : input.method;
  if (usedCount > 0) {
    return { outcome: 'already_used', playerId: candidate.playerId, aliasId: candidate.id || null, normalizedInput: input.normalizedInput,
      diagnostics: diagnostics('player_already_used', method, input.candidates, cellCandidates.length), ...namesakes(diagnostics('player_already_used', method, input.candidates, cellCandidates.length)) };
  }
  return { outcome: 'correct', playerId: candidate.playerId, aliasId: candidate.id || null, normalizedInput: input.normalizedInput,
    diagnostics: diagnostics('accepted', method, input.candidates, cellCandidates.length), ...namesakes(diagnostics('accepted', method, input.candidates, cellCandidates.length)) };
}

const universeRecord = (holder: FootballGridNamesake): FootballGridAliasRecord =>
  ({ id: '', playerId: holder.playerId, alias: holder.raw, normalizedAlias: holder.raw, locale: 'en', acceptancePolicy: 'exact' });

/** Up to this renown a footballer is little known; above it nobody is taken for somebody else. */
export const LITTLE_KNOWN = 10;
const SLIP_MIN_LENGTH = 6;

/** Up to one slip, the first letter kept: of every word, or of the whole text where a space came or went. */
function slipDistance(text: string, name: string): number {
  if (text[0] !== name[0]) return Infinity;
  const [typed, listed] = [text.split(' '), name.split(' ')];
  if (typed.length === listed.length && typed.some((word, i) => word[0] !== listed[i][0])) return Infinity;
  const distance = boundedTypoDistance(text, name, 1);
  return distance > 1 ? Infinity : distance;
}

/** First letters people write for one another when they only heard the name. */
const SOUND_ALIKE = ['ckq', 'ijy', 'gj', 'vw', 'szx', 'ქკყ', 'თტ', 'ფპ', 'ცძწ', 'ჩჭ', 'ჟჯ', 'ვუ', 'ხჰ', 'еэ', 'ий', 'ву', 'гх'];
const soundsAlike = (a: string, b: string): boolean =>
  a[0] === b[0] || SOUND_ALIKE.some((letters) => letters.includes(a[0]) && letters.includes(b[0]));
/** Every word of it, where both have as many ("van Dorck"). */
const startsAlike = (text: string, name: string): boolean => {
  const [typed, listed] = [text.split(' '), name.split(' ')];
  return typed.length === listed.length ? typed.every((word, i) => soundsAlike(word, listed[i])) : soundsAlike(text, name);
};

interface FootballGridAnswerInput {
  submittedText: string;
  /** The board's aliases. Keep the array's identity stable per board: its index is cached on it. */
  aliases: readonly FootballGridAliasRecord[];
  /** The board's known answers first: the first who answers to the typed name is credited, unless `renown` clearly names another. */
  validPlayerIds: Iterable<string>;
  boardPlayerIds: Iterable<string>;
  usedPlayerIds: Iterable<string>;
  /** The right answers' names: read only without `boardPlayerNames`. */
  validPlayerNames?: FootballGridPlayerNameRecord[];
  /**
   * Every board player's names (stable identity per board, its index is cached on it): other board players' name forms
   * then compete with the right answers' in the exact and typo readings. Without it only the valid names are read.
   */
  boardPlayerNames?: readonly FootballGridPlayerNameRecord[];
  /** Footballers beyond the board. Without it a typo is judged against the board only. */
  universe?: FootballGridNameUniverse;
  /**
   * How well known each footballer is (football-grid-eligibility.repo.ts getRenown). With it, a text that is a
   * little-known footballer's name outside the square is read as a slip for a much better-known right answer one letter away,
   * and a name several right answers share is credited to the one clearly best known.
   */
  renown?: ReadonlyMap<string, number>;
  /** A slip as near to a right answer as to somebody else's name is the right answer (daily and solo: nobody loses by it). */
  squareDecidesSlips?: boolean;
  /** Internal: a re-reading of a shortened text never forgives typos on top. */
  exactOnly?: boolean;
  /** Every footballer as the shared reader knows them (readAsWellKnown); the process's own when left out, null for none. */
  names?: FootballerNames | null;
}

/** What one text found on the board: read twice, looked for once. */
interface Found {
  like?: ReturnType<typeof spellingsLike>;
  near?: Map<string, Entry[]>;
}

/**
 * The text read as it stands, and when that gives no right answer read once more past the little-known footballers who
 * only share a surname or nickname with it, or are merely spelt like it: a list holds tens of thousands of them, and
 * nobody who types a famous surname means one of them. The credit then goes to a well-known right answer only, and a
 * little-known footballer's whole name still stands as typed.
 */
export function resolveFootballGridAnswer(input: FootballGridAnswerInput): FootballGridResolvedAnswer {
  const names = input.names === undefined ? currentFootballerNames() : input.names;
  const plain = readAnywhere(input, names);
  const read = names && isRefusal(plain) ? readInPlace(input, plain, names) : plain;
  return names && read.outcome === 'wrong' ? readAsNearest(input, read, names) : read;
}

interface SquareList { men: readonly FootballGridPlayerNameRecord[]; list: NameList; players: readonly FootballGridPlayerNameRecord[]; renown: ReadonlyMap<string, number> }
/** By the square's own right answers, then by alphabet: gone with the square. */
const squareLists = new WeakMap<Iterable<string> & object, Map<string, SquareList>>();
/**
 * The lists in there, oldest first. Hundreds of boards are held at once, and a list for every square would fill the memory:
 * the names of all lists together are limited, for they are what a list weighs (about 1.1 KB each).
 */
const listsKept: Array<{ square: WeakRef<Iterable<string> & object>; script: string; list: WeakRef<SquareList>; names: number }> = [];
const NAMES_KEPT = 30_000;
let namesKept = 0;

/** The well-known footballers right for a square, by their names in the alphabet typed and in Latin, which says who each is. */
function squareList(input: FootballGridAnswerInput, renown: ReadonlyMap<string, number>, script: string): SquareList {
  const players = input.boardPlayerNames ?? input.validPlayerNames ?? [];
  const square = input.validPlayerIds as Iterable<string> & object;
  const kept = squareLists.get(square)?.get(script);
  if (kept && kept.players === players && kept.renown === renown) return kept;
  const valid = new Set(input.validPlayerIds);
  const men = players.filter((player) => valid.has(player.playerId) && (renown.get(player.playerId) ?? 0) > LITTLE_KNOWN);
  const entries = men.map((player): NameEntry => ({ names: shownNames(player).filter((name) => name === player.nameEn || scriptOf(name) === script) }));
  const made: SquareList = { men, list: nameList(entries, { people: true }), players, renown };
  const count = entries.reduce((sum, entry) => sum + entry.names.length, 1);
  if (count > NAMES_KEPT) return made;
  listsKept.push({ square: new WeakRef(square), script, list: new WeakRef(made), names: count });
  namesKept += count;
  while (namesKept > NAMES_KEPT) {
    const oldest = listsKept.shift()!;
    namesKept -= oldest.names;
    const held = squareLists.get(oldest.square.deref() ?? []);
    // (Not a newer list of the same square.)
    if (held && held.get(oldest.script) === oldest.list.deref()) held.delete(oldest.script);
  }
  squareLists.set(square, (squareLists.get(square) ?? new Map<string, SquareList>()).set(script, made));
  return made;
}

/**
 * Last, a text that is nobody's name: the one well-known footballer right for the square it is clearly nearest to
 * (`nearestListed`, as in the games with a list of their own). Finished names only: half a name is a guess, and here it
 * would win a square from somebody.
 */
function readAsNearest(input: FootballGridAnswerInput, read: FootballGridResolvedAnswer, names: FootballerNames): FootballGridResolvedAnswer {
  const { renown, universe } = input;
  const text = input.submittedText.normalize('NFKC');
  if (!renown || !universe || input.exactOnly || universe.pending?.() || !mayBeNearest(text, names)) return read;
  // Named elsewhere, or a slip near a well-known footballer who is not right here: it is his.
  const { reason, candidatePlayerIds, candidatesTruncated } = read.diagnostics;
  if (reason !== 'no_matching_alias' && !(reason === 'nearest_typo_not_in_cell' && !candidatesTruncated && candidatePlayerIds.every((id) => (renown.get(id) ?? 0) <= LITTLE_KNOWN))) return read;
  const { men, list } = squareList(input, renown, scriptOf(text));
  const at = nearestListed(list, text, names, { finished: true });
  if (at === null) return read;
  return classifyCandidates({
    candidates: [universeRecord({ playerId: men[at].playerId, raw: read.normalizedInput })],
    validRank: new Map([[men[at].playerId, 0]]), usedPlayerIds: new Set(input.usedPlayerIds), normalizedInput: read.normalizedInput,
    method: 'safe_typo', players: men, renown,
  });
}

function readAnywhere(input: FootballGridAnswerInput, names: FootballerNames | null): FootballGridResolvedAnswer {
  const read = readAsListed(input);
  return read.outcome === 'wrong' && read.normalizedInput && names ? readAsWellKnown(input, read, names) : read;
}

/** Nobody right for the square, or only a slip near one of them and near somebody else. */
const isRefusal = ({ outcome, diagnostics: { reason } }: FootballGridResolvedAnswer): boolean =>
  (outcome === 'wrong' && reason !== 'empty_input') || reason === 'multiple_typo_candidates';

/**
 * A refused text that is listed for a footballer only where he is right (`listedInPlace`), whoever outside the square it was
 * taken for. Everybody right for the square is as right as he is, so another of that name does not stop it; only one who is
 * played already does, as with any shared name: the player may mean that one again, and is asked for more.
 */
function readInPlace(input: FootballGridAnswerInput, read: FootballGridResolvedAnswer, names: FootballerNames): FootballGridResolvedAnswer {
  const { universe } = input;
  if (!names.inPlace?.(input.submittedText).length || !names.player || !universe || input.exactOnly || !universe.complete?.()) return read;
  const valid = new Set(input.validPlayerIds);
  const used = new Set(input.usedPlayerIds);
  const board = input.boardPlayerNames ?? input.validPlayerNames ?? [];
  const keyOf = (name: string): string => footballGridMatchKey(normalizeFootballGridAnswer(name));
  // A footballer the release has under another id than the board is found by his name: whose whole name it is, of everybody,
  // when he is right here. Not who has it as a nickname, and nobody when two men are called so: whose text it is cannot be told.
  const theOneCalled = (key: string): string | null => {
    const called = [...new Set((key ? universe.holders(key) : []).map((holder) => holder.playerId))]
      .filter((id) => universe.isWholeName?.(id, key) || board.some((player) => player.playerId === id && keyOf(player.nameEn) === key));
    return called.length === 1 && valid.has(called[0]!) ? called[0]! : null;
  };
  const mine = (pids: readonly string[]) => pids.flatMap((pid) => (valid.has(pid) ? pid : theOneCalled(keyOf(names.player!(pid)?.name ?? '')) ?? []));
  const his = listedInPlace(names, input.submittedText, { mine });
  if (his.length === 0) return read;
  // Written without its spaces it may be the name of another one who is right here: then it means him, not this one.
  const text = compact(normalizeAnswer(input.submittedText));
  const plain = readAnywhere({ ...input, submittedText: text }, names);
  if (plain.playerId !== null && !his.includes(plain.playerId)) return read;
  const everywhere = new Set(mine((names.spelled?.(text) ?? []).flatMap((pid) => names.player!(pid)?.records ?? [pid])));
  const played = board.filter((player) => used.has(player.playerId) && valid.has(player.playerId)
    && (everywhere.has(player.playerId) || [...ownNames(player), ...(universe.spellingsOf?.(player.playerId) ?? []).map((alias) => alias.alias)].some((name) => mayBePartOfName(name, text))));
  const meant = new Set([...his, ...played.map((player) => player.playerId)]);
  return classifyCandidates({
    candidates: [...meant].map((playerId) => universeRecord({ playerId, raw: read.normalizedInput })),
    validRank: new Map([...valid].map((id, i) => [id, i])), usedPlayerIds: used, normalizedInput: read.normalizedInput,
    method: 'safe_typo', players: board.filter((player) => meant.has(player.playerId)), renown: input.renown,
  });
}

function readAsListed(input: FootballGridAnswerInput): FootballGridResolvedAnswer {
  const found: Found = {};
  const read = readAnswer(input, found, false);
  if (read.outcome === 'correct' || read.outcome === 'already_used' || !input.renown || read.diagnostics.candidateCount === 0) return read;
  const past = readAnswer(input, found, true);
  // The right answer played already: he is said to be, and one more right answer of that name asks for more, as ever.
  const played = past.outcome === 'already_used' || past.diagnostics.reason === 'multiple_cell_candidates';
  return past.outcome === 'correct' || (read.outcome === 'wrong' && played) ? past : read;
}

/** Words that open a surname and are also first names ("Ben", "Van"). */
const PARTICLES_AND_FIRST_NAMES = new Set('ben bin al el san mac di le do den da van ვან ван βαν فان ლე დო დენ და ле до ден да λε ντο ντεν ντα لو دو دن دا ბენ ბინ ალ ელ სან მაკ დი бен бин аль эль сан мак ди μπεν μπιν αλ ελ σαν μακ ντι بن سان ماك'.split(' '));

/**
 * A refused text read once more by the reader the other games share (name-reader.ts), which also compares names by their
 * sound: the well-known footballers it is near are looked up among all, and those right for the square are its list. That
 * reader keeps the text from them when it is a known footballer's name or nearer to one.
 */
function readAsWellKnown(input: FootballGridAnswerInput, read: FootballGridResolvedAnswer, names: FootballerNames): FootballGridResolvedAnswer {
  const { renown, universe } = input;
  const text = input.submittedText.normalize('NFKC');
  if (!renown || !universe || input.exactOnly || universe.pending?.() || !names.player || namesPending(names, text)) return read;
  const known = (id: string): number => renown.get(id) ?? 0;
  const keyOf = (name: string): string => footballGridMatchKey(normalizeFootballGridAnswer(name));
  const spelledSo = (id: string): Set<string> => new Set((universe.spellingsOf?.(id) ?? []).map((alias) => footballGridMatchKey(alias.normalizedAlias)));
  const matchKey = footballGridMatchKey(read.normalizedInput);
  const valid = new Set(input.validPlayerIds);

  // The well-known men right for the square it is near, by the name the release has for them: a nickname two men share links nobody.
  const pidOf = new Map<string, string>();
  for (const pid of [...names.spelled?.(text) ?? [], ...(names.heard?.(text) ?? []).map((man) => man.pid), ...(names.near?.(text) ?? []).map((man) => man.pid)]) {
    const key = keyOf(names.player(pid)?.name ?? '');
    for (const { playerId } of key ? universe.holders(key) : []) {
      if (valid.has(playerId) && known(playerId) > LITTLE_KNOWN && !pidOf.has(playerId)) pidOf.set(playerId, pid);
    }
  }
  if (pidOf.size === 0) return read;

  // A first name and surname that are somebody's, also typed as one word, are his however little known he is; they name
  // others only of his very name.
  const words = matchKey.split(' ');
  // Too long to be looked for as a joined name: whose it is cannot be told.
  if (words.length === 1 && matchKey.length > MAX_RESPACED_LETTERS) return read;
  const whole = words.length > 1 && (!PARTICLES.has(words[0]) || PARTICLES_AND_FIRST_NAMES.has(words[0]));
  const called = whole ? [matchKey, ...(words.length <= 3 ? otherWordOrders(matchKey) : [])].flatMap((key) => universe.holders(key)).filter((holder) => !valid.has(holder.playerId)) : [];
  const owners = whole || (words.length === 1 && universe.holders(matchKey).length === 0 && names.holders(text).length === 0) ? holdersOfText(names, text) : [];
  const calledKeys = new Set([...called.flatMap((holder) => [...spelledSo(holder.playerId)]), ...owners.map((pid) => keyOf(names.player!(pid)?.name ?? ''))]);
  // Anybody else it names as typed gives way only to a man twice as well known, and never when he is well known himself.
  const outside = read.diagnostics.reason === 'recognized_not_in_cell' ? Math.max(0, ...(read.namesakeIds ?? read.diagnostics.candidatePlayerIds).map(known)) : 0;
  if (outside >= NAME_RULES.wellKnown) return read;

  const men = (input.boardPlayerNames ?? input.validPlayerNames ?? []).filter((player) => pidOf.has(player.playerId) && outside * 2 <= known(player.playerId)
    && ((called.length === 0 && owners.length === 0) || ownNames(player).some((name) => name.includes(' ') && calledKeys.has(name))));
  if (men.length === 0) return read;
  const entries = men.map((player): NameEntry => {
    const own = shownNames(player);
    return { pid: pidOf.get(player.playerId)!, names: own, aliases: withoutFirstNames(own, (universe.spellingsOf?.(player.playerId) ?? []).map((alias) => alias.alias)) };
  });
  const reading = readName(nameList(entries, { people: true }), text, names);
  const meant = reading.kind === 'one' ? [reading.index] : reading.kind === 'several' ? reading.indexes : [];
  if (meant.length === 0) return read;
  return classifyCandidates({
    candidates: meant.map((i) => universeRecord({ playerId: men[i].playerId, raw: read.normalizedInput })),
    validRank: new Map([...valid].map((id, i) => [id, i])), usedPlayerIds: new Set(input.usedPlayerIds), normalizedInput: read.normalizedInput,
    method: 'safe_typo', players: men, renown,
  });
}

function readAnswer(input: FootballGridAnswerInput, found: Found, pastLittleKnown: boolean): FootballGridResolvedAnswer {
  const normalizedInput = normalizeFootballGridAnswer(input.submittedText);
  if (!normalizedInput) {
    return { outcome: 'wrong', playerId: null, aliasId: null, normalizedInput, diagnostics: diagnostics('empty_input', 'none') };
  }
  const validRank = new Map<string, number>();
  for (const playerId of input.validPlayerIds) if (!validRank.has(playerId)) validRank.set(playerId, validRank.size);
  const usedPlayerIds = new Set(input.usedPlayerIds);
  const matchKey = footballGridMatchKey(normalizedInput);
  const indexes = [
    cachedIndex(aliasIndexes, input.aliases, () => input.aliases),
    input.boardPlayerNames
      ? cachedIndex(formIndexes, input.boardPlayerNames, () => footballGridNameFormCandidates([...input.boardPlayerNames!]))
      : [entriesOf(footballGridNameFormCandidates(input.validPlayerNames ?? []))],
  ];
  const players = input.boardPlayerNames ?? input.validPlayerNames ?? [];
  const isLittleKnown = (alias: FootballGridAliasRecord): boolean => (input.renown?.get(alias.playerId) ?? 0) <= LITTLE_KNOWN;
  /**
   * Part of a longer name of his: a surname, a first name. With no longer one known it is his whole name, and so is the
   * name he goes by, however long the one in his passport; one word of a longer name never is.
   */
  const isPartOfName = (alias: FootballGridAliasRecord): boolean => {
    const own = footballGridMatchKey(alias.normalizedAlias);
    if (own.includes(' ') && (input.universe?.isWholeName?.(alias.playerId, own)
      || players.some((player) => player.playerId === alias.playerId && ownNames(player).includes(own)))) return false;
    const key = ` ${own} `;
    const longer = (name: string): boolean => name.length + 2 > key.length && ` ${name} `.includes(key);
    return (input.universe?.spellingsOf?.(alias.playerId) ?? []).some((other) => longer(footballGridMatchKey(other.normalizedAlias)))
      || players.some((player) => player.playerId === alias.playerId && ownNames(player).some(longer));
  };
  /** Whether a spelling takes part: see resolveFootballGridAnswer. */
  const counts = (alias: FootballGridAliasRecord): boolean =>
    !pastLittleKnown || validRank.has(alias.playerId) || !isLittleKnown(alias) || !isPartOfName(alias);
  const classify = (candidates: FootballGridAliasRecord[], method: Method) =>
    classifyCandidates({ candidates, validRank, usedPlayerIds, normalizedInput, method, players, renown: input.renown });

  // Exact identity first, then keyboard-folded variants (Turkish ı, ß, ø, æ, ł…): a weaker fidelity never reinterprets
  // a stronger one. At each fidelity the board's aliases, the board players' name forms and the universe's footballers
  // are read together and the cell decides: a surname naming another cell's player and this cell's (by his name
  // form alone) is this cell's; a text that only names footballers outside the cell is refused, read as a typo only when
  // they are little known and the right answer is not (betterKnownSlips).
  const wordSet = wordSetKey(matchKey);
  const like = (found.like ??= spellingsLike(indexes, matchKey, wordSet));
  const named = [
    ...like.named,
    ...(input.universe?.holders(matchKey) ?? []).map(universeRecord),
  ];
  const folded = named.filter(counts);

  // The universe is keyed by exact name, so its footballers are looked up in each other word order ("Bellingham Jobe").
  const inOtherOrders = (): FootballGridAliasRecord[] => (wordSet === null ? [] : [
    ...like.reordered,
    ...(input.universe ? otherWordOrders(matchKey).flatMap((key) => input.universe!.holders(key)).map(universeRecord) : []),
  ].filter(counts));
  const betterKnownSlips = (): FootballGridAliasRecord[] => {
    const { renown } = input;
    if (!renown || input.exactOnly || input.universe?.pending?.() || matchKey.length < SLIP_MIN_LENGTH) return [];
    const renownOf = (alias: FootballGridAliasRecord): number => renown.get(alias.playerId) ?? 0;
    // Everybody outside the square whom the text names, in any spelling: one well-known man among them and it stands as typed.
    const known = Math.max(0, ...[...folded, ...inOtherOrders()].filter((alias) => !validRank.has(alias.playerId)).map(renownOf));
    if (known > LITTLE_KNOWN) return [];
    const texts = [matchKey, ...(matchKey.split(' ').length <= 3 ? otherWordOrders(matchKey) : [])];
    const isWholeName = (alias: FootballGridAliasRecord): boolean => players.some((player) => player.playerId === alias.playerId
      && [player.nameEn, player.nameKa, player.nameRu, player.nameEl, player.nameAr]
        .some((name) => name && normalizeFootballGridAnswer(name) === alias.normalizedAlias));
    let distance = 1;
    let nearest: FootballGridAliasRecord[] = [];
    const oneSlipAway = indexes.map((index) => addNearKeys(new Map(), index, matchKey, 1, (key) => texts.some((text) => slipDistance(text, key) <= 1)));
    for (let length = Math.max(SLIP_MIN_LENGTH, matchKey.length - 1); length <= matchKey.length + 1; length += 1) {
      for (const [source, keys] of oneSlipAway.entries()) {
        for (const [key, entries] of keys) {
          if (key.length !== length) continue;
          const away = Math.min(...texts.map((text) => slipDistance(text, key)));
          if (away > distance) continue;
          const near = entries.map((entry) => entry.alias).filter((alias) => (validRank.has(alias.playerId)
            // Whole names only: a surname alone sits one letter from too many other footballers.
            ? source === 1 && (away === 0 || renownOf(alias) > LITTLE_KNOWN) && isWholeName(alias)
            // Of the board's other footballers any published spelling counts, to stop the credit.
            : renownOf(alias) > LITTLE_KNOWN && (source === 0 || isWholeName(alias))));
          if (near.length === 0) continue;
          nearest = away < distance ? near : [...nearest, ...near];
          distance = away;
        }
      }
    }
    // As for any typo: a footballer of another square just as near may be the one meant. One of the very same name is
    // no other reading: there the square decides.
    const listed = nearest.filter((alias) => validRank.has(alias.playerId));
    const inAnyOrder = (alias: FootballGridAliasRecord): string => {
      const key = footballGridMatchKey(alias.normalizedAlias);
      return wordSetKey(key) ?? key;
    };
    const listedNames = new Set(listed.map(inAnyOrder));
    if (nearest.some((alias) => !listedNames.has(inAnyOrder(alias)))) return [];
    return distance === 0 ? listed : listed.filter((alias) => renownOf(alias) >= 2 * known);
  };
  const identify = (named: FootballGridAliasRecord[], method: Method): FootballGridResolvedAnswer => {
    const read = classify(named, method);
    if (read.diagnostics.reason !== 'recognized_not_in_cell') return read;
    const slips = betterKnownSlips();
    const slip = slips.length > 0 ? classify([...named, ...slips], 'safe_typo') : read;
    // With the right answer already played, the footballer named keeps his own reading (and his live check).
    return slip.outcome === 'correct' ? slip : read;
  };
  const exactHits = folded.filter((alias) => alias.normalizedAlias === normalizedInput);
  if (exactHits.length > 0) return identify(exactHits, 'exact');
  if (folded.length > 0) return identify(folded, 'orthographic');

  const reordered = inOtherOrders();
  if (reordered.length > 0) {
    // As above, the spelling as typed before its folded variant.
    const rawWordSet = wordSetKey(normalizedInput);
    const rawHits = reordered.filter((alias) => wordSetKey(alias.normalizedAlias) === rawWordSet);
    return identify(rawHits.length > 0 ? rawHits : reordered, 'word_order');
  }

  // A Russian full name as in a passport: "Name Patronymic Surname" (or surname first). Read again without the middle
  // name — the patronymic, or the one middle word of three — at exact fidelity only.
  if (!input.exactOnly) {
    const rereads = withoutMiddleName(normalizedInput)
      .map((shortened) => readAnswer({ ...input, submittedText: shortened, exactOnly: true }, {}, pastLittleKnown))
      .filter((reread) => reread.diagnostics.reason !== 'no_matching_alias');
    // The readings are read together, as one: a used and an unused right answer between them is ambiguous, as for a
    // shared name; otherwise the clearly best-known right answer wins, as everywhere.
    const mixed = rereads.find((candidate) => candidate.outcome === 'ambiguous')
      ?? (rereads.some((candidate) => candidate.outcome === 'already_used') && rereads.some((candidate) => candidate.outcome === 'correct')
        ? { outcome: 'ambiguous' as const, playerId: null, aliasId: null, normalizedInput,
          diagnostics: diagnostics('multiple_cell_candidates', 'exact', rereads.flatMap((r) => (r.playerId ? [{ playerId: r.playerId }] : [])), rereads.filter((r) => r.playerId).length) }
        : undefined);
    if (mixed) return { ...mixed, normalizedInput };
    const correct = rereads.filter((candidate) => candidate.outcome === 'correct')
      .sort((a, b) => (validRank.get(a.playerId!) ?? Infinity) - (validRank.get(b.playerId!) ?? Infinity));
    // Failing that, a right answer already played names the cell's player better than a reading outside the cell.
    const reread = correct.length > 0 ? clearlyBestKnown(correct, (id) => input.renown?.get(id) ?? 0)
      : rereads.find((candidate) => candidate.outcome === 'already_used') ?? rereads[0];
    if (reread) return { ...reread, normalizedInput };
  }

  const limit = input.exactOnly || input.universe?.pending?.() ? 0 : footballGridTypoDistanceLimit(normalizedInput);
  if (limit === 0) {
    return { outcome: 'wrong', playerId: null, aliasId: null, normalizedInput, diagnostics: diagnostics('no_matching_alias', 'none') };
  }
  // A typo is credited only to a right answer's name: a safe_typo alias of any length, otherwise (input and name both
  // from NAME_FORM_TYPO_MIN_LENGTH) any published alias — ka/ru transliterations and nicknames included — or name form.
  // Every other board player's names, short ones included, compete for the nearest spot, so a slip on one of THEIR
  // names is never read as a right answer that happens to be as near or a letter further away.
  const longEnough = normalizedInput.length >= NAME_FORM_TYPO_MIN_LENGTH;
  const receives = (entry: Entry) => validRank.has(entry.alias.playerId)
    && (entry.alias.acceptancePolicy === 'safe_typo' || (longEnough && entry.key.length >= NAME_FORM_TYPO_MIN_LENGTH));
  // Nearest over every board name first (one distance per distinct key); who may be credited is decided after.
  if (!found.near) {
    found.near = new Map();
    for (const index of indexes) addNearKeys(found.near, index, matchKey, limit, (key) => boundedTypoDistance(matchKey, key, limit) <= limit);
  }
  // A text that is, letter for letter, a little-known footballer's surname is one letter off at most, and starts alike.
  const isSurname = named.length > folded.length;
  let minimumDistance = limit + 1;
  let nearest: Entry[] = [];
  for (const [key, all] of [...found.near].sort(([a], [b]) => a.length - b.length)) {
    const distance = boundedTypoDistance(matchKey, key, limit);
    if (isSurname && (distance > 1 || !startsAlike(matchKey, key))) continue;
    // A misspelt name is nobody's as typed: here a little-known footballer does not count at all.
    const entries = pastLittleKnown ? all.filter((entry) => !isLittleKnown(entry.alias)) : all;
    if (entries.length === 0) continue;
    if (distance < minimumDistance) {
      minimumDistance = distance;
      nearest = [...entries];
    } else if (distance === minimumDistance) {
      nearest.push(...entries);
    }
  }
  const owners = new Set(withoutBorrowedSpellings(nearest.map((entry) => entry.alias), players, validRank));
  const own = nearest.filter((entry) => owners.has(entry.alias));
  // Only while it leaves somebody to credit: a name too short to take a slip must not turn a free answer into a wrong one.
  if (own.some(receives)) nearest = own;
  const credited = nearest.filter(receives);
  const creditedPlayers = new Set(credited.map((entry) => entry.alias.playerId));
  // A nearest name that cannot take the credit (another board player's, or a right answer's too short to absorb a
  // typo) blocks it: the text may well be that one.
  const blockers = nearest.filter((entry) => !creditedPlayers.has(entry.alias.playerId));
  const nearestAliases = nearest.map((entry) => entry.alias);
  const method: Method = credited.some((entry) => entry.alias.id === '') ? 'name_form' : 'safe_typo';
  if (credited.length === 0) {
    // Only near another name: a suggestion, not an identification (the gap log and reports must not read it as one).
    return { outcome: 'wrong', playerId: null, aliasId: null, normalizedInput,
      diagnostics: diagnostics(nearest.length === 0 ? 'no_matching_alias' : 'nearest_typo_not_in_cell', nearest.length === 0 ? 'none' : method, nearestAliases) };
  }
  if (blockers.length > 0 && !input.squareDecidesSlips) {
    return { outcome: 'ambiguous', playerId: null, aliasId: null, normalizedInput,
      diagnostics: diagnostics('multiple_typo_candidates', method, nearestAliases, creditedPlayers.size) };
  }
  return classify(credited.map((entry) => entry.alias), method);
}

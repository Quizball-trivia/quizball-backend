import type { FootballGridTypeaheadFacts, FootballGridTypeaheadPlayer } from './football-grid-typeahead.controller.js';

/** Names for the answer box: which footballers start with the typed letters, from the whole roster, never from a square. */
export const GRID_SUGGEST_LIMIT = 6;
const BUILD_CHUNK = 500;
const KEPT_SEARCHES = 3_000;
const LANGUAGE_FIELDS = ['nameEn', 'nameKa', 'nameRu', 'nameEl', 'nameAr'] as const;
type LanguageField = (typeof LANGUAGE_FIELDS)[number];
const OWN_NAME: Record<string, LanguageField | undefined> = { ka: 'nameKa', ru: 'nameRu', el: 'nameEl', ar: 'nameAr' };

/**
 * One line of the suggestions. `twin`: another footballer of the very same name is listed beside him, so the line
 * needs its facts to be told apart, and a tap on it has to say which of them was meant.
 */
export type GridSuggestion = { id: string; nameEn: string } & Partial<Record<LanguageField, string>> & FootballGridTypeaheadFacts & { twin?: true };

/** Of several footballers of one name, how many get a line of their own. */
const NAMESAKE_LINES = 3;
/** Nobody wrote prices down for those who played before this: a man without one counts as this well known among his namesakes. */
const BEFORE_PRICES = { born: 1979, fame: 20_000_000 };
/** Pure: how well known he is, only to put the men of one name in order. `worth`: his highest price in euros. */
export const namesakeFame = (worth: number | null | undefined, born: number | null | undefined): number =>
  worth ? worth : born && born <= BEFORE_PRICES.born ? BEFORE_PRICES.fame : 0;
/** From this highest price in euros a footballer is a star here: above what those without a price are taken for. */
const STAR_FAME = 50_000_000;
/** His first name and the first two letters of his surname, in English: alike for two men who are easily confused. */
const alikeKey = (name: string): string => { const words = name.split(' '); return words.length > 1 ? `${words[0]} ${words[words.length - 1]!.slice(0, 2)}` : ''; };
const NO_FACTS: ReadonlyMap<string, FootballGridTypeaheadFacts> = new Map();

/**
 * Two records of one name are two footballers only when their facts say so: a different year of birth, or a
 * different country. Anything less (one of them has neither) is taken for the same footballer listed twice.
 */
function distinctFootballers(a: FootballGridTypeaheadFacts | undefined, b: FootballGridTypeaheadFacts | undefined): boolean {
  if (!a || !b) return false;
  if (a.born !== undefined && b.born !== undefined && a.born !== b.born) return true;
  // Like with like: codes when both have one, else names when both have one. Nothing to compare says nothing.
  if (a.natCode && b.natCode) return a.natCode.toLowerCase() !== b.natCode.toLowerCase();
  return Boolean(a.nat && b.nat) && a.nat!.toLowerCase() !== b.nat!.toLowerCase();
}

/** The client's own search normalization (web lib/football-grid/typeahead.ts); keep the two in step. */
export function normalizeGridSearchText(value: string): string {
  return value
    .normalize('NFKC').toLocaleLowerCase('und').replace(/['’ʻ`´]/g, '')
    .normalize('NFD').replace(/[\u0300-\u036f\u0640\u064b-\u065f\u0670]/g, '')
    .replace(/ى/g, 'ي').replace(/œ/g, 'oe').replace(/[^\p{L}\p{N}]+/gu, ' ')
    .normalize('NFC').replace(/ı/g, 'i').replace(/ß/g, 'ss').replace(/ς/g, 'σ').replace(/\s+/g, ' ').trim();
}

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The well-known footballers first; the others only fill the lines that are left, never a footballer or a name already shown. */
export function fillSuggestions(known: GridSuggestion[], others: readonly GridSuggestion[], limit = GRID_SUGGEST_LIMIT): GridSuggestion[] {
  const ids = new Set(known.map((row) => row.id));
  const names = new Set(known.map((row) => normalizeGridSearchText(row.nameEn)));
  return [...known, ...others.filter((row) => !ids.has(row.id) && !names.has(normalizeGridSearchText(row.nameEn)))].slice(0, limit);
}

/** Every word of every name, sorted, each pointing at the footballers written with it. */
export class GridSuggestIndex {
  /** Short beginnings are typed by everyone and match the most names: their answers are kept. */
  private readonly kept = new Map<string, GridSuggestion[]>();

  private constructor(
    private readonly players: readonly FootballGridTypeaheadPlayer[],
    /** Per footballer: his normalized names, the words of one language apart from another's. */
    private readonly names: string[][],
    private readonly words: string[],
    private readonly postings: Uint32Array[],
    /** Position in the order equally good matches are shown: the shorter English name first, then by alphabet. */
    private readonly order: Uint32Array,
    private readonly facts: ReadonlyMap<string, FootballGridTypeaheadFacts>,
    /** How well known each is, by his place in `players`: only for the order of men of one name. */
    private readonly fame: readonly number[],
    /** Per footballer, `alikeKey` of his name. */
    private readonly alike: readonly string[],
  ) {}

  /** Built in slices, so a roster of tens of thousands never holds up the games on this process. */
  static async build(players: readonly FootballGridTypeaheadPlayer[], facts: ReadonlyMap<string, FootballGridTypeaheadFacts> = NO_FACTS, fame: ReadonlyMap<string, number> = new Map()): Promise<GridSuggestIndex> {
    const pause = () => new Promise<void>((resolve) => { setImmediate(resolve); });
    const names: string[][] = [];
    const holders = new Map<string, number[]>();
    for (let i = 0; i < players.length; i += 1) {
      const own = [...new Set(LANGUAGE_FIELDS.flatMap((field) => normalizeGridSearchText(players[i][field] ?? '') || []))];
      names.push(own);
      for (const word of new Set(own.flatMap((name) => name.split(' ')))) {
        const list = holders.get(word);
        if (list) list.push(i); else holders.set(word, [i]);
      }
      if (i % BUILD_CHUNK === BUILD_CHUNK - 1) await pause();
    }
    // Sorted a first letter at a time, and the letters in order: the same list, without one long sort.
    const byLetter = new Map<string, string[]>();
    for (const word of holders.keys()) {
      const list = byLetter.get(word.slice(0, 1));
      if (list) list.push(word); else byLetter.set(word.slice(0, 1), [word]);
    }
    const words: string[] = [];
    const postings: Uint32Array[] = [];
    let since = 0;
    for (const letter of [...byLetter.keys()].sort(byCode)) {
      for (const word of byLetter.get(letter)!.sort(byCode)) {
        words.push(word);
        postings.push(Uint32Array.from(holders.get(word)!));
      }
      since += byLetter.get(letter)!.length;
      if (since > 4_000) { since = 0; await pause(); }
    }
    await pause();
    // The roster arrives sorted by English name, so its position already is the alphabet.
    const sorted = players.map((_, i) => i).sort((a, b) => players[a].nameEn.length - players[b].nameEn.length || a - b);
    const order = new Uint32Array(players.length);
    sorted.forEach((player, position) => { order[player] = position; });
    return new GridSuggestIndex(players, names, words, postings, order, facts, players.map((player) => fame.get(player.id) ?? 0), names.map(([name]) => alikeKey(name ?? '')));
  }

  private lowerBound(text: string): number {
    let [low, high] = [0, this.words.length];
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.words[middle] < text) low = middle + 1; else high = middle;
    }
    return low;
  }

  search(query: string, locale: string, limit = GRID_SUGGEST_LIMIT): GridSuggestion[] {
    const typed = normalizeGridSearchText(query).split(' ').filter(Boolean);
    if (typed.join('').length < 2) return [];
    const key = `${OWN_NAME[locale] ?? 'nameEn'}|${limit}|${typed.join(' ')}`;
    const known = this.kept.get(key);
    if (known) return known;
    const result = this.find(typed, locale, limit);
    if (this.kept.size >= KEPT_SEARCHES) this.kept.delete(this.kept.keys().next().value!);
    this.kept.set(key, result);
    return result;
  }

  /**
   * A man nobody knows, called almost like a star, stood above him when his name was shorter ("Kristan Veland" over
   * "Kristan Venaldo"), and was tapped in his place. The star takes the line of the first such man, who moves down to the
   * next line of a man called alike; everybody else stays where he is. Who types a name to its end gets that name first.
   * (Men of the very same name are put in order further down.)
   */
  private starsFirst(found: Array<{ player: number; place: number }>, typed: string): void {
    const stars = new Set<string>();
    for (const { player } of found) if (this.fame[player]! >= STAR_FAME && this.alike[player]) stars.add(this.alike[player]!);
    if (stars.size === 0) return;
    const groups = new Map<string, number[]>();
    for (let at = 0; at < found.length; at += 1) {
      const key = this.alike[found[at]!.player]!;
      if (!stars.has(key)) continue;
      const group = groups.get(key);
      if (group) group.push(at); else groups.set(key, [at]);
    }
    // Only men called alike are looked at: the star goes up inside his own group, over places of his group alone.
    for (const places of groups.values()) {
      const men = places.map((at) => found[at]!);
      for (let i = 1; i < men.length; i += 1) {
        const star = men[i]!;
        if (this.fame[star.player]! < STAR_FAME) continue;
        const above = men.findIndex(({ player, place }, n) => n < i && place >= star.place && this.fame[player]! * 2 <= this.fame[star.player]!
          && !this.names[player]!.includes(typed) && this.names[player]![0] !== this.names[star.player]![0]);
        if (above >= 0) men.splice(above, 0, ...men.splice(i, 1));
      }
      places.forEach((at, n) => { found[at] = men[n]!; });
    }
  }

  private find(typed: string[], locale: string, limit: number): GridSuggestion[] {
    // The rarest typed word decides who is looked at; every candidate is then checked against all of them.
    let [from, to, size] = [0, 0, Infinity];
    for (const word of typed) {
      const start = this.lowerBound(word);
      let end = start;
      let holders = 0;
      while (end < this.words.length && this.words[end].startsWith(word)) { holders += this.postings[end].length; end += 1; }
      if (holders < size) [from, to, size] = [start, end, holders];
    }
    const seen = new Set<number>();
    const found: Array<{ player: number; place: number }> = [];
    for (let i = from; i < to; i += 1) {
      for (const player of this.postings[i]) {
        if (seen.has(player)) continue;
        seen.add(player);
        let place = Infinity;
        for (const name of this.names[player]) {
          const words = name.split(' ');
          if (!typed.every((part) => words.some((word) => word.startsWith(part)))) continue;
          place = Math.min(place, words.findIndex((word) => word.startsWith(typed[0])));
        }
        if (place !== Infinity) found.push({ player, place });
      }
    }
    found.sort((a, b) => a.place - b.place || this.order[a.player] - this.order[b.player]);
    this.starsFirst(found, typed.join(' '));
    const field = OWN_NAME[locale];
    /** The lines already given to each name: the same footballer listed twice stays one line. */
    const shown = new Map<string, GridSuggestion[]>();
    const result: GridSuggestion[] = [];
    const lineOf = (player: number): GridSuggestion => {
      const { id, nameEn, ...names } = this.players[player];
      const own = field && field !== 'nameEn' ? names[field] : null;
      return { id, nameEn, ...(field && own ? { [field]: own } : {}), ...this.facts.get(id) };
    };
    // His English name is the first of his normalized names (Kaká is Kaka).
    const nameOf = (player: number) => this.names[player][0] ?? normalizeGridSearchText(this.players[player].nameEn);
    // Two records of one name are one line unless their facts show two footballers: then each has his own (the tap
    // says which is meant), a few at most so one common name cannot fill the list.
    for (const { player } of found) {
      const key = nameOf(player);
      const same = shown.get(key);
      if (same && (same.length >= NAMESAKE_LINES || !same.every((line) => distinctFootballers(this.facts.get(line.id), this.facts.get(this.players[player].id))))) continue;
      if (result.length >= limit) {
        // The list is full: only whether a line shown has a namesake left out still matters.
        if (same) for (const line of same) line.twin = true;
        continue;
      }
      const line = lineOf(player);
      if (same) {
        line.twin = true;
        for (const other of same) other.twin = true;
        same.push(line);
      } else {
        shown.set(key, [line]);
      }
      result.push(line);
    }
    // The list stands. Only who of one name gets its lines is chosen now: the best known, so he is never the one left out.
    const men = new Map<string, number[]>();
    for (const { player } of found) {
      const key = nameOf(player);
      if (!shown.has(key)) continue;
      const own = men.get(key);
      if (own) own.push(player); else men.set(key, [player]);
    }
    for (const [key, lines] of shown) {
      const all = men.get(key)!;
      if (all.length < 2 || !all.some((player) => this.fame[player] > 0)) continue;
      const chosen: number[] = [];
      for (const player of all.sort((a, b) => this.fame[b] - this.fame[a])) {
        if (chosen.length === lines.length) break;
        // A line that says "one of several" must also say which one.
        if (lines[0].twin && !all.some((other) => distinctFootballers(this.facts.get(this.players[other].id), this.facts.get(this.players[player].id)))) continue;
        if (chosen.every((other) => distinctFootballers(this.facts.get(this.players[other].id), this.facts.get(this.players[player].id)))) chosen.push(player);
      }
      // Fewer than before when a famous record lacks the facts that tell him apart: then the lines stay as they are.
      if (chosen.length < lines.length) continue;
      lines.map((line) => result.indexOf(line)).forEach((at, n) => { result[at] = { ...lineOf(chosen[n]), ...(lines[n].twin ? { twin: true as const } : {}) }; });
    }
    return result;
  }
}

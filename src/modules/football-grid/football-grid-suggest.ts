import type { FootballGridTypeaheadPlayer } from './football-grid-typeahead.controller.js';

/** Names for the answer box: which footballers start with the typed letters, from the whole roster, never from a square. */
export const GRID_SUGGEST_LIMIT = 6;
const BUILD_CHUNK = 500;
const KEPT_SEARCHES = 3_000;
const LANGUAGE_FIELDS = ['nameEn', 'nameKa', 'nameRu', 'nameEl', 'nameAr'] as const;
type LanguageField = (typeof LANGUAGE_FIELDS)[number];
const OWN_NAME: Record<string, LanguageField | undefined> = { ka: 'nameKa', ru: 'nameRu', el: 'nameEl', ar: 'nameAr' };

export type GridSuggestion = { id: string; nameEn: string } & Partial<Record<LanguageField, string>>;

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
  ) {}

  /** Built in slices, so a roster of tens of thousands never holds up the games on this process. */
  static async build(players: readonly FootballGridTypeaheadPlayer[]): Promise<GridSuggestIndex> {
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
    return new GridSuggestIndex(players, names, words, postings, order);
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
    const field = OWN_NAME[locale];
    const shown = new Set<string>();
    const result: GridSuggestion[] = [];
    // Two footballers of one name are one line: the text is submitted, and the square decides whom it means.
    for (const { player } of found) {
      const { id, nameEn, ...names } = this.players[player];
      const key = normalizeGridSearchText(nameEn);
      if (shown.has(key)) continue;
      shown.add(key);
      const own = field && field !== 'nameEn' ? names[field] : null;
      result.push({ id, nameEn, ...(field && own ? { [field]: own } : {}) });
      if (result.length >= limit) break;
    }
    return result;
  }
}

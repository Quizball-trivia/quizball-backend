export const grownNumbers = <T extends Int32Array | Uint32Array | Uint16Array>(old: T, length: number): T => {
  const next = new (old.constructor as new (length: number) => T)(length);
  next.set(length < old.length ? old.subarray(0, length) : old);
  return next;
};

/** How often a text has each letter, for `maybeNear`. Letters that share a place only make it say yes more often. */
export type LetterCount = Int32Array;
export const letterCount = (text: string): LetterCount => {
  const count = new Int32Array(256);
  for (let i = 0; i < text.length; i += 1) count[text.charCodeAt(i) & 255] += 1;
  return count;
};

/**
 * A list of short texts in one block of letters. A server keeps millions of names, and a full memory clean-up walks
 * every object there is: this is three, however many texts it holds. `at` makes the text anew, so what is asked of many
 * of them (a comparison, a beginning) is answered from the letters.
 */
export class PackedTexts {
  private letters = new Uint16Array(256);
  /** Where each text ends and the next one begins. */
  private ends = new Uint32Array(16);
  private count = 0;

  static of(texts: Iterable<string>): PackedTexts {
    const packed = new PackedTexts();
    for (const text of texts) packed.push(text);
    return packed.trim();
  }

  get size(): number { return this.count; }

  /** The number the text got. */
  push(text: string): number {
    const i = this.count++;
    if (i === this.ends.length) this.ends = grownNumbers(this.ends, Math.max(16, i * 2));
    const start = this.startOf(i);
    const end = start + text.length;
    if (end > this.letters.length) this.letters = grownNumbers(this.letters, Math.max(end, this.letters.length * 2));
    for (let j = 0; j < text.length; j += 1) this.letters[start + j] = text.charCodeAt(j);
    this.ends[i] = end;
    return i;
  }

  /** Gives back the room kept for more texts. */
  trim(): this {
    this.letters = grownNumbers(this.letters, this.count === 0 ? 0 : this.ends[this.count - 1]);
    this.ends = grownNumbers(this.ends, this.count);
    return this;
  }

  private startOf(i: number): number { return i === 0 ? 0 : this.ends[i - 1]; }

  lengthOf(i: number): number { return this.ends[i] - this.startOf(i); }

  at(i: number): string {
    const start = this.startOf(i);
    const end = this.ends[i];
    let text = '';
    // An argument list has a limit; names are far below it.
    for (let from = start; from < end; from += 1024) text += String.fromCharCode.apply(null, this.letters.subarray(from, Math.min(end, from + 1024)) as unknown as number[]);
    return text;
  }

  is(i: number, text: string): boolean { return this.lengthOf(i) === text.length && this.startsWith(i, text); }

  startsWith(i: number, beginning: string): boolean {
    const start = this.startOf(i);
    if (this.ends[i] - start < beginning.length) return false;
    for (let j = 0; j < beginning.length; j += 1) if (this.letters[start + j] !== beginning.charCodeAt(j)) return false;
    return true;
  }

  /**
   * Whether the text could be this one with at most `slips` letters changed, added or left out, or neighbours swapped: a
   * slip brings in at most one letter the other has not. Says no to nearly everybody without making a text of them.
   */
  maybeNear(i: number, letters: LetterCount, slips: number): boolean {
    const start = this.startOf(i);
    const end = this.ends[i];
    let strange = 0;
    let at = start;
    while (at < end && strange <= slips) if (letters[this.letters[at++] & 255]-- <= 0) strange += 1;
    while (at > start) letters[this.letters[--at] & 255] += 1;
    return strange <= slips;
  }

  /** The numbers of the texts with this in them, in order. */
  including(part: string): number[] {
    const found: number[] = [];
    let end = 0;
    for (let i = 0; i < this.count; i += 1) {
      const start = end;
      end = this.ends[i];
      search: for (let at = start; at + part.length <= end; at += 1) {
        for (let j = 0; j < part.length; j += 1) if (this.letters[at + j] !== part.charCodeAt(j)) continue search;
        found.push(i);
        break;
      }
    }
    return found;
  }

  /** The first text not before this one; the texts must be in order (the order of `<`). */
  firstFrom(text: string): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.isBefore(mid, text)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private isBefore(i: number, text: string): boolean {
    const start = this.startOf(i);
    const length = this.ends[i] - start;
    for (let j = 0; j < length && j < text.length; j += 1) {
      const letter = this.letters[start + j];
      const other = text.charCodeAt(j);
      if (letter !== other) return letter < other;
    }
    return length < text.length;
  }
}

import { finishIndex } from '../../core/index-build.js';
import { EAR_TABLES, LATIN_BY_EAR, type EarTable } from './ear-tables.js';

/**
 * Whether a word typed in Georgian, Russian, Greek or Arabic letters, or in Latin ones by ear, sounds like a Latin one:
 * "ფარანი" or "parani" for "Farran", "ჰინგერა" for "Hinguera". People write a foreign name as they hear it or letter by letter, so no list of spellings is ever
 * complete. Each Latin letter group has the letters it may be heard as (ear-tables.ts); a comparison costs nothing for
 * those, half a slip for a rarer reading and a whole one for a letter that fits none.
 */

interface Rule { sounds: Array<{ text: string; cost: number }> }
const RARE = 0.5;
const ruleOf = (spec: string): Rule => {
  const [often, rare] = spec.split('|');
  const read = (part: string, cost: number) => part.split(' ').filter(Boolean).map((text) => ({ text: text === '-' ? '' : text, cost }));
  return { sounds: [...read(often, 0), ...read(rare ?? '', RARE)] };
};
const rules = (from: Record<string, string>): Map<string, Rule> => new Map(Object.entries(from).map(([group, spec]) => [group, ruleOf(spec)]));

export interface Ear { table: EarTable; inside: Map<string, Rule>; final: Map<string, Rule> }
const earOf = (table: EarTable): Ear => ({ table, inside: rules(table.heard), final: rules(table.ends) });
const EARS = EAR_TABLES.map(earOf);
const BY_EAR = earOf(LATIN_BY_EAR);
const LONGEST = 4;

/** What a text (without marks or capitals) is heard with, and in which letters; null for Latin ones or a mix. */
export function earFor(typed: string): { ear: Ear; text: string } | null {
  if (typed.trim() === '') return null;
  for (const ear of EARS) {
    const text = ear.table.fold(typed);
    if (ear.table.letters.test(text) && !/[a-z]/.test(typed)) return { ear, text };
  }
  return null;
}

/** The same for a text in Latin letters: how it sounds, when it is spelt like nobody's name. */
export function latinEar(typed: string): Typed | null {
  const text = LATIN.test(typed) && typed.trim() !== '' ? BY_EAR.table.fold(typed) : '';
  return BY_EAR.table.letters.test(text) ? { ear: BY_EAR, text } : null;
}

/** A typed text and what it is heard with. */
export interface Typed { ear: Ear; text: string }

/**
 * The cost of hearing `typed` (one word) in `latin` (one lower-case word without accents), at most `limit`; null when it
 * is more. A case ending, and a letter written twice, are free.
 */
export function heardAs({ ear: { table, inside, final } }: Typed, typed: string, latin: string, limit: number): number | null {
  const width = typed.length + 1;
  const best = new Float32Array((latin.length + 1) * width).fill(Infinity);
  best[0] = 0;
  const reach = (at: number, cost: number): void => { if (cost <= limit && cost < best[at]) best[at] = cost; };
  for (let i = 0; i <= latin.length; i += 1) {
    for (let j = 0; j < width; j += 1) {
      const cost = best[i * width + j];
      if (cost === Infinity) continue;
      if (j < typed.length) {
        const free = (i === latin.length && j === typed.length - 1 && typed[j] === table.ending && j > 1) || (j > 0 && typed[j] === typed[j - 1]);
        reach(i * width + j + 1, cost + (free ? 0 : 1));
      }
      if (i === latin.length) continue;
      const double = i > 0 && latin[i] === latin[i - 1];
      reach((i + 1) * width + j, cost + (double ? 0 : 1));
      if (j < typed.length) reach((i + 1) * width + j + 1, cost + 1);
      for (let length = 1; length <= LONGEST && i + length <= latin.length; length += 1) {
        const group = latin.slice(i, i + length);
        const end = i + length === latin.length;
        for (const rule of end ? [final.get(group), inside.get(group)] : [inside.get(group)]) {
          for (const sound of rule?.sounds ?? []) {
            if (typed.startsWith(sound.text, j)) reach((i + length) * width + j + sound.text.length, cost + sound.cost);
          }
        }
      }
    }
  }
  const cost = best[latin.length * width + typed.length];
  return cost === Infinity ? null : cost;
}

const LATIN = /^[a-z ]+$/;
const VOWEL = /[aeou]/;
const otherVowel = (a: string, b: string): boolean => a !== b && VOWEL.test(a) && VOWEL.test(b);
export const isGeorgian = (text: string): boolean => /^[ა-ჰ ]+$/u.test(text) && text.trim() !== '';

/** What is forgiven to a text of this many letters: short words sound like too many names. */
export const earLimit = (letters: number): number => (letters >= 7 ? 1 : letters >= 4 ? RARE : 0);

/** The same for a whole name, word by word; "ვანფარანი" for "van Farran" is read as one word. Both without marks or capitals. */
export function heardAsName(typed: Typed, latin: string, limit = earLimit(typed.text.replace(/ /g, '').length)): number | null {
  if (!LATIN.test(latin) || (typed.ear.table.latin && otherVowel(typed.text[0], latin[0]))) return null;
  const [a, b] = [typed.text.split(' '), latin.split(' ')];
  if (a.length !== b.length) return a.length === 1 ? heardAs(typed, typed.text, latin.replace(/ /g, ''), limit) : null;
  let cost = 0;
  for (const [i, word] of a.entries()) {
    const heard = heardAs(typed, word, b[i], Math.min(limit - cost, earLimit(word.length)));
    if (heard === null) return null;
    cost += heard;
  }
  return cost;
}

/** The letters a Latin name may start with when it is heard: most names are ruled out by the first one. */
export function firstSounds(ear: Ear, latin: string, from = 0): Set<string> {
  const out = new Set<string>();
  for (let length = 1; length <= LONGEST && from + length <= latin.length; length += 1) {
    const group = latin.slice(from, from + length);
    for (const rule of [ear.inside.get(group), from + length === latin.length ? ear.final.get(group) : undefined]) {
      for (const { text } of rule?.sounds ?? []) {
        if (text) out.add(text[0]);
        else for (const letter of from < 2 ? firstSounds(ear, latin, from + length) : []) out.add(letter);
      }
    }
  }
  return out;
}

/** No name is this long or has a letter this often in a row; comparing such a text with many names is slow. */
export const maybeName = (text: string): boolean => text.length <= 40 && !/(.)\1{3}/u.test(text);

export interface Heard {
  /** The holder the name was added with. */
  i: number;
  /** How far the sound is from the name; 0: it is written just so. */
  cost: number;
  /** The Latin name heard, and whether it is all of the holder's name, not only a surname. */
  form: string;
  whole: boolean;
}

/** Latin names to be found by a text in another script; holders come in best known first. */
export class EarIndex {
  private readonly held: Array<Omit<Heard, 'cost'>> = [];
  /** Per script, built when the first text in it is typed unless `ready` was run. */
  private readonly byLetter = new Map<Ear, Map<string, Array<Omit<Heard, 'cost'>>>>();

  constructor(private readonly earOf: (text: string) => Typed | null = (text) => earFor(text) ?? latinEar(text)) {}

  /** `wholes` are all of a holder's name, `others` parts of it; both without marks or capitals. */
  add(i: number, wholes: Iterable<string>, others: Iterable<string> = []): void {
    const whole = new Set(wholes);
    for (const form of new Set([...whole, ...others])) if (LATIN.test(form)) this.held.push({ form, whole: whole.has(form), i });
  }

  private *build(ear: Ear): Generator<void, Map<string, Array<Omit<Heard, 'cost'>>>> {
    const byLetter = new Map<string, Array<Omit<Heard, 'cost'>>>();
    for (const [n, held] of this.held.entries()) {
      if (n % 1_000 === 999) yield;
      for (const letter of firstSounds(ear, held.form)) {
        const list = byLetter.get(letter);
        if (list) list.push(held);
        else byLetter.set(letter, [held]);
      }
    }
    this.byLetter.set(ear, byLetter);
    return byLetter;
  }

  /** Builds every script in slices, so no text waits for it. */
  *ready(): Generator<void, void> {
    if (this.held.length > 0) for (const ear of [...EARS, BY_EAR]) yield* this.build(ear);
  }

  /** Whose name the text (without marks or capitals) sounds like, nearest first, then best known; each holder once. */
  hear(text: string, isIn: (i: number) => boolean = () => true): Heard[] {
    const typed = maybeName(text) ? this.earOf(text) : null;
    if (!typed) return [];
    const found = new Map<number, Heard>();
    for (const held of (this.byLetter.get(typed.ear) ?? finishIndex(this.build(typed.ear))).get(typed.text[0]) ?? []) {
      // No sound is more than a few letters, none makes many.
      if (held.form.length < typed.text.length - 4 || held.form.length > typed.text.length * 2 + 2 || !isIn(held.i)) continue;
      const cost = heardAsName(typed, held.form);
      if (cost !== null && cost < (found.get(held.i)?.cost ?? Infinity)) found.set(held.i, { ...held, cost });
    }
    return [...found.values()].sort((a, b) => a.cost - b.cost || a.i - b.i);
  }
}

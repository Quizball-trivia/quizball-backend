/**
 * Whether a word typed in Georgian letters sounds like a Latin one: "ფარანი" for "Farran", "ჰინგერა" for "Hinguera".
 * Georgians write a foreign name as they hear it or letter by letter, so no list of spellings is ever complete. Each
 * Latin letter group has the Georgian ones it may be heard as; a comparison costs nothing for those, half a slip for a rarer
 * reading and a whole one for a letter that fits none.
 */

/** Latin group → what it is usually written as | what it sometimes is. `-` is nothing at all. */
const HEARD: Record<string, string> = {
  a: 'ა|ე ეი ო', aa: 'ა ო|', ae: 'ე ა აე|ეი', ai: 'აი ე|ეი', au: 'აუ ო|ავ უ', aw: 'ო აუ|ავ', ay: 'აი ეი|ე აი', ah: 'ა|', eau: 'ო|', eaux: 'ო|', aux: 'ო|', aoui: 'აუი|', ey: 'ეი ი|აი',
  b: 'ბ|პ ვ', c: 'კ ს ც|ჩ ქ წ ყ ჯ', ch: 'ჩ შ ხ კ ჭ|ქ ჰ', ck: 'კ ქ|ყ', cz: 'ჩ|ც ჭ', ci: 'ჩ ჩი სი|ცი', cc: 'კ ჩ ქს|კს', cqu: 'კ|', chi: 'ჩი კი ში|ხი',
  d: 'დ|ტ', dj: 'ჯ|დი', dz: 'ძ დზ|ჯ ზ', dt: 'ტ|თ დტ', dg: 'ჯ|',
  e: 'ე|ი ა -', ee: 'ი ე|ეე', ea: 'ი ეა|ე ეი', ei: 'აი ეი|ი ე', eu: 'ოი ეუ ე|იუ ო უ იო', ew: 'იუ უ|ევ', er: 'ერ|ა არ', eigh: 'ი ეი|',
  f: 'ფ|ვ', g: 'გ ჯ ხ ჟ ღ|ჰ კ -', gh: 'გ ღ|- ფ', gi: 'ჯ ჯი გი ხი ჟი|', gl: 'გლ ლ ლი|', gn: 'ნ ნი გნ|', gu: 'გ გუ გვ|', gg: 'გ ჯ|', ggi: 'ჯ ჯი|', ght: 'ტ|თ', gne: 'ნ ნი ნიე ნე|',
  h: 'ჰ - ხ|', i: 'ი|აი ე - ჯ', ie: 'ი იე|ე აი', ij: 'აი ეი|ი', ia: 'ია|აია', ill: 'ილ ი ი|', io: 'იო|ო', iu: 'იუ|უ',
  j: 'ჯ ხ ჟ ი|ჰ - ძ', k: 'კ ქ|ყ ხ', kh: 'ხ კ|ქ ყ', kn: 'ნ კნ|', l: 'ლ|უ ვ', ll: 'ლ ლი ი|იე ჟ ჯ', lh: 'ლ ლი|ი', ł: 'ლ|ვ', m: 'მ|', n: 'ნ|ნი მ', nn: 'ნ|', nh: 'ნ ნი|', ng: 'ნგ ნ|ნჟ ნჯ', nj: 'ნი ნ|ნჯ', mc: 'მაკ მაქ მკ|მა', mb: 'მბ|მ',
  o: 'ო უ|ა ე იო ოუ', oo: 'უ|ო', ou: 'უ აუ|ო ოუ ვ', ow: 'ოუ აუ|ო ოვ', oe: 'ო ე უ|იო ოე ოუ', oi: 'უა ოი|ოა ვა', oa: 'ოა ოუ|ო', oh: 'ო|', oy: 'ოი|უაი', ough: 'ო აფ|უ',
  p: 'პ|ბ', ph: 'ფ|პ', pf: 'ფ პფ|', q: 'კ ქ ყ|', qu: 'კ კვ ქუ კუ ქვ|ქ', que: 'კ კე კუე ქე|', r: 'რ|-', rz: 'ჟ|რზ შ', rh: 'რ|',
  s: 'ს შ ზ|ჟ ც', ss: 'ს|ზ შ', sh: 'შ|სჰ', sch: 'შ|სკ სხ', sz: 'შ ს|ზ', szcz: 'ჩ შჩ შ|სჩ ჩეს შეს', sc: 'სკ სც ს შ|', sci: 'ში ჩი|სი', st: 'სტ შტ|სთ', sp: 'სპ შპ|', sk: 'სკ|', skj: 'შ სკი|ხ', sj: 'შ სი|', ssi: 'სი|',
  t: 'ტ თ|- ც დ', tt: 'ტ თ|', th: 'თ ტ ზ|ს დ', ts: 'ც წ|ძ ტს', tz: 'ც|ტზ ძ', tch: 'ჩ ჭ|', tsch: 'ჩ|', ti: 'ტი თი|ცი ჩი', ty: 'ტი|', tj: 'ტი ჩ|ტჯ',
  u: 'უ|ა იუ ი ო ვ ე', ue: 'უ იუ უე|ე', ui: 'უი ვი|ი აუ აი ოი', uy: 'აუ უი აი|ოი', ü: 'უ იუ|ი', v: 'ვ|ფ ბ', w: 'ვ უ|ფ', wh: 'უ|ვ ჰ', wr: 'რ|ვრ',
  x: 'ქს შ კს|ს ჩ ხ ზ ჰ', y: 'ი|აი ჯ ჟ ე უ -', z: 'ზ ს ც|ძ ჟ წ', zz: 'ც ძ|ზ', zh: 'ჟ|ზ შ', zsch: 'ჩ ცშ|',
};
/** Groups whose last letters are silent at a word's end. */
const ENDS: Record<string, string> = {
  e: 'ე -|ი', es: 'ეს ს|- ის ეშ', ent: 'ენტ ენ ან|', et: 'ეტ|ე', ez: 'ეს ეზ|ე', er: 'ერ ე|ა ერი', d: 'დ|ტ -', t: 'ტ თ|-', s: 'ს შ ზ|', x: 'ქს კს შ|- ს', z: 'ზ ს ც|ში -', n: 'ნ|', in: 'ინ ან ენ|', ain: 'აინ ენ ან|ინ', aint: 'ენ ან|', on: 'ონ|ენ ან', en: 'ენ|ან ნ', g: 'გ|ჟ კ -', ng: 'ნგ|ნ ნკ', ns: 'ნს ნ|', nd: 'ნდ|ნ ნტ', rd: 'რდ რ|რტ', rt: 'რტ რ რთ|', ts: 'ც ტს|', le: 'ლ ლე|ელი', ll: 'ლ|ი', c: 'კ ჩ ც|ქ ს', ic: 'იჩ იკ იც|', ich: 'იხ იჩ|იშ იკ', y: 'ი|აი ე', ey: 'ი ეი|', o: 'ო უ|', os: 'ოს უშ|უს ოშ', as: 'ას აშ|', ão: 'აო აუ ან|', ao: 'აო აუ ან|', ães: 'აეს აიშ|', aes: 'აეს აიშ აესი|', nho: 'ნო ნიო ნიუ ნუ|',
};

interface Rule { sounds: Array<{ text: string; cost: number }> }
const RARE = 0.5;
const ruleOf = (spec: string): Rule => {
  const [often, rare] = spec.split('|');
  const read = (part: string, cost: number) => part.split(' ').filter(Boolean).map((text) => ({ text: text === '-' ? '' : text, cost }));
  return { sounds: [...read(often, 0), ...read(rare ?? '', RARE)] };
};
const rules = (from: Record<string, string>): Map<string, Rule> => new Map(Object.entries(from).map(([group, spec]) => [group, ruleOf(spec)]));
const INSIDE = rules(HEARD);
const FINAL = rules(ENDS);
const LONGEST = 4;

/**
 * The cost of hearing `typed` (Georgian letters, one word) in `latin` (one lower-case word without accents), at most
 * `limit`; null when it is more. The Georgian nominative ending "ი" is free.
 */
export function heardAs(typed: string, latin: string, limit: number): number | null {
  const width = typed.length + 1;
  const best = new Float32Array((latin.length + 1) * width).fill(Infinity);
  best[0] = 0;
  const reach = (at: number, cost: number): void => { if (cost <= limit && cost < best[at]) best[at] = cost; };
  for (let i = 0; i <= latin.length; i += 1) {
    for (let j = 0; j < width; j += 1) {
      const cost = best[i * width + j];
      if (cost === Infinity) continue;
      if (j < typed.length) {
        // A Georgian letter too many; one typed twice, or the ending, is none.
        const free = (i === latin.length && j === typed.length - 1 && typed[j] === 'ი' && j > 1) || (j > 0 && typed[j] === typed[j - 1]);
        reach(i * width + j + 1, cost + (free ? 0 : 1));
      }
      if (i === latin.length) continue;
      const double = i > 0 && latin[i] === latin[i - 1];
      reach((i + 1) * width + j, cost + (double ? 0 : 1));
      if (j < typed.length) reach((i + 1) * width + j + 1, cost + 1);
      for (let length = 1; length <= LONGEST && i + length <= latin.length; length += 1) {
        const group = latin.slice(i, i + length);
        const end = i + length === latin.length;
        for (const rule of end ? [FINAL.get(group), INSIDE.get(group)] : [INSIDE.get(group)]) {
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

const GEORGIAN = /^[ა-ჰ ]+$/u;
const LATIN = /^[a-z ]+$/;
export const isGeorgian = (text: string): boolean => GEORGIAN.test(text) && text.trim() !== '';

/** What is forgiven to a text of this many letters: short words sound like too many names. */
export const earLimit = (letters: number): number => (letters >= 7 ? 1 : letters >= 4 ? RARE : 0);

/** The same for a whole name, word by word; "ვანფარანი" for "van Farran" is read as one word. Both without marks or capitals. */
export function heardAsName(typed: string, latin: string, limit = earLimit(typed.replace(/ /g, '').length)): number | null {
  if (!isGeorgian(typed) || !LATIN.test(latin)) return null;
  const [a, b] = [typed.split(' '), latin.split(' ')];
  if (a.length !== b.length) return a.length === 1 ? heardAs(typed, latin.replace(/ /g, ''), limit) : null;
  let cost = 0;
  for (const [i, word] of a.entries()) {
    const heard = heardAs(word, b[i], Math.min(limit - cost, earLimit(word.length)));
    if (heard === null) return null;
    cost += heard;
  }
  return cost;
}

/** The Georgian letters a Latin name may start with: most names are ruled out by the first one. */
export function firstSounds(latin: string, from = 0): Set<string> {
  const out = new Set<string>();
  for (let length = 1; length <= LONGEST && from + length <= latin.length; length += 1) {
    const group = latin.slice(from, from + length);
    for (const rule of [INSIDE.get(group), from + length === latin.length ? FINAL.get(group) : undefined]) {
      for (const { text } of rule?.sounds ?? []) {
        if (text) out.add(text[0]);
        else for (const letter of from < 2 ? firstSounds(latin, from + length) : []) out.add(letter);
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

/** Latin names to be found by a Georgian text; holders come in best known first. */
export class EarIndex {
  private readonly byLetter = new Map<string, Array<Omit<Heard, 'cost'>>>();

  /** `wholes` are all of a holder's name, `others` parts of it; both without marks or capitals. */
  add(i: number, wholes: Iterable<string>, others: Iterable<string> = []): void {
    const whole = new Set(wholes);
    for (const form of new Set([...whole, ...others])) {
      if (!LATIN.test(form)) continue;
      const held = { form, whole: whole.has(form), i };
      for (const letter of firstSounds(form)) {
        const list = this.byLetter.get(letter);
        if (list) list.push(held);
        else this.byLetter.set(letter, [held]);
      }
    }
  }

  /** Whose name the text sounds like, nearest first, then best known; each holder once. */
  hear(text: string, isIn: (i: number) => boolean = () => true): Heard[] {
    if (!isGeorgian(text) || !maybeName(text)) return [];
    const found = new Map<number, Heard>();
    for (const held of this.byLetter.get(text[0]) ?? []) {
      // No sound is more than a few letters, none makes many.
      if (held.form.length < text.length - 4 || held.form.length > text.length * 2 + 2 || !isIn(held.i)) continue;
      const cost = heardAsName(text, held.form);
      if (cost !== null && cost < (found.get(held.i)?.cost ?? Infinity)) found.set(held.i, { ...held, cost });
    }
    return [...found.values()].sort((a, b) => a.cost - b.cost || a.i - b.i);
  }
}

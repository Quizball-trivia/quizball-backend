/** How far a typed text is from a name, measured the way people really mistype. Letters of one alphabet, no spaces. */

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const PLACE = new Map(ROWS.flatMap((row, y) => [...row].map((letter, x) => [letter, [x + y * 0.4, y]] as const)));
const beside = (a: string, b: string): boolean => {
  const [p, q] = [PLACE.get(a), PLACE.get(b)];
  return p !== undefined && q !== undefined && Math.abs(p[0] - q[0]) <= 1.1 && Math.abs(p[1] - q[1]) <= 1;
};
const ALIKE_LATIN = new Set(['ck', 'cq', 'kq', 'cs', 'cz', 'sz', 'xs', 'gj', 'jy', 'iy', 'hj', 'vw', 'bv', 'uw', 'fv', 'pb', 'td', 'kg', 'ou', 'ei', 'ea'].flatMap((pair) => [pair, pair[1]! + pair[0]!]));

/** What one mistake costs, in tenths, so that equal sums are equal; a letter too many, missing or wrong costs 10. */
const COST = { whole: 10, doubled: 3, alike: 5, beside: 6, swapped: 6 } as const;
/** The cost of one Latin letter for another, by their codes: read for every pair of letters, so made once. */
const LATIN = new Int32Array(128 * 128);
for (let a = 0; a < 128; a += 1) for (let b = 0; b < 128; b += 1) {
  const [one, other] = [String.fromCharCode(a), String.fromCharCode(b)];
  LATIN[a * 128 + b] = a === b ? 0 : ALIKE_LATIN.has(one + other) ? COST.alike : beside(one, other) ? COST.beside : COST.whole;
}
const LONGEST = 64;
const rows = [new Int32Array(LONGEST + 1), new Int32Array(LONGEST + 1), new Int32Array(LONGEST + 1)] as const;

/** The cheapest way from `typed` to `name`, in whole mistakes, or Infinity when it costs more than `most`. `alike`: letters of other alphabets that sound alike. */
export function mistyped(typed: string, name: string, most: number, alike: (a: string, b: string) => boolean = () => false): number {
  if (typed === name) return 0;
  const [n, m] = [typed.length, name.length];
  const limit = Math.floor(most * 10 + 1e-6);
  if (Math.abs(n - m) * COST.doubled > limit || m > LONGEST) return Infinity;
  let [before, last, row] = [rows[0], rows[1], rows[2]];
  last[0] = 0;
  for (let j = 1; j <= m; j += 1) last[j] = last[j - 1]! + (j > 1 && name[j - 1] === name[j - 2] ? COST.doubled : COST.whole);
  let leastBefore = 0;
  for (let i = 1; i <= n; i += 1) {
    const a = typed.charCodeAt(i - 1);
    const more = i > 1 && a === typed.charCodeAt(i - 2) ? COST.doubled : COST.whole;
    let least = (row[0] = last[0]! + more);
    for (let j = 1; j <= m; j += 1) {
      const b = name.charCodeAt(j - 1);
      const wrong = a === b ? 0 : a < 128 && b < 128 ? LATIN[a * 128 + b]! : alike(typed[i - 1]!, name[j - 1]!) ? COST.alike : COST.whole;
      let cost = last[j - 1]! + wrong;
      if (last[j]! + more < cost) cost = last[j]! + more;
      const missing = row[j - 1]! + (j > 1 && b === name.charCodeAt(j - 2) ? COST.doubled : COST.whole);
      if (missing < cost) cost = missing;
      if (i > 1 && j > 1 && a === name.charCodeAt(j - 2) && typed.charCodeAt(i - 2) === b && before[j - 2]! + COST.swapped < cost) cost = before[j - 2]! + COST.swapped;
      row[j] = cost;
      if (cost < least) least = cost;
    }
    // (A swap reaches back two rows.)
    if (least > limit && leastBefore > limit) return Infinity;
    leastBefore = least;
    [before, last, row] = [last, row, before];
  }
  return last[m]! <= limit ? last[m]! / 10 : Infinity;
}

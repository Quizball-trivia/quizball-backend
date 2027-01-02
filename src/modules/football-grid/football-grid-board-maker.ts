import { impliedSquare } from './football-grid-implied-squares.js';
import { canonicalFootballGridBoardChecksum, validateFootballGridBoard } from './football-grid.content-validator.js';
import type { FootballGridBoardCandidate } from './football-grid.types.js';

/**
 * Makes Tic Tac Toe boards about one country out of clues the answers in use already know. No AI: a board is good by rules that
 * can be counted. Pure, and heavy (minutes of full processor time): scripts/football-grid-country-boards.ts runs it beside the
 * football database, never the game's servers.
 */

export interface MakerClue {
  key: string;
  definition: string;
  family: string;
  label: string;
  difficulty: string;
  /** Positions in `fame` of the footballers it holds. */
  men: readonly number[];
  /** Share of typed answers that were right; null: too few people had it. */
  rate: number | null;
}
export interface MakerCountry {
  /** The clue of its national side, and of its first league where that is a clue. */
  nation: string;
  league: string | null;
}
export interface MakerInput {
  clues: readonly MakerClue[];
  /** 0 to 100, by footballer. */
  fame: ArrayLike<number>;
  country: MakerCountry;
  /** The six clues of each board the country has already: a new one is not one of these again. */
  had: ReadonlyArray<readonly string[]>;
  /** Clues that are never used, by key. */
  never: ReadonlySet<string>;
  /** The share of right answers over all clues. */
  overall: number;
  want: number;
  seed: number;
}
export interface MadeBoard { rows: [string, string, string]; columns: [string, string, string]; score: number; /** By square, the best known there first. */ known: number[][] }

/** Of most countries, and of one whose footballers the world hardly knows: there the bars are lower. */
const BARS = {
  big: { nation: 10, clubs: 15, starWorld: 45, starNation: 23, starClubs: 42, topNation: 35, outside: 45, least: 3, home: 0.2 },
  small: { nation: 5, clubs: 5, starWorld: 45, starNation: 12, starClubs: 42, topNation: 16, outside: 8, least: 2, home: 0.3 },
} as const;
const WORLD = 20;
/** So few footballers known to the world: a small country. */
const SMALL_BELOW = 40;
/** More boards of it would only say the same again. */
const SMALL_MOST = 60;
const TOP_WORLD = 60;
/** A square with so few right answers needs a real star, and a board holds at most two with five or fewer. */
const FEWEST = 3, STAR_BELOW = 5, THIN = 5, THIN_MOST = 2;
const MIN_SCORE = 0.55;
const KNOWN_KEPT = 6;
/** A clue from outside stands on at most this share of the boards; a club abroad nobody links with a small country on two. */
const SHARE = 0.2;

const plain = (label: string) => label.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\b(fc|cf|ac|sc|afc|club)\b|[^a-z0-9 ]/g, '').trim();
const logit = (p: number) => { const x = Math.min(0.98, Math.max(0.02, p)); return Math.log(x / (1 - x)); };
/** mulberry32: the same seed gives the same boards. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

type Bits = Uint32Array;
const ones = (v: number) => { let x = v - ((v >>> 1) & 0x55555555); x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
const shared = (...sets: Bits[]): number => { let n = 0; for (let i = 0; i < sets[0]!.length; i += 1) { let v = sets[0]![i]!; for (let s = 1; v && s < sets.length; s += 1) v &= sets[s]![i]!; if (v) n += ones(v); } return n; };
const either = (...sets: Bits[]): Bits => sets[0]!.map((_, i) => sets.reduce((v, s) => v | s[i]!, 0));
const both = (a: Bits, b: Bits): Bits => a.map((v, i) => v & b[i]!);

interface Clue extends MakerClue { bits: Bits; size: number; famous: number; home: boolean; logit: number; most: number }

/** One clue for one thing: of two with the same name, or nearly the same men, the longer list stays; but `own`, the country's, whatever its twin holds. */
function oneOfEach(clues: Clue[], own: ReadonlySet<string | null>): Clue[] {
  const out: Clue[] = [];
  for (const c of [...clues].sort((a, b) => Number(own.has(b.key)) - Number(own.has(a.key)) || b.size - a.size || (a.key < b.key ? -1 : 1))) {
    const twin = out.some((o) => {
      if (o.family !== c.family || c.family === 'wildcard') return false;
      if (plain(o.label) === plain(c.label)) return true;
      const n = shared(o.bits, c.bits);
      return n / Math.min(o.size, c.size) > 0.85 && n / Math.max(o.size, c.size) > 0.5;
    });
    if (!twin) out.push(c);
  }
  return out;
}

/** The country's clubs: most of their men played in its league and enough are its own; without such a league, clubs of mostly its own men. */
function homeClubs(all: Clue[], nation: Clue, league: Clue | undefined): Clue[] {
  const leagues = all.filter((c) => c.family === 'league');
  return all.filter((c) => {
    if (c.family !== 'club' || /\b(B|II|Castilla)$/.test(c.label)) return false;
    const own = shared(c.bits, nation.bits) / c.size;
    if (!league) return own > 0.6;
    const main = leagues.map((l) => ({ l, n: shared(c.bits, l.bits) })).sort((a, b) => b.n - a.n)[0];
    return main?.l === league && main.n / c.size > 0.25 && own > 0.2;
  });
}

export function makeCountryBoards({ clues, fame, country, had, never, overall, want: most, seed }: MakerInput): MadeBoard[] {
  const words = Math.ceil(fame.length / 32);
  const over = (bar: number): Bits => { const b = new Uint32Array(words); for (let i = 0; i < fame.length; i += 1) if (fame[i]! >= bar) b[i >>> 5]! |= 1 << (i & 31); return b; };
  const world = over(WORLD);
  const all = oneOfEach(clues.filter((c) => !never.has(c.key) && c.men.length > 0).map((c) => {
    const bits = new Uint32Array(words);
    for (const man of c.men) bits[man >>> 5]! |= 1 << (man & 31);
    return { ...c, bits, size: shared(bits), famous: shared(bits, world), home: false, logit: logit(c.rate ?? 0.5), most: 0 };
  }), new Set([country.nation, country.league]));
  const nation = all.find((c) => c.key === country.nation);
  const league = country.league ? all.find((c) => c.key === country.league) : undefined;
  if (!nation || (country.league && !league)) return [];
  const small = nation.famous < SMALL_BELOW;
  const bar = small ? BARS.small : BARS.big;
  const want = small ? Math.min(most, SMALL_MOST) : most;
  const clubs = homeClubs(all, nation, league).filter((c) => small || c.famous >= 12);
  for (const c of [...clubs, nation, ...(league ? [league] : [])]) c.home = true;
  const there = clubs.length ? either(...clubs.map((c) => c.bits)) : new Uint32Array(words);
  // Known there: whom the world knows, their own national side from a lower bar, the men of their clubs from one between.
  const known = either(world, both(nation.bits, over(bar.nation)), both(there, over(bar.clubs)));
  const star = either(over(bar.starWorld), both(nation.bits, over(bar.starNation)), both(there, over(bar.starClubs)));
  const top = either(over(TOP_WORLD), both(nation.bits, over(bar.topNation)));
  const ownKnown = both(nation.bits, over(bar.starNation));
  // A team-mate of somebody from anywhere says nothing about the country.
  const pool = all.filter((c) => c.family !== 'teammate' && (c.home || c.family !== 'club' || c.famous >= bar.outside));
  for (const c of pool) c.most = Math.max(2, c.home ? want * bar.home : c.family !== 'club' || !small ? want * SHARE : shared(c.bits, ownKnown) >= 2 ? want / 8 : 2);

  const index = new Map(pool.map((c, i) => [c, i]));
  const squares = new Map<number, { n: number; known: number } | null>();
  const square = (a: Clue, b: Clue) => {
    const [i, j] = [index.get(a)!, index.get(b)!];
    const id = i < j ? i * pool.length + j : j * pool.length + i;
    let s = squares.get(id);
    if (s === undefined) {
      const n = a === b ? 0 : shared(a.bits, b.bits);
      const k = n >= FEWEST ? shared(a.bits, b.bits, known) : 0;
      const good = k >= 2 && shared(a.bits, b.bits, star) > 0 && (n >= STAR_BELOW || shared(a.bits, b.bits, top) > 0)
        && !impliedSquare({ key: a.key, family: a.family, members: a.size }, { key: b.key, family: b.family, members: b.size }, n);
      s = good ? { n, known: k } : null;
      squares.set(id, s);
    }
    return s;
  };
  const beside = new Map<Clue, Clue[]>();
  const fits = (c: Clue) => { let out = beside.get(c); if (!out) beside.set(c, out = pool.filter((o) => square(c, o))); return out; };

  const mean = logit(overall);
  const scoreOf = (r: Clue[], c: Clue[]) => r.reduce((sum, a) => sum + c.reduce((s, b) => s + 1 / (1 + Math.exp(mean - a.logit - b.logit)), 0), 0) / 9;
  const rnd = random(seed);
  const draw = (from: Clue[], weight: (c: Clue) => number): Clue => {
    const weights = from.map(weight);
    let at = rnd() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < from.length; i += 1) { at -= weights[i]!; if (at <= 0) return from[i]!; }
    return from.at(-1)!;
  };
  const used = new Map<Clue, number>();
  const times = (c: Clue) => used.get(c) ?? 0;
  const alike = small ? 4 : 3;
  const seen: Array<ReadonlySet<string>> = had.map((keys) => new Set(keys));
  const home = pool.filter((c) => c.home);
  const biggest = home.filter((c) => c.family === 'club').sort((a, b) => b.size - a.size)[0];
  const out: MadeBoard[] = [];
  for (let misses = 0; out.length < want && misses < (small ? 60 : 25);) {
    let best: { value: number; r: Clue[]; c: Clue[]; score: number } | undefined;
    for (let t = 0; t < (small ? 5_000 : 1_000) && !(best && best.value > 10 && t > 60); t += 1) {
      const open = home.filter((c) => times(c) < c.most);
      if (open.length < 2) break;
      const one = draw(open, (c) => 1 / (1 + times(c)));
      const two = draw(open.filter((c) => c !== one), (c) => 1 / (1 + times(c)));
      const [r, c]: [Clue[], Clue[]] = square(one, two) && rnd() < 0.7 ? [[one], [two]] : [[one, two], []];
      while (r.length < 3 || c.length < 3) {
        const row = r.length < 3 && (r.length <= c.length || c.length === 3);
        const [side, across] = row ? [r, c] : [c, r];
        const from = (across.length ? fits(across[0]!) : pool).filter((x) => times(x) < x.most && !r.includes(x) && !c.includes(x) && across.every((a) => square(a, x)));
        if (from.length === 0) break;
        const atHome = [...r, ...c].filter((x) => x.home).length;
        side.push(draw(from, (x) => (1 + times(x)) ** -1.5 * (1 + Math.min(x.famous, 200) / 100) * (x.home && atHome < 3 ? 3 : 1) * (x.family === 'manager' ? 0.35 : 1)));
      }
      if (r.length < 3 || c.length < 3) continue;
      const six = [...r, ...c];
      const count = (family: string) => six.filter((x) => x.family === family).length;
      if (count('wildcard') > 1 || count('manager') > 1 || count('league') > 2 || [r, c].some((side) => side.filter((x) => x.difficulty === 'hard').length > 1)) continue;
      const atHome = six.filter((x) => x.home).length;
      if (atHome < bar.least) continue;
      const nine = r.flatMap((a) => c.map((b) => square(a, b)!));
      if (nine.filter((s) => s.n <= THIN).length > THIN_MOST) continue;
      const score = scoreOf(r, c);
      if (score < MIN_SCORE || seen.some((s) => six.filter((x) => s.has(x.key)).length > alike)) continue;
      const value = Math.min(6, ...nine.map((s) => s.known)) + nine.reduce((sum, s) => sum + Math.min(8, s.known), 0) / 9 + (atHome >= 3 ? 1 : 0) + (count('manager') ? 0 : 0.7)
        // Nearly every board of a small country has its nation or its biggest club. One with both costs two days: no clue stands on more than a third.
        - (small && biggest && six.includes(nation) && six.includes(biggest) ? 4 : 0);
      if (!best || value > best.value) best = { value, r, c, score };
    }
    if (!best) { misses += 1; continue; }
    const { r, c, score } = best;
    const points = (man: number) => fame[man]! + (has(nation.bits, man) ? 15 : 0) + (has(there, man) ? 4 : 0);
    const cells = r.flatMap((a) => c.map((b) => a.men.filter((man) => has(b.bits, man))));
    const ranked = cells.map((men) => men.filter((man) => has(known, man)).sort((a, b) => points(b) - points(a) || a - b).slice(0, KNOWN_KEPT));
    seen.push(new Set([...r, ...c].map((x) => x.key)));
    const keys = (side: Clue[]) => side.map((x) => x.key) as [string, string, string];
    const as = (side: Clue[]) => side.map((x) => ({ id: x.key, key: x.key, difficulty: x.difficulty }));
    // The same check every board goes through: nine different footballers can fill it, among the rest.
    const { valid } = validateFootballGridBoard({
      rows: as(r), columns: as(c), checksum: canonicalFootballGridBoardChecksum(keys(r), keys(c)), theme: 'country',
      cells: cells.map((men, i) => ({ playerIds: men.map(String), recognizablePlayerIds: ranked[i]!.map(String) })),
    } as unknown as FootballGridBoardCandidate);
    if (!valid) { misses += 1; continue; }
    for (const x of [...r, ...c]) used.set(x, times(x) + 1);
    out.push({ rows: keys(r), columns: keys(c), score, known: ranked });
  }
  return out;
}
const has = (bits: Bits, man: number) => (bits[man >>> 5]! >>> (man & 31)) & 1;

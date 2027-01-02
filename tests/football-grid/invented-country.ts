import type { MakerClue, MakerInput } from '../../src/modules/football-grid/football-grid-board-maker.js';

/*
 * An invented country, Vesperia: 600 footballers, its own league and fourteen clubs in it, clubs and countries abroad. Man i's clubs, country
 * and trait follow from his number, so every square is known.
 */
export const MEN = 600;
/** The keys its nation and its league go by. */
export const NATION = 'country-turkey', LEAGUE = 'league:super-lig';
const list = (fn: (i: number) => boolean) => Array.from({ length: MEN }, (_, i) => i).filter(fn);
const mix = (i: number, salt: number) => { const x = Math.imul((i + 1) ^ Math.imul(salt + 7, 40503), 2654435761); return Math.imul(x ^ (x >>> 15), 2246822519) >>> 11; };
const clue = (key: string, family: string, label: string, men: number[], more: Partial<MakerClue> = {}): MakerClue => ({ key, definition: key, family, label, difficulty: 'easy', men, rate: 0.7, ...more });
const at = (salt: number, share: number) => (i: number) => mix(i, salt) % 100 < share;
const own = (i: number) => i % 2 === 0;
const inLeague = (i: number) => own(i) || mix(i, 99) % 100 < 40;
export const clues: MakerClue[] = [
  clue(NATION, 'country', 'Vesperia', list(own)),
  clue(LEAGUE, 'league', 'Vesper League', list(inLeague)),
  clue('league:lumen', 'league', 'Lumen League', list((i) => mix(i, 98) % 100 < 45)),
  ...Array.from({ length: 14 }, (_, k) => clue(`club:home-${k}`, 'club', `Home ${k}`, list((i) => inLeague(i) && at(k, 30)(i)))),
  ...Array.from({ length: 14 }, (_, k) => clue(`club:away-${k}`, 'club', `Away ${k}`, list((i) => mix(i, 98) % 100 < 45 && at(120 + k, 45)(i)))),
  ...Array.from({ length: 6 }, (_, k) => clue(`country:other-${k}`, 'country', `Other ${k}`, list((i) => !own(i) && mix(i, 50) % 6 === k))),
  ...Array.from({ length: 4 }, (_, k) => clue(`wildcard:position-${k}`, 'wildcard', `Trait ${k}`, list((i) => mix(i, 60) % 4 === k))),
  clue('teammate:zorq', 'teammate', 'Club teammate of Zorq', list(at(70, 50))),
  clue('manager:quill', 'manager', 'Quill', list(at(71, 40))),
];
export const fame = Array.from({ length: MEN }, (_, i) => mix(i, 5) % 80);
export const input = (over: Partial<MakerInput> = {}): MakerInput => ({
  clues, fame, country: { nation: NATION, league: LEAGUE }, had: [], never: new Set(), overall: 0.6, want: 12, seed: 7, ...over,
});
export const HOME = new Set([NATION, LEAGUE, ...Array.from({ length: 14 }, (_, k) => `club:home-${k}`)]);
export const menOf = new Map(clues.map((c) => [c.key, new Set(c.men)]));
export const keysOf = (b: { rows: string[]; columns: string[] }) => [...b.rows, ...b.columns];


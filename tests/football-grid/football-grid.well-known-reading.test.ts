import { describe, expect, it } from 'vitest';
import {
  footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer, type FootballGridPlayerNameRecord,
} from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';

// Invented footballers only: this repository is public.
interface Man { id: string; name: string; ka: string; ar?: string; fame: number; renown: number; also?: string[]; game?: string }
const MEN: Man[] = [
  { id: 'star', name: 'Orvin Vaarland', ka: 'ორვინ ვაარლანდი', fame: 100, renown: 30 },
  { id: 'little', name: 'Kristo Varland', ka: 'კრისტო ვარლანდი', fame: 1, renown: 2, also: ['Varland', 'ვარლანდ', 'ვარლანდი'] },
  { id: 'teddo', name: 'Teddo', ka: 'ტედო', ar: 'تيدو', fame: 60, renown: 40 },
  { id: 'jonar', name: 'Jonar Teddo', ka: 'ჟონარ ტედო', ar: 'جونار تيدو', fame: 5, renown: 8 },
  { id: 'gomar', name: 'Luk Gomarez', ka: 'ლუკ გომარესი', fame: 70, renown: 40 },
  { id: 'known', name: 'Piet Gomares', ka: 'პიტ გომარეში', fame: 60, renown: 35, also: ['Gomares', 'გომარეში'] },
  { id: 'silmar', name: 'Jonaro Teddo', ka: 'ჟონარო ტედო', fame: 95, renown: 60, game: 'Teddo' },
  { id: 'middling', name: 'Pol Vaarlund', ka: 'პოლ ვაარლუნდი', fame: 5, renown: 25, also: ['Varlund', 'ვარლუნდი'] },
  { id: 'lund', name: 'Osk Vaarlundt', ka: 'ოსკ ვაარლუნდტი', fame: 100, renown: 60 },
  { id: 'half', name: 'Mik Torbes', ka: 'მიკ ტორბესი', fame: 5, renown: 11, also: ['Torbes', 'ტორბესი'] },
  { id: 'young', name: 'Lars Thorbes', ka: 'ლარს თორბესი', fame: 60, renown: 12 },
  { id: 'benstar', name: 'Ben Kaarsholt', ka: 'ბენ კაარსჰოლტი', fame: 90, renown: 50 },
  { id: 'benlittle', name: 'Ben Karsolt', ka: 'ბენ კარსოლტი', fame: 1, renown: 2 },
  { id: 'lestar', name: 'Le Vaarnholt', ka: 'ლე ვაარნჰოლტი', fame: 90, renown: 50 },
  { id: 'lelittle', name: 'Le Varnolt', ka: 'ლე ვარნოლტი', fame: 1, renown: 2 },
  { id: 'vanstar', name: 'Van Kaarsholt', ka: 'ვან კაარსჰოლტი', fame: 90, renown: 50 },
  { id: 'vanlittle', name: 'Van Karsolt', ka: 'ვან კარსოლტი', fame: 1, renown: 2 },
  { id: 'longstar', name: 'Aleksander Kaarsholtstrandberg', ka: 'ალექსანდერ კაარსჰოლტსტრანდბერგი', fame: 90, renown: 50 },
  { id: 'longlittle', name: 'Aleksander Karsoltstrandberg', ka: 'ალექსანდერ კარსოლტსტრანდბერგი', fame: 1, renown: 2 },
  { id: 'twin', name: 'Orvin Vaarland', ka: 'ორვინ ვორლანდი', fame: 2, renown: 2 },
];
const record = (playerId: string, text: string): FootballGridAliasRecord =>
  ({ id: `${playerId}:${text}`, playerId, alias: text, normalizedAlias: normalizeFootballGridAnswer(text), locale: 'en', acceptancePolicy: 'exact' });
const aliasesByPlayer = new Map(MEN.map((man) => [man.id, [man.name, man.ka, ...(man.also ?? [])].map((text) => record(man.id, text))]));
const universe = footballGridNameUniverse([aliasesByPlayer]);
const renown = new Map(MEN.map((man) => [man.id, man.renown]));
const NAMES = footballerNamesOf(buildUniverse('well-known', MEN.filter((man) => man.id !== 'twin')
  .map((man) => ({ pid: `r-${man.id}`, name: man.name, game: man.game ?? man.name.split(' ').at(-1)!, fame: man.fame, aliases: [man.ka] }))));

const type = (text: string, valid: string[], { used = [] as string[], names = NAMES as typeof NAMES | null } = {}) => {
  const men = MEN.filter((man) => valid.includes(man.id));
  const boardPlayerNames: FootballGridPlayerNameRecord[] = men.map((man) => ({ playerId: man.id, nameEn: man.name, nameKa: man.ka, nameAr: man.ar ?? null }));
  return resolveFootballGridAnswer({
    submittedText: text, aliases: men.flatMap((man) => aliasesByPlayer.get(man.id)!), validPlayerIds: valid, boardPlayerIds: valid, usedPlayerIds: used,
    boardPlayerNames, universe, renown, names,
  });
};

/** Refused by the list alone, so the second reading is what is tested. */
const refused = (text: string, valid: string[]): void => {
  expect(type(text, valid, { names: null }).outcome, `${text}, list alone`).toBe('wrong');
  expect(type(text, valid).outcome, text).toBe('wrong');
};

describe('a refused text read once more for a well-known right answer', () => {
  it('a little-known namesake does not take a star\'s name as it sounds', () => {
    expect(type('ვარლანდ', ['star'], { names: null })).toMatchObject({ outcome: 'wrong', diagnostics: { reason: 'recognized_not_in_cell' } });
    expect(type('ვარლანდ', ['star'])).toMatchObject({ outcome: 'correct', playerId: 'star' });
    expect(type('ვარლანდი', ['star'])).toMatchObject({ outcome: 'correct', playerId: 'star' });
  });

  it('the little-known man is still himself in his own square, and by his full name anywhere', () => {
    expect(type('ვარლანდ', ['little'])).toMatchObject({ outcome: 'correct', playerId: 'little' });
    for (const text of ['Kristo Varland', 'Varland Kristo', 'კრისტო ვარლანდი']) refused(text, ['star']);
  });

  it('somebody\'s first name and surname never name a man known by one of them, in any alphabet', () => {
    for (const text of ['Jonar Teddo', 'ჟონარ ტედო', 'ტედო ჟონარ']) refused(text, ['teddo']);
  });

  it('the full name of a namesake is the star\'s too when it is his very name', () => {
    expect(type('ორვინ ვორლანდი', ['star'])).toMatchObject({ outcome: 'correct', playerId: 'star' });
  });

  it('another man\'s misspelt full name is not credited to one who shares his nickname', () => {
    for (const text of ['Jonaro Teddo', 'Jonaro Tedo', 'Jonarro Teddo', 'ჟონაროო ტედო']) refused(text, ['teddo']);
    expect(type('Jonarro Teddo', ['silmar'])).toMatchObject({ outcome: 'correct', playerId: 'silmar' });
  });

  it('nobody well known gives his name away, nor one at least half as known', () => {
    for (const text of ['Varlund', 'ვარლუნდი']) refused(text, ['lund']);
    for (const text of ['Torbes', 'ტორბესი']) refused(text, ['young']);
  });

  it('a full name stands though it opens with a word like "Ben", or is typed as one word', () => {
    for (const text of ['Ben Karsolt', 'ბენ კარსოლტი', 'BenKarsolt', 'ბენკარსოლტი']) refused(text, ['benstar']);
    for (const text of ['Le Varnolt', 'ლე ვარნოლტი']) refused(text, ['lestar']);
    for (const text of ['Van Karsolt', 'ვან კარსოლტი']) refused(text, ['vanstar']);
    for (const text of ['ალექსანდერ კარსოლტსტრანდბერგი', 'ალექსანდერკარსოლტსტრანდბერგი']) refused(text, ['longstar']);
    for (const text of ['KristoVarland', 'კრისტოვარლანდი']) refused(text, ['star']);
  });

  it('a known footballer\'s name stays his', () => {
    expect(type('გომარეში', ['gomar']).outcome).toBe('wrong');
    expect(type('Gomares', ['gomar']).outcome).toBe('wrong');
  });

  it('a star who does not fit the square is not credited, and one played already is said to be', () => {
    expect(type('ვარლანდ', ['gomar']).outcome).toBe('wrong');
    expect(type('ვარლანდ', ['star'], { used: ['star'] })).toMatchObject({ outcome: 'already_used', playerId: 'star' });
  });

  it('nothing is read anew while the footballers\' names are loading', () => {
    expect(type('ვარლანდ', ['star'], { names: { ...NAMES, pending: () => true } }).outcome).toBe('wrong');
  });
});

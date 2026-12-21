import { describe, expect, it } from 'vitest';
import { labelGaps, playerNameGaps } from '../../src/modules/football-grid/football-grid.languages.js';

// Invented names: a Lumen club and a Quill footballer.
const latin = Object.fromEntries(['en', 'es', 'tr', 'pt', 'de', 'fr', 'it', 'id'].map((locale) => [locale, 'Lumen']));

describe('Tic Tac Toe languages', () => {
  it('takes Georgian written in capitals (Mtavruli) as Georgian', () => {
    expect(labelGaps('club', { ...latin, ka: 'ᲚᲣᲛᲔᲜᲘ', ru: 'Люмен', el: 'Λούμεν', ar: 'لومن' })).toEqual([]);
    expect(playerNameGaps({ en: 'Ivo Quill', ka: 'ᲘᲕᲝ ᲙᲕᲘᲚᲘ', ru: 'Иво Квилл', el: 'Ίβο Κουίλ', ar: 'إيفو كويل' })).toEqual([]);
  });

  it('still flags a Georgian label left in Latin letters', () => {
    expect(labelGaps('club', { ...latin, ka: 'Lumen', ru: 'Люмен', el: 'Λούμεν', ar: 'لومن' })).toEqual(['ka']);
  });
});

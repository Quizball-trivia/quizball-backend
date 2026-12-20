import { describe, expect, it } from 'vitest';
import '../setup.js';
import { labelGaps, playerNameGaps } from '../../src/modules/football-grid/football-grid.languages.js';

// Invented names.
const latin = Object.fromEntries(['es', 'en', 'tr', 'pt', 'de', 'fr', 'it', 'id'].map((locale) => [locale, 'Lumen City']));
const full = { ...latin, ka: 'ლუმენ სიტი', ru: 'Люмен Сити', el: 'Λούμεν Σίτι', ar: 'لومن سيتي' };

describe('languages of a Tic Tac Toe label', () => {
  it('finds nothing in a label written in all twelve', () => expect(labelGaps('club', full)).toEqual([]));
  it('counts an empty text and a Latin name in a language with its own letters', () => {
    expect(labelGaps('club', { ...full, de: ' ', ka: 'Lumen City', ar: null })).toEqual(['ka', 'de', 'ar']);
    expect(labelGaps('club', { ...full, el: 'Lumen City' })).toEqual(['el']);
  });
  it('finds a look-alike letter of another alphabet', () => {
    expect(labelGaps('club', { ...full, ru: 'Люმен Сити', de: 'Lumеn City' })).toEqual(['ru', 'de']);
    expect(playerNameGaps({ ka: 'ივო', ru: 'Ивo', el: 'Ίβο', ar: 'إيفو' })).toEqual(['ru']);
    expect(labelGaps('club', { ...full, el: 'FC Λούμεν', ka: 'ლუმენ A' })).toEqual([]);
  });
  it('lets Greek keep a competition in Latin letters', () => expect(labelGaps('league', { ...full, el: 'Lumen League' })).toEqual([]));
  it('asks a footballer for the four languages with their own letters only', () => {
    expect(playerNameGaps({ ka: 'ივო', ru: 'Иво', el: 'Ίβο', ar: 'إيفو' })).toEqual([]);
    expect(playerNameGaps({ ka: 'ივო', ru: 'Ivo' })).toEqual(['ru', 'el', 'ar']);
  });
});

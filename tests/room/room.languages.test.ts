import { describe, expect, it } from 'vitest';
import { languageGaps } from '../../src/modules/room/room.languages.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

// Invented words only. A letter of the language's own script where it has one.
const OWN: Record<string, string> = { ka: 'ა', ru: 'я', el: 'α', ar: 'ب' };
const all = (en: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, OWN[l] ? `${OWN[l]} ${en}` : en]));

describe('languageGaps', () => {
  const prompt = all('Which invented club won the Vexa Shield?');
  const options = ['Orlan United', 'Quorn City', 'Tarsk Rovers', 'Zemba FC'].map(all);

  it('passes a question written whole in every language', () => {
    expect(languageGaps({ sentences: [prompt], options })).toEqual([]);
  });

  it('names a language where two options read the same, case and spaces aside', () => {
    const twin = [options[0]!, { ...options[1]!, ru: ` ${options[0]!.ru!.toUpperCase()} ` }, options[2]!, options[3]!];
    expect(languageGaps({ sentences: [prompt], options: twin })).toEqual(['Two options read the same in: ru']);
  });

  it('treats inner double spaces and decomposed letters as the same text', () => {
    const twin = [{ ...options[0]!, fr: 'Caf\u00e9  Rovers' }, { ...options[1]!, fr: 'Cafe\u0301 Rovers' }, options[2]!, options[3]!];
    expect(languageGaps({ sentences: [prompt], options: twin })).toEqual(['Two options read the same in: fr']);
  });

  it('names the broken words, in a sentence or in an option', () => {
    const sentence = { ...prompt, ka: 'რომელმა клубმა მოიგო?' };
    expect(languageGaps({ sentences: [sentence], options }).join()).toMatch(/Broken words in: .*ka/);
    const broken = [{ ...options[0]!, el: 'Ορλαν Γιουνάιтед' }, ...options.slice(1)];
    expect(languageGaps({ sentences: [prompt], options: broken }).join()).toMatch(/Broken words in: .*el/);
  });
});

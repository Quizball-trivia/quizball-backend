import { describe, expect, it } from 'vitest';
import { containsWords, isAcceptedGuess, normalizeAnswer, playersKnown, samePlayer } from '../../src/modules/pistas/pistas.normalize.js';
import {
  addDays, boardDay, CONTENT_START, dayEndsAt, isClosedDay, isPlayableDay, RANKED_START, rankedDay, releaseDay,
} from '../../src/modules/pistas/pistas.days.js';

describe('pistas answer normalisation', () => {
  it('ignores case, accents, punctuation and spacing; keeps digits and non-Latin letters', () => {
    for (const v of ['Dé Lorén', 'de loren', 'DE-LORÉN', '  de   lorén ', 'Dé.Lorén!', 'de_loren']) expect(normalizeAnswer(v)).toBe('de loren');
    expect(normalizeAnswer("N'Tolo Varné")).toBe('n tolo varne');
    expect(normalizeAnswer('Çetinoğlu')).toBe('cetinoglu');
    expect(normalizeAnswer('İnan Gürdoğ')).toBe('inan gurdog');
    expect(normalizeAnswer('ტესტი სახელი')).toBe('ტესტი სახელი');
    expect(normalizeAnswer('Número 7')).toBe('numero 7');
    expect(normalizeAnswer('!!! ?')).toBe('');
  });

  it('folds the Latin letters NFD leaves whole the way players type them', () => {
    expect(normalizeAnswer('Østvik')).toBe('ostvik');
    expect(normalizeAnswer('Yılmazer')).toBe('yilmazer');
    expect(normalizeAnswer('Władek')).toBe('wladek');
    expect(normalizeAnswer('Straße')).toBe('strasse');
  });

  it('a guess matches regardless of spaces and punctuation, never of letters', () => {
    const accepted = ['lora', 'juan lora', 'n dala marti', 'van der oort'];
    for (const guess of ['L.O.R.A', '  lora  ', 'NDala Martí', "N'Dala  Marti", 'VanDerOort', 'van-der-oort']) {
      expect(isAcceptedGuess(accepted, normalizeAnswer(guess)), guess).toBe(true);
    }
    for (const guess of ['lor', 'loraa', 'juan', '...', '']) expect(isAcceptedGuess(accepted, normalizeAnswer(guess)), guess).toBe(false);
  });

  it("samePlayer: a display name matching the other side's display or alias is the same player; a shared surname is not", () => {
    const longName = { display: ['Juan Carlos Pérez Gómez'], accepted: ['Juanca', 'Juan Carlos Pérez Gómez'] };
    expect(samePlayer({ display: ['Juanca'], accepted: ['Juanca'] }, longName)).toBe(true);
    expect(samePlayer(longName, { display: ['Juanca'], accepted: [] })).toBe(true);
    expect(samePlayer({ display: ['Ana Sánchez'], accepted: ['Sánchez', 'Ana'] }, { display: ['Bea Sánchez'], accepted: ['Sánchez', 'Bea'] })).toBe(false);
  });

  it('playersKnown: says of many players at once what comparing each pair says, also of those added later', () => {
    type Player = { display: string[]; accepted: string[] };
    const read = (values: string[]) => values.map(normalizeAnswer).filter((name) => name.length > 2);
    const pair = (a: Player, b: Player) => read(a.display).some((name) => read([...b.display, ...b.accepted]).includes(name))
      || read(b.display).some((name) => read([...a.display, ...a.accepted]).includes(name));
    const names = ['Ana Vord', 'Vord', 'ANA  vórd', 'Bea Lunt', 'Lunt', 'Jô', 'Beá', 'Kesto', 'Kesto Marn', 'Marn'];
    let seed = 7;
    const pick = (upTo: number) => { seed = (seed * 48271) % 2147483647; return Array.from({ length: seed % (upTo + 1) }, (_, i) => names[Math.floor(seed / (i + 3)) % names.length]!); };
    const player = () => ({ display: pick(2), accepted: pick(3) });
    const said = { yes: 0, no: 0 };
    for (let round = 0; round < 500; round += 1) {
      const others = [player(), player(), player()];
      const asked = player();
      const known = playersKnown(others.slice(0, 2));
      known.add(others[2]!);
      const expected = others.some((other) => pair(asked, other));
      expect(samePlayer(asked, others[0]!)).toBe(pair(asked, others[0]!));
      expect(known.has(asked)).toBe(expected);
      said[expected ? 'yes' : 'no'] += 1;
    }
    expect(Math.min(said.yes, said.no)).toBeGreaterThan(50);
  });

  it('matches whole words only', () => {
    expect(containsWords('jugo con de loren en el sur', 'de loren')).toBe(true);
    expect(containsWords('de loren', 'de loren')).toBe(true);
    expect(containsWords('jugo con varelita', 'varela')).toBe(false);
    expect(containsWords('anything', '')).toBe(false);
  });
});

describe('pistas release calendar', () => {
  it('a day is playable from its own Buenos Aires midnight: never a future or preview day', () => {
    const sep28 = new Date('2026-09-28T15:00:00Z');
    expect(isPlayableDay('2026-09-27', sep28)).toBe(true);
    expect(isPlayableDay('2026-09-28', sep28)).toBe(true);
    expect(isPlayableDay('2026-09-29', sep28)).toBe(false);
    expect(isPlayableDay('2026-09-26', sep28)).toBe(false);
    // Before the first content day nothing is playable, not even the first day.
    expect(isPlayableDay(CONTENT_START, new Date('2026-09-26T15:00:00Z'))).toBe(false);
    expect(isPlayableDay('2026-09-29', new Date('2026-09-29T02:59:59Z'))).toBe(false);
    expect(isPlayableDay('2026-09-29', new Date('2026-09-29T03:00:00Z'))).toBe(true);
    // Open-ended: past the first 74 days the same rule holds (the seeded rows are the end).
    const after = new Date('2026-12-20T15:00:00Z');
    expect(isPlayableDay('2026-12-20', after)).toBe(true);
    expect(isPlayableDay('2026-12-21', after)).toBe(false);
  });

  it('ranks today from RANKED_START on, with no fixed end', () => {
    expect(rankedDay(new Date('2026-09-28T15:00:00Z'))).toBeNull();
    expect(rankedDay(new Date('2026-09-29T15:00:00Z'))).toBe('2026-09-29');
    expect(rankedDay(new Date('2026-10-27T15:00:00Z'))).toBe('2026-10-27');
    expect(rankedDay(new Date('2026-12-09T15:00:00Z'))).toBe('2026-12-09');
    expect(rankedDay(new Date('2026-12-10T15:00:00Z'))).toBe('2026-12-10');
    expect(boardDay(new Date('2026-09-28T15:00:00Z'))).toBe(RANKED_START);
    expect(boardDay(new Date('2026-09-30T15:00:00Z'))).toBe('2026-09-30');
    expect(boardDay(new Date('2026-12-15T15:00:00Z'))).toBe('2026-12-15');
  });

  it('a day closes at the next Buenos Aires midnight, where releaseDay rolls over', () => {
    expect(isClosedDay('2026-09-28', new Date('2026-09-29T02:59:59Z'))).toBe(false);
    expect(isClosedDay('2026-09-28', new Date('2026-09-29T03:00:00Z'))).toBe(true);
    expect(dayEndsAt('2026-09-28').toISOString()).toBe('2026-09-29T03:00:00.000Z');
    for (let i = 0; i < 74; i += 1) {
      const day = addDays(CONTENT_START, i);
      const end = dayEndsAt(day).getTime();
      expect(releaseDay(new Date(end - 1))).toBe(day);
      expect(releaseDay(new Date(end))).toBe(addDays(day, 1));
    }
  });
});

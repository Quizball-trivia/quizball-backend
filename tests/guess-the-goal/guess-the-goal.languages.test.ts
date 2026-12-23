import { describe, expect, it } from 'vitest';
import { i18nTextSchema } from '../../src/modules/guess-the-goal/guess-the-goal.schemas.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

describe('goal texts', () => {
  it('keep every site language when the seed validates them', () => {
    const text = Object.fromEntries(ROOM_LOCALES.map((locale) => [locale, `Invented goal (${locale})`]));
    expect(i18nTextSchema.parse(text)).toEqual(text);
  });
});

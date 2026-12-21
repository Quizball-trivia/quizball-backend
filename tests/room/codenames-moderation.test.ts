import { describe, expect, it } from 'vitest';
import { isClueBlocked } from '../../src/modules/room/games/codenames/codenames.moderation.js';
import { clueProblem } from '../../src/modules/room/games/codenames/codenames.rules.js';

describe('Codenames clue moderation in French, Portuguese and German', () => {
  it.each(['Putain', 'Enculés', 'ta gueule', 'caralho', 'foda-se', 'Wichser'])('refuses %s', (clue) => {
    expect(isClueBlocked(clue)).toBe(true);
    expect(clueProblem(clue, new Set())).toBe('blocked');
  });

  it('folds œ and ß, typed or not', () => {
    expect(isClueBlocked('SCHEISS')).toBe(true);
    expect(isClueBlocked('scheiß')).toBe(true);
    expect(isClueBlocked('cœur')).toBe(false);
    expect(isClueBlocked('coeur')).toBe(false);
  });

  // Ordinary words of one language, or real football names, that look like a word of another.
  it.each(['con', 'Foden', 'Fodé', 'Porro', 'Arschawin', 'Nuttall', 'culé'])('lets %s through', (clue) => {
    expect(isClueBlocked(clue)).toBe(false);
  });

  it('keeps the older languages blocked', () => {
    for (const clue of ['fuck', 'mierda', 'orospu', 'сука', 'ტრაკი']) expect(isClueBlocked(clue)).toBe(true);
  });
});

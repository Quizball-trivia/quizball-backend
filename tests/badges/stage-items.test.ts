import { describe, expect, it } from 'vitest';
import '../setup.js';
import { config } from '../../src/core/config.js';
import { botStageItems } from '../../src/modules/badges/badges.flair.js';
import { BOT_CELEBRATIONS, BOT_TIFOS } from '../../src/modules/room/games/zone-match/zone-match.loadouts.js';

describe('botStageItems', () => {
  const ids = Array.from({ length: 400 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

  it('is the same set every time for one bot, and only items a player could buy', () => {
    for (const id of ids) {
      const items = botStageItems(id);
      expect(botStageItems(id)).toEqual(items);
      expect(items.ball).toBeUndefined();
      if (items.celebration) expect(BOT_CELEBRATIONS).toContain(items.celebration);
      if (items.tifo) expect(BOT_TIFOS).toContain(items.tifo);
    }
  });

  it('wears the free ones about half the time, mostly the cheaper bought ones otherwise', () => {
    const sets = ids.map(botStageItems);
    const bought = sets.filter((s) => s.celebration).length / sets.length;
    expect(bought).toBeGreaterThan(0.35);
    expect(bought).toBeLessThan(0.65);
    const cheap = sets.filter((s) => s.tifo && BOT_TIFOS.indexOf(s.tifo) < BOT_TIFOS.length / 2).length;
    expect(cheap).toBeGreaterThan(sets.filter((s) => s.tifo).length / 2);
  });

  it('keys the set with the next secret when an optional key is set but empty', () => {
    // Over many bots: a single set is too small to tell a keyed hash from an unkeyed one.
    const keyed = ids.map(botStageItems);
    const saved = config.GUEST_SIGNAL_HMAC_KEY;
    config.GUEST_SIGNAL_HMAC_KEY = '';
    try {
      expect(ids.map(botStageItems)).toEqual(keyed);
    } finally {
      config.GUEST_SIGNAL_HMAC_KEY = saved;
    }
  });
});

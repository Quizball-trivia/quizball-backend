import { describe, expect, it } from 'vitest';
import { dressBot, type StickerOption, type WardrobeItem, type WardrobeSlot } from '../../src/modules/synthetic-bots/bot-wardrobe.js';

const item = (slot: WardrobeSlot, name: string, rarity: WardrobeItem['rarity'] = null): WardrobeItem => ({ productId: `${slot}:${name}`, slot, item: name, rarity });
const SHOP: WardrobeItem[] = [
  ...['jersey_spain', 'jersey_real', 'jersey_georgia_retro', 'jersey_street_football', 'jersey_neon_training'].map((j) => item('jersey', j, 'legendary')),
  item('frame', 'frame_spain', 'rare'), item('frame', 'frame_turkey', 'rare'), item('frame', 'frame_chalk', 'starter'),
  item('stadium', 'local', 'rare'), item('stadium', 'madrid', 'legendary'), item('stadium', 'piraeus', 'epic'),
  item('boots', 'boots_red', 'common'), item('boots', 'boots_teen_pink_24', 'legendary'), item('boots', 'boots_mint_record_18', 'epic'),
  item('ball', 'classicred', 'starter'), item('ball', 'leather', 'epic'), item('tifo', 'hoops', 'common'), item('tifo', 'lions-cup', 'legendary'),
  item('celebration', 'heart', 'common'), item('celebration', 'siu', 'legendary'), item('card_animation', 'nod', 'common'), item('card_animation', 'somersault', 'legendary'),
  item('hair', 'hair_wave'), item('hair', 'hair_ramos'), item('glasses', 'glasses_round'), item('facialHair', 'beard'),
];
const STICKERS: StickerOption[] = [{ id: 'A1', page: 'ESP', finish: 'base' }, { id: 'A2', page: 'TUR', finish: 'base' }, { id: 'A3', page: 'ESP', finish: 'extra' }];
const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const random = rng(7);
const deal = (country: string | null, clubId: string | null, elo: number, n = 400) => Array.from({ length: n }, () => dressBot({ country, clubId, elo }, SHOP, STICKERS, random));
const rarityOf = (id: string) => SHOP.find((i) => i.productId === id)!;

describe('a roster player\'s wardrobe', () => {
  it('tells one story: the shirt is the country\'s or the club\'s, and the frame and stadium go with it', () => {
    const jerseys = new Set(deal('ES', 'real-madrid-cf', 1300).map((w) => w.outfit.jersey));
    expect(jerseys).toContain('jersey_spain');
    expect(jerseys).toContain('jersey_real');
    expect(jerseys).not.toContain('jersey_georgia_retro');
    for (const w of deal('ES', null, 1300)) {
      expect(w.outfit.frame).not.toBe('frame_turkey');
      expect(w.stadium).not.toBe('piraeus');
    }
  });

  it('a country and a club with no shirt in the shop: a neutral one', () => {
    for (const w of deal('CO', 'flamengo', 1300)) if (!/^jersey_(green|blue|yellow|red|violet|pink)$/.test(w.outfit.jersey!)) expect(['jersey_street_football', 'jersey_neon_training']).toContain(w.outfit.jersey);
  });

  it('gets richer with Elo, and the weakest own no showpiece', () => {
    const size = (elo: number) => deal('ES', null, elo).reduce((sum, w) => sum + w.productIds.length, 0);
    expect(size(700)).toBeLessThan(size(950));
    expect(size(950)).toBeLessThan(size(1250));
    for (const w of deal('ES', null, 700)) expect(w.productIds.map(rarityOf).filter((i) => i.slot !== 'jersey' && ['epic', 'legendary'].includes(i.rarity ?? ''))).toEqual([]);
  });

  it('never the Local ground (it looks like having none), and most bots near the start show a real stadium', () => {
    for (const elo of [700, 950, 1100, 1300, 1600]) for (const w of deal('CO', 'flamengo', elo)) expect(w.stadium).not.toBe('local');
    const shown = deal('ES', 'real-madrid-cf', 1100).filter((w) => w.stadium).length / 400;
    expect(shown).toBeGreaterThan(0.6);
  });

  it('everything worn is owned, and only extras are never shown as a sticker', () => {
    for (const w of deal('ES', 'real-madrid-cf', 1600)) {
      const owned = new Set(w.productIds.map((id) => rarityOf(id).item));
      for (const worn of [w.stadium, w.ball, w.tifo, w.celebration, w.cardAnimation, w.outfit.frame, w.outfit.facialHair, w.outfit.glasses]) if (worn) expect(owned).toContain(worn);
      if (w.outfit.boots !== 'boots_black') expect(owned).toContain(w.outfit.boots);
      expect(w.sticker).not.toBe('A3');
    }
  });
});

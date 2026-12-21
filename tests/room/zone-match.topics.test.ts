import { describe, expect, it } from 'vitest';
import { isWorldCupSlug, worldCupTopic } from '../../src/modules/room/games/zone-match/zone-match.topics.js';

describe('the World Cup as one Kick Off category', () => {
  it.each(['world-cup', 'world-cup-france-1998', 'brazil-world-cup', 'argentina-1978', 'wcgroupstage'])('%s is part of it', (slug) => expect(isWorldCupSlug(slug)).toBe(true));
  it.each(['club-world-cup', 'campaign-fifa-club-world-cup', 'argentina', 'uefa-euro', 'worldly-cups'])('%s is not', (slug) => expect(isWorldCupSlug(slug)).toBe(false));

  it('joins them into the World Cup itself; with that one missing, or alone, nothing is joined', () => {
    const cats = [{ id: 'a', slug: 'world-cup' }, { id: 'b', slug: 'italy-world-cup' }, { id: 'c', slug: 'arsenal' }, { id: 'd', slug: null }];
    expect(worldCupTopic(cats)).toEqual({ into: 'a', ids: ['a', 'b'] });
    expect(worldCupTopic(cats.slice(1))).toBeNull();
    expect(worldCupTopic([cats[0], cats[2]])).toBeNull();
  });
});

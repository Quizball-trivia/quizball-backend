import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PositionGroup } from '../../src/modules/auction/auction.types.js';
import { AUCTION2_PACK_MINIMUM, type Auction2Pack, type Auction2PackCardRow } from '../../src/modules/auction/v2/auction2.packs.js';

const repo = vi.hoisted(() => ({
  listRankedPacks: vi.fn(),
  listPackCards: vi.fn(),
  listRankedCategories: vi.fn(async () => []),
  listAudienceMembers: vi.fn(),
  listManagers: vi.fn(),
  getPack: vi.fn(async () => null),
  getCategory: vi.fn(async () => null),
}));
vi.mock('../../src/modules/auction/v2/auction2-content.repo.js', () => ({ auction2ContentRepo: repo }));
vi.mock('../../src/modules/auction/auction-content.service.js', () => ({ displayLeagueName: (name: string) => name }));

import { config } from '../../src/core/config.js';
import { auction2ContentService } from '../../src/modules/auction/v2/auction2-content.service.js';

function pack(slug: string, audience: Partial<Pick<Auction2Pack, 'audienceCountries' | 'audienceLanguages'>> = {}): Auction2Pack {
  return { id: slug, slug, title: { en: slug }, ratingBasis: 'prime', status: 'active', inRankedRotation: true, sortOrder: 0, audienceCountries: [], audienceLanguages: [], ...audience };
}

function fullRows(): Auction2PackCardRow[] {
  const rows: Auction2PackCardRow[] = [];
  for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const satisfies readonly PositionGroup[]) {
    for (let i = 0; i < AUCTION2_PACK_MINIMUM[position]; i++) {
      rows.push({
        footballPlayerId: `${position}-${i}`, name: `Player ${position}-${i}`, imageUrl: `https://img/${position}-${i}.jpg`, nationality: 'Georgia', currentClub: 'Dinamo',
        positionGroup: position, primeRating: 95 - i, todayRating: null, todayCard: true, position: ({ GK: 'GK', DEF: 'CB', MID: 'CM', FWD: 'ST' } as const)[position],
      });
    }
  }
  return rows;
}

const draws = async (members: { country: string | null; language: string | null }[]): Promise<Set<string>> => {
  const seen = new Set<string>();
  for (let step = 0; step < 20; step++) seen.add((await auction2ContentService.pickRankedPool(() => step / 20, new Date('2026-12-12T12:00:00Z'), members)).category.slug);
  return seen;
};

describe('auction 2.0: which pack a table draws', () => {
  beforeEach(() => {
    auction2ContentService.clearCache();
    repo.listPackCards.mockImplementation(async () => fullRows());
  });

  it('a table of Georgians draws the Georgian pack and the packs for everyone', async () => {
    repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('georgians', { audienceCountries: ['GE'], audienceLanguages: ['ka'] }), pack('turks', { audienceCountries: ['TR'], audienceLanguages: ['tr'] })]);
    expect(await draws([{ country: 'GE', language: 'en' }, { country: 'US', language: 'ka' }])).toEqual(new Set(['all-stars', 'georgians']));
  });

  it('puts five different packs on the table for a draft, none it may not play, the one just played last', async () => {
    const at = new Date('2026-12-30T12:00:00Z');
    const slugs = ['all-stars', 'premier-league', 'la-liga', 'serie-a', 'bundesliga', 'ligue-1'];
    repo.listRankedPacks.mockResolvedValue([...slugs.map((slug) => pack(slug)), pack('turks', { audienceCountries: ['TR'], audienceLanguages: ['tr'] })]);
    for (let step = 0; step < 20; step += 1) {
      const five = (await auction2ContentService.pickDraftPacks(5, () => step / 20, at, [{ country: 'GE', language: 'ka' }], ['serie-a']))!.map(({ slug }) => slug);
      expect(new Set(five).size).toBe(5);
      expect(five).not.toContain('turks');
      expect(five).not.toContain('serie-a');
    }
    // Not enough without it: it comes in. Still not enough: no draft.
    expect((await auction2ContentService.pickDraftPacks(6, Math.random, at, [], ['serie-a']))!.map(({ slug }) => slug).at(-1)).toBe('serie-a');
    expect(await auction2ContentService.pickDraftPacks(7, Math.random, at, [], [])).toBeNull();
  });

  it('a friendly table drafts only packs that seat it and that its host may put on it', async () => {
    const at = new Date('2027-01-02T12:00:00Z');
    repo.listRankedPacks.mockResolvedValue(['all-stars', 'premier-league', 'la-liga', 'serie-a', 'bundesliga'].map((slug) => pack(slug)));
    const usable = (slug: string) => slug !== 'la-liga';
    const three = (await auction2ContentService.pickDraftPacks(3, Math.random, at, [], [], { seatCount: 2, usable }))!.map(({ slug }) => slug);
    expect(new Set(three).size).toBe(3);
    expect(three).not.toContain('la-liga');
    expect(await auction2ContentService.pickDraftPacks(5, Math.random, at, [], [], { seatCount: 4, usable })).toBeNull();
    // These packs hold cards for four managers: a table of five has none to settle between.
    expect(await auction2ContentService.pickDraftPacks(5, Math.random, at, [], [], { seatCount: 4 })).toHaveLength(5);
    expect(await auction2ContentService.pickDraftPacks(5, Math.random, at, [], [], { seatCount: 5 })).toBeNull();
  });

  it('says what the draw was made from: only packs this table could have been dealt', async () => {
    repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('premier-league'), pack('la-liga'), pack('georgians', { audienceCountries: ['GE'], audienceLanguages: ['ka'] })]);
    const outsider = await auction2ContentService.pickRankedPool(() => 0, new Date('2026-12-24T12:00:00Z'), [{ country: 'ES', language: 'es' }], ['premier-league']);
    expect(outsider.drawnFrom).toEqual(['all-stars', 'la-liga']);
    expect(outsider.drawnFrom).toContain(outsider.category.slug);
    const georgian = await auction2ContentService.pickRankedPool(() => 0.99, new Date('2026-12-24T12:00:00Z'), [{ country: 'GE', language: 'ka' }]);
    expect(new Set(georgian.drawnFrom)).toEqual(new Set(['all-stars', 'premier-league', 'la-liga', 'georgians']));
    expect(georgian.drawnFrom).toContain(georgian.category.slug);
  });

  it('leaves out the pack a player at the table has just played, while another can be dealt', async () => {
    repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('premier-league'), pack('la-liga')]);
    const drawn = new Set<string>();
    for (let step = 0; step < 20; step++) drawn.add((await auction2ContentService.pickRankedPool(() => step / 20, new Date('2026-12-24T12:00:00Z'), [], ['premier-league'])).category.slug);
    expect(drawn).toEqual(new Set(['all-stars', 'la-liga']));
    // Every pack was somebody's last one: the table is still dealt.
    const only = await auction2ContentService.pickRankedPool(() => 0, new Date('2026-12-24T12:00:00Z'), [], ['all-stars', 'premier-league', 'la-liga']);
    expect(['all-stars', 'premier-league', 'la-liga']).toContain(only.category.slug);
  });

  it('a mixed table, an outsider, and an unknown table draw only the packs for everyone', async () => {
    repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('premier-league'), pack('georgians', { audienceCountries: ['GE'], audienceLanguages: ['ka'] })]);
    expect(await draws([{ country: 'GE', language: 'ka' }, { country: 'ES', language: 'es' }])).toEqual(new Set(['all-stars', 'premier-league']));
    expect(await draws([{ country: 'ES', language: 'es' }])).toEqual(new Set(['all-stars', 'premier-league']));
    expect(await draws([])).toEqual(new Set(['all-stars', 'premier-league']));
  });

  it('when only audience packs are live, a match still gets a pack', async () => {
    repo.listRankedPacks.mockResolvedValue([pack('georgians', { audienceCountries: ['GE'], audienceLanguages: ['ka'] })]);
    expect(await draws([{ country: 'ES', language: 'es' }])).toEqual(new Set(['georgians']));
  });

  it('an audience edited after the pool was cached counts at once', async () => {
    repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('georgians')]);
    expect(await draws([{ country: 'ES', language: 'es' }])).toEqual(new Set(['all-stars', 'georgians']));
    // Same pack, pool still cached, now kept for Georgia.
    repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('georgians', { audienceCountries: ['GE'] })]);
    expect(await draws([{ country: 'ES', language: 'es' }])).toEqual(new Set(['all-stars']));
    expect(await draws([{ country: 'GE', language: 'en' }])).toEqual(new Set(['all-stars', 'georgians']));
  });

  it('paid packs are in the ranked draw: only friendly rooms are gated', async () => {
    const previous = { AUCTION_PACKS_PAID: config.AUCTION_PACKS_PAID, REAL_MONEY_ENABLED: config.REAL_MONEY_ENABLED, AUCTION_FREE_PACKS: config.AUCTION_FREE_PACKS };
    Object.assign(config, { AUCTION_PACKS_PAID: true, REAL_MONEY_ENABLED: true, AUCTION_FREE_PACKS: ['all-stars'] });
    try {
      repo.listRankedPacks.mockResolvedValue([pack('all-stars'), pack('premier-league'), pack('la-liga')]);
      expect(await draws([{ country: 'ES', language: 'es' }])).toEqual(new Set(['all-stars', 'premier-league', 'la-liga']));
    } finally {
      Object.assign(config, previous);
    }
  });

  it('a profile that cannot be read counts as unknown instead of failing the match', async () => {
    repo.listAudienceMembers.mockRejectedValue(new Error('db down'));
    expect(await auction2ContentService.listAudienceMembers(['u1', 'u2'])).toEqual([{ country: null, language: null }, { country: null, language: null }]);
  });
});

describe('auction 2.0: a match puts up the managers of its pack', () => {
  const manager = (id: string) => ({ id, name: id, style: 'tiki_taka' as const });
  const now = new Date('2026-12-13T12:00:00Z');

  beforeEach(() => {
    auction2ContentService.clearCache();
    repo.listManagers.mockReset();
  });

  it('reads each pack\'s own managers, once per pack while the list is fresh', async () => {
    repo.listManagers.mockImplementation(async (packId: string) => (packId === 'georgians' ? [manager('kipiani'), manager('ketsbaia')] : [manager('guardiola')]));
    expect((await auction2ContentService.listManagers('georgians', now)).map((entry) => entry.id)).toEqual(['kipiani', 'ketsbaia']);
    expect((await auction2ContentService.listManagers('la-liga', now)).map((entry) => entry.id)).toEqual(['guardiola']);
    await auction2ContentService.listManagers('georgians', now);
    expect(repo.listManagers.mock.calls.map(([packId]) => packId)).toEqual(['georgians', 'la-liga']);
    // The pool a running match asks for carries the managers of that match's pack, not everyone's.
    expect((await auction2ContentService.getPoolByCategoryId('la-liga', now)).managers?.map((entry) => entry.id)).toEqual(['guardiola']);
  });

  it('a match with no pack has no managers', async () => {
    expect(await auction2ContentService.listManagers(null, now)).toEqual([]);
    expect(repo.listManagers).not.toHaveBeenCalled();
  });

  it('a read that fails serves the last good list, and none when there never was one', async () => {
    repo.listManagers.mockResolvedValueOnce([manager('kipiani')]);
    await auction2ContentService.listManagers('georgians', now);
    repo.listManagers.mockRejectedValue(new Error('db down'));
    const later = new Date(now.getTime() + 60 * 60_000);
    expect((await auction2ContentService.listManagers('georgians', later)).map((entry) => entry.id)).toEqual(['kipiani']);
    expect(await auction2ContentService.listManagers('serie-a', later)).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import type { PositionGroup } from '../../src/modules/auction/auction.types.js';
import {
  AUCTION2_DECK_CARD_SHARE, AUCTION2_DECK_SIZE, AUCTION2_PACK_MINIMUM, audienceCodes, buildMatchDeck, dealKeyOf, isPackForEveryone, isPackOpenTo, buildPackPool, deckBandOf, deckQuota, packCardProblems, isPackPlayable, packRatingOf, primeCardPicker, packShortfall, packTiers, simulatePackDeal, dealOrder,
  type Auction2PackCardRow,
} from '../../src/modules/auction/v2/auction2.packs.js';

function row(id: string, position: PositionGroup | null, prime: number | null, today: number | null = null): Auction2PackCardRow {
  return {
    footballPlayerId: id, name: `Player ${id}`, imageUrl: `https://img/${id}.jpg`, nationality: 'Georgia',
    currentClub: 'Dinamo', positionGroup: position, primeRating: prime, todayRating: today, todayCard: true,
    position: position === null ? null : ({ GK: 'GK', DEF: 'CB', MID: 'CM', FWD: 'ST' } as const)[position],
  };
}

function fullPack(): Auction2PackCardRow[] {
  const rows: Auction2PackCardRow[] = [];
  for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
    for (let i = 0; i < AUCTION2_PACK_MINIMUM[position]; i++) rows.push(row(`${position}-${i}`, position, 97 - i, 80 - i));
  }
  return rows;
}

describe('auction 2.0 packs', () => {
  it('plays a card at the rating the pack asks for', () => {
    const legend = row('legend', 'MID', 97, null);
    const veteran = row('veteran', 'MID', 93, 83);
    expect(packRatingOf(legend, 'prime')).toBe(97);
    expect(packRatingOf(legend, 'today')).toBeNull();
    expect(packRatingOf(veteran, 'prime')).toBe(93);
    expect(packRatingOf(veteran, 'today')).toBe(83);
  });

  it('builds a prime pool with everyone at his peak and no current club', () => {
    const pool = buildPackPool([row('legend', 'MID', 97), row('veteran', 'MID', 93, 83)], 'prime');
    expect(pool.MID!.map((card) => [card.id, card.rating, card.version, card.currentClub])).toEqual([
      ['legend', 97, 'prime', null],
      ['veteran', 93, 'prime', null],
    ]);
  });

  it('leaves retired players out of a today pack and shows the club of those who play', () => {
    const pool = buildPackPool([row('legend', 'MID', 97), row('veteran', 'MID', 93, 83)], 'today');
    expect(pool.MID).toHaveLength(1);
    expect(pool.MID![0]).toMatchObject({ id: 'veteran', rating: 83, version: 'today', currentClub: 'Dinamo' });
  });

  it('plays a mixed pack with retired players at their prime and gives a fading active player two cards', () => {
    const rows = [row('legend', 'MID', 97), row('veteran', 'MID', 93, 83), row('rising', 'MID', 86, 88)];
    const versions = (pool: ReturnType<typeof buildPackPool>) => pool.MID!.map((card) => [card.id, card.rating, card.version]);
    expect(versions(buildPackPool(rows, 'mixed'))).toEqual([['legend', 97, 'prime'], ['veteran', 83, 'today'], ['rising', 88, 'today']]);
    // A match that drew his prime card sees that one; a player with one card is the same in every match.
    expect(versions(buildPackPool(rows, 'mixed', () => true))).toEqual([['legend', 97, 'prime'], ['veteran', 93, 'prime'], ['rising', 88, 'today']]);
    // He no longer plays in this competition: only his prime belongs in the pack.
    expect(versions(buildPackPool([{ ...row('veteran', 'MID', 93, 83), todayCard: false }], 'mixed'))).toEqual([['veteran', 93, 'prime']]);
    const pick = primeCardPicker('match-1');
    expect(pick('veteran')).toBe(primeCardPicker('match-1')('veteran'));
    const share = Array.from({ length: 400 }, (_, index) => primeCardPicker(`match-${index}`)('veteran')).filter(Boolean).length / 400;
    expect(share).toBeGreaterThan(0.4);
    expect(share).toBeLessThan(0.6);
    // Within one match too: players whose ids are nearly the same do not all land on the same card.
    const within = Array.from({ length: 200 }, (_, index) => pick(`player-${index}`)).filter(Boolean).length / 200;
    expect(within).toBeGreaterThan(0.35);
    expect(within).toBeLessThan(0.65);
  });

  it('skips a footballer with no position or no rating, and never lists one twice', () => {
    const pool = buildPackPool([row('a', null, 90), row('b', 'DEF', null), row('c', 'DEF', 88), row('c', 'DEF', 88)], 'prime');
    expect(pool.DEF!.map((card) => card.id)).toEqual(['c']);
    expect(pool.GK).toEqual([]);
  });

  it('knows when a pack is too thin to play', () => {
    const rows = fullPack();
    expect(isPackPlayable(buildPackPool(rows, 'prime'))).toBe(true);
    const thin = buildPackPool(rows.filter((entry) => entry.footballPlayerId !== 'GK-0'), 'prime');
    expect(isPackPlayable(thin)).toBe(false);
    expect(packShortfall(thin)).toEqual({ GK: 1 });
  });

  it('ranks tiers inside the pack, per position, so the weakest famous names are its fillers', () => {
    const pool = buildPackPool(fullPack(), 'prime');
    const tiers = packTiers(pool);
    expect(tiers.size).toBe(Object.values(AUCTION2_PACK_MINIMUM).reduce((sum, n) => sum + n, 0));
    expect(tiers.get('DEF-0')).toBe('elite');
    expect(tiers.get(`DEF-${AUCTION2_PACK_MINIMUM.DEF - 1}`)).toBe('weak');
    const defenders = [...tiers].filter(([id]) => id.startsWith('DEF-')).map(([, tier]) => tier);
    const count = (tier: string) => defenders.filter((entry) => entry === tier).length;
    // 28 defenders at 13 / 27 / 37 / 23 %.
    expect([count('elite'), count('good'), count('normal'), count('weak')]).toEqual([4, 7, 11, 6]);
  });

  it('deals only cards with a picture and an exact position in their own line', () => {
    const ready = row('ready', 'DEF', 90);
    expect(packCardProblems(ready, 'prime')).toEqual([]);
    expect(packCardProblems({ ...ready, imageUrl: null }, 'prime')).toEqual(['no_photo']);
    expect(packCardProblems({ ...ready, position: null }, 'prime')).toEqual(['no_position']);
    // A striker filed among the defenders is a mistake in the pack, not a defender.
    expect(packCardProblems({ ...ready, position: 'ST' }, 'prime')).toEqual(['position_off_line']);
    // A winger is at home in midfield and in attack.
    expect(packCardProblems({ ...row('winger', 'MID', 88), position: 'RW' }, 'prime')).toEqual([]);
    expect(packCardProblems({ ...row('winger', 'FWD', 88), position: 'RW' }, 'prime')).toEqual([]);
    expect(packCardProblems({ ...row('retired', 'MID', 88), imageUrl: null, position: null }, 'today')).toEqual(['no_rating', 'no_photo', 'no_position']);
    expect(packCardProblems({ ...row('lost', null, 88), position: 'CM' }, 'prime')).toEqual(['no_line']);

    const pool = buildPackPool([
      ready, { ...row('faceless', 'DEF', 95), imageUrl: null }, { ...row('placeless', 'DEF', 95), position: null }, { ...row('misfiled', 'DEF', 95), position: 'ST' },
    ], 'prime');
    expect(pool.DEF!.map((card) => card.id)).toEqual(['ready']);
    expect(pool.DEF![0]).toMatchObject({ position: 'CB', imageUrl: 'https://img/ready.jpg' });
  });

  describe('match deck', () => {
    /** A pack with plenty of every band at every position: ratings 70 to 97, five cards at each. */
    const deepPool = () => buildPackPool(
      (['GK', 'DEF', 'MID', 'FWD'] as const).flatMap((position) => (
        Array.from({ length: 140 }, (_, i) => row(`${position}-${i}`, position, 70 + (i % 28)))
      )),
      'prime'
    );
    const bands = (cards: readonly { rating?: number | null }[]) => {
      const count = { superstar: 0, star: 0, good: 0, squad: 0 };
      for (const card of cards) count[deckBandOf(card.rating)]++;
      return count;
    };

    it('splits a deck into bands that add up to its size', () => {
      expect(deckQuota(6)).toEqual({ superstar: 1, star: 1, good: 2, squad: 2 });
      expect(deckQuota(20)).toEqual({ superstar: 2, star: 4, good: 6, squad: 8 });
      expect(deckQuota(24)).toEqual({ superstar: 2, star: 4, good: 8, squad: 10 });
      expect(deckQuota(15)).toEqual({ superstar: 1, star: 3, good: 5, squad: 6 });
      for (let size = 0; size <= 40; size++) {
        expect(Object.values(deckQuota(size)).reduce((sum, n) => sum + n, 0)).toBe(size);
      }
    });

    it('deals every match the same shape, whatever the draw', () => {
      const pool = deepPool();
      for (const matchId of ['match-a', 'match-b', 'match-c']) {
        const deck = buildMatchDeck(pool, matchId);
        for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
          expect(deck[position]).toHaveLength(AUCTION2_DECK_SIZE[position]);
          expect(bands(deck[position]!)).toEqual(deckQuota(AUCTION2_DECK_SIZE[position]));
        }
      }
    });

    it('deals the same deck every time one match asks, and different players to different matches', () => {
      const pool = deepPool();
      const ids = (matchId: string) => buildMatchDeck(pool, matchId).MID!.map((card) => card.id);
      expect(ids('match-a')).toEqual(ids('match-a'));
      // Listing the pack in another order changes nothing.
      const reversed = { ...pool, MID: [...pool.MID!].reverse() };
      expect([...buildMatchDeck(reversed, 'match-a').MID!.map((card) => card.id)].sort()).toEqual([...ids('match-a')].sort());
      expect(ids('match-a')).not.toEqual(ids('match-b'));
      const seen = new Set(Array.from({ length: 40 }, (_, i) => ids(`match-${i}`)).flat());
      expect(seen.size).toBeGreaterThan(100);
    });

    it('keeps the rest of the pack as a reserve: good and squad players first, never a card of the deck', () => {
      const pool = deepPool();
      const deck = buildMatchDeck(pool, 'match-a');
      for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
        const dealt = new Set(deck[position]!.map((card) => card.id));
        const reserve = deck.reserve![position]!;
        expect(reserve.some((card) => dealt.has(card.id))).toBe(false);
        expect(reserve.length + dealt.size).toBe(pool[position]!.length);
        const plain = reserve.map((card) => ['good', 'squad'].includes(deckBandOf(card.rating)));
        // Once a star appears in the reserve, no plain card follows it.
        expect(plain.lastIndexOf(true)).toBeLessThan(plain.includes(false) ? plain.indexOf(false) : plain.length);
        expect(buildMatchDeck(pool, 'match-a').reserve![position]!.map((card) => card.id)).toEqual(reserve.map((card) => card.id));
      }
    });

    it('makes up a band the pack is short of from the band below, never by adding stars', () => {
      // No superstar and three stars among the forwards: one of them is dealt, and the deck plays lower, not higher.
      const rows = [...Array.from({ length: 3 }, (_, i) => row(`star-${i}`, 'FWD', 90)), ...Array.from({ length: 30 }, (_, i) => row(`good-${i}`, 'FWD', 85)), ...Array.from({ length: 30 }, (_, i) => row(`squad-${i}`, 'FWD', 78))];
      const deck = buildMatchDeck(buildPackPool(rows, 'prime'), 'match-a');
      expect(bands(deck.FWD!)).toEqual({ superstar: 0, star: 1, good: 8, squad: 6 });
    });

    it('puts a card up in about a third of the matches of its pack, however few its band holds', () => {
      // One superstar keeper, two superstar defenders: before the share they came up in every match.
      const rows = [
        row('gk-star', 'GK', 95), ...Array.from({ length: 30 }, (_, i) => row(`gk-${i}`, 'GK', 70 + (i % 20))),
        row('def-star-a', 'DEF', 96), row('def-star-b', 'DEF', 94), ...Array.from({ length: 120 }, (_, i) => row(`def-${i}`, 'DEF', 70 + (i % 22))),
      ];
      const pool = buildPackPool(rows, 'prime');
      const matches = 600;
      const seen = new Map<string, number>();
      for (let i = 0; i < matches; i++) {
        const deck = buildMatchDeck(pool, `match-${i}`);
        expect(deck.GK).toHaveLength(AUCTION2_DECK_SIZE.GK);
        expect(deck.DEF).toHaveLength(AUCTION2_DECK_SIZE.DEF);
        for (const card of [...deck.GK!, ...deck.DEF!]) seen.set(card.id, (seen.get(card.id) ?? 0) + 1);
      }
      for (const id of ['gk-star', 'def-star-a', 'def-star-b']) {
        expect(seen.get(id)! / matches).toBeGreaterThan(AUCTION2_DECK_CARD_SHARE - 0.08);
        expect(seen.get(id)! / matches).toBeLessThan(AUCTION2_DECK_CARD_SHARE + 0.08);
      }
      // Nobody in a band deep enough for its share is dealt more often than that either.
      expect(Math.max(...seen.values()) / matches).toBeLessThan(AUCTION2_DECK_CARD_SHARE + 0.08);
    });

    it('deals around the cards a table saw lately, the same way every time, and keeps the shape', () => {
      const pool = deepPool();
      const first = buildMatchDeck(pool, 'match-a');
      const sawLately = new Set((['GK', 'DEF', 'MID', 'FWD'] as const).flatMap((position) => first[position]!.map((card) => dealKeyOf(card.id))));
      const again = buildMatchDeck(pool, 'match-a', undefined, { avoid: sawLately });
      for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
        expect(again[position]!.some((card) => sawLately.has(dealKeyOf(card.id)))).toBe(false);
        expect(bands(again[position]!)).toEqual(deckQuota(AUCTION2_DECK_SIZE[position]));
        expect(buildMatchDeck(pool, 'match-a', undefined, { avoid: sawLately })[position]!.map((card) => card.id)).toEqual(again[position]!.map((card) => card.id));
        const dealt = new Set(again[position]!.map((card) => card.id));
        expect(again.reserve![position]!.length + dealt.size).toBe(pool[position]!.length);
      }
    });

    it('deals a bigger friendly table its share in proportion, so its deck keeps the shape', () => {
      // 15 superstars among 400 defenders: a table of four may be dealt 5 of them, a table of ten 12.5; its quota is 5.
      const rows = Array.from({ length: 400 }, (_, i) => row(`DEF-${i}`, 'DEF', i < 15 ? 95 : i < 60 ? 90 : i < 160 ? 86 : 78));
      const pool = buildPackPool(rows, 'prime');
      for (const matchId of ['match-a', 'match-b', 'match-c']) {
        const deck = buildMatchDeck(pool, matchId, 10);
        expect(deck.DEF).toHaveLength(50);
        expect(bands(deck.DEF!)).toEqual(deckQuota(50));
      }
    });

    it('keeps a match made before the share on the deal it began with', () => {
      const rows = [row('gk-star', 'GK', 95), ...Array.from({ length: 30 }, (_, i) => row(`gk-${i}`, 'GK', 70 + (i % 20)))];
      const pool = buildPackPool(rows, 'prime');
      const sawLately = new Set([dealKeyOf('gk-star')]);
      // Rule 1: the lone superstar is in every deck, and nothing is dealt around.
      for (let i = 0; i < 30; i++) {
        const old = buildMatchDeck(pool, `match-${i}`, undefined, { rule: 1, avoid: sawLately });
        expect(old.GK!.some((card) => card.id === 'gk-star')).toBe(true);
        expect(old.GK!.map((card) => card.id)).toEqual(buildMatchDeck(pool, `match-${i}`, undefined, { rule: 1 }).GK!.map((card) => card.id));
      }
      expect(Array.from({ length: 30 }, (_, i) => buildMatchDeck(pool, `match-${i}`).GK!.some((card) => card.id === 'gk-star')).filter(Boolean).length).toBeLessThan(20);
    });

    it('still deals a full deck when the table has seen the whole pack', () => {
      const pool = buildPackPool(fullPack(), 'prime');
      const everything = new Set(fullPack().map((card) => dealKeyOf(card.footballPlayerId)));
      const plain = buildMatchDeck(pool, 'match-a');
      const around = buildMatchDeck(pool, 'match-a', undefined, { avoid: everything });
      for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
        expect(around[position]!.map((card) => card.id)).toEqual(plain[position]!.map((card) => card.id));
      }
    });

    it('fills the deck from above only when nothing lower is left, and deals a thin position whole', () => {
      const allStars = buildPackPool(Array.from({ length: 30 }, (_, i) => row(`s-${i}`, 'FWD', 95)), 'prime');
      expect(buildMatchDeck(allStars, 'match-a').FWD).toHaveLength(AUCTION2_DECK_SIZE.FWD);
      const thin = buildPackPool([row('a', 'GK', 95), row('b', 'GK', 80)], 'prime');
      const deck = buildMatchDeck(thin, 'match-a');
      expect(deck.GK!.map((card) => card.id).sort()).toEqual(['a', 'b']);
      expect(deck.DEF).toEqual([]);
    });

    it('keeps the managers of the pool', () => {
      const managers = [{ id: 'm', name: 'Manager', style: 'tiki_taka' as const }];
      expect(buildMatchDeck({ ...deepPool(), managers }, 'match-a').managers).toBe(managers);
    });
  });

  describe('a simulated deal', () => {
    const rows = [
      ...fullPack(),
      ...Array.from({ length: 40 }, (_, i) => row(`extra-${i}`, 'MID', 80 + (i % 15), 70 + (i % 15))),
      // Cannot be a card: he must never show up in a deal.
      { ...row('faceless', 'FWD', 99), imageUrl: null },
    ];

    it('holds exactly the deck the match with that id is dealt, card for card', () => {
      for (const basis of ['prime', 'mixed'] as const) {
        const deal = simulatePackDeal(rows, basis, 'match-7');
        const deck = buildMatchDeck(buildPackPool(rows, basis, primeCardPicker('match-7')), 'match-7');
        for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
          const key = (card: { id: string; rating?: number | null; version?: string }) => `${card.id}|${card.rating}|${card.version}`;
          expect(deal[position].map(key).sort()).toEqual((deck[position] ?? []).map(key).sort());
          expect(deal[position]).toHaveLength(Math.min(AUCTION2_DECK_SIZE[position], deck[position]!.length));
        }
        expect(Object.values(deal).flat().some((card) => card.id === 'faceless')).toBe(false);
      }
    });

    it('replays the same deal from the same seed and deals another from a new one', () => {
      const ids = (seed: string) => Object.values(simulatePackDeal(rows, 'mixed', seed)).flat().map((card) => card.id);
      expect(ids('seed-a')).toEqual(ids('seed-a'));
      expect(ids('seed-a')).not.toEqual(ids('seed-b'));
    });

    it('orders cards by the seed alone, however they were listed', () => {
      const cards = Array.from({ length: 12 }, (_, i) => ({ id: `card-${i}` }));
      const order = dealOrder(cards, 'seed').map((card) => card.id);
      expect(dealOrder([...cards].reverse(), 'seed').map((card) => card.id)).toEqual(order);
      expect([...order].sort()).toEqual(cards.map((card) => card.id).sort());
      expect(dealOrder(cards, 'other').map((card) => card.id)).not.toEqual(order);
    });
  });
});

describe('auction 2.0 pack audiences', () => {
  const everyone = { audienceCountries: [], audienceLanguages: [] };
  const georgians = { audienceCountries: ['GE'], audienceLanguages: ['ka'] };
  const fromGeorgia = { country: 'GE', language: 'en' };
  const georgianAbroad = { country: 'DE', language: 'ka' };
  const outsider = { country: 'ES', language: 'es' };

  it('a pack with no audience is for every table, known or not', () => {
    expect(isPackForEveryone(everyone)).toBe(true);
    expect(isPackOpenTo(everyone, [])).toBe(true);
    expect(isPackOpenTo(everyone, [outsider, { country: null, language: null }])).toBe(true);
  });

  it('an audience pack takes a person by country or by language', () => {
    expect(isPackForEveryone(georgians)).toBe(false);
    expect(isPackOpenTo(georgians, [fromGeorgia])).toBe(true);
    expect(isPackOpenTo(georgians, [georgianAbroad])).toBe(true);
    expect(isPackOpenTo(georgians, [fromGeorgia, georgianAbroad])).toBe(true);
    expect(isPackOpenTo(georgians, [{ country: 'ge', language: null }, { country: null, language: 'KA' }])).toBe(true);
  });

  it('a regional language tag counts as its base language', () => {
    expect(isPackOpenTo(georgians, [{ country: 'DE', language: 'ka-GE' }, { country: null, language: 'KA_ge' }])).toBe(true);
    expect(isPackOpenTo({ audienceCountries: ['BR'], audienceLanguages: ['pt'] }, [{ country: 'PT', language: 'pt-BR' }])).toBe(true);
    expect(isPackOpenTo(georgians, [{ country: 'DE', language: 'kab' }])).toBe(false);
  });

  it('one outsider, or one person nothing is known of, keeps an audience pack out', () => {
    expect(isPackOpenTo(georgians, [outsider])).toBe(false);
    expect(isPackOpenTo(georgians, [fromGeorgia, outsider])).toBe(false);
    expect(isPackOpenTo(georgians, [fromGeorgia, { country: null, language: null }])).toBe(false);
    expect(isPackOpenTo(georgians, [])).toBe(false);
  });

  it('a country-only audience ignores language', () => {
    const argentinians = { audienceCountries: ['AR'], audienceLanguages: [] };
    expect(isPackOpenTo(argentinians, [{ country: 'AR', language: 'es' }])).toBe(true);
    expect(isPackOpenTo(argentinians, [{ country: 'ES', language: 'es' }])).toBe(false);
  });

  it('reads code lists from text[] or jsonb, and anything else as no audience', () => {
    expect(audienceCodes(['ge', ' TR ', 'GE', '', 7], 'upper')).toEqual(['GE', 'TR']);
    expect(audienceCodes(['KA', 'tr'], 'lower')).toEqual(['ka', 'tr']);
    expect(audienceCodes(null, 'upper')).toEqual([]);
    expect(audienceCodes(undefined, 'lower')).toEqual([]);
    expect(audienceCodes('GE', 'upper')).toEqual([]);
  });
});

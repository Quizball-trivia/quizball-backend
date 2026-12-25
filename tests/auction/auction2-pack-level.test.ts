import { describe, expect, it } from 'vitest';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import { botEstimatedRating, botView, decideAuction2Bot } from '../../src/modules/auction/v2/auction2.bot.js';
import { applyBid, applyClockExpiry, applyOut, createAuction2Match, openNextLotOrFinish } from '../../src/modules/auction/v2/auction2.engine.js';
import { buildMatchDeck, packLevelOf, ratingInPack } from '../../src/modules/auction/v2/auction2.packs.js';
import type { Auction2CardPool, Auction2LotState, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

const LINES: PositionGroup[] = ['GK', 'DEF', 'MID', 'FWD'];

/** A pack of `count` players a line, their ratings spread evenly from `low` to `high`. */
function pack(low: number, high: number, count = 60): Auction2CardPool {
  const cards = (position: PositionGroup): AuctionFootballer[] => Array.from({ length: count }, (_, index) => ({
    id: `${position}-${index}`, name: `${position} ${index}`, positionGroup: position, trueValue: 0, startingPrice: 0,
    rating: low + (index * 7) % (high - low + 1),
  }));
  return { GK: cards('GK'), DEF: cards('DEF'), MID: cards('MID'), FWD: cards('FWD') };
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function start(matchId: string, pool: Auction2CardPool, seed: number) {
  let now = Date.parse('2026-12-25T10:00:00Z');
  let id = 0;
  const ctx = { now: () => new Date(now += 1_000), random: seeded(seed), createId: (kind: string) => `${kind}-${id++}` };
  const created = createAuction2Match({
    matchId,
    humans: [{ userId: 'human', displayName: 'Human' }],
    bots: [0, 1, 2].map((index) => ({ displayName: `Bot ${seed}-${index}`, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: seed * 10 + index } })),
    context: ctx,
  });
  // Four computer managers: nobody at the table is waiting for a person.
  const seats = created.seats.map((seat, index) => (seat.isBot ? seat : { ...seat, isBot: true, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: seed * 10 + 5 + index } }));
  return { ctx, cards: buildMatchDeck(pool, matchId), state: { ...created, seats } as Auction2MatchState };
}

/** Plays a table to the end of its auction and returns every lot of it. */
function play(matchId: string, pool: Auction2CardPool, seed: number): { lots: Auction2LotState[]; state: Auction2MatchState } {
  const { ctx, cards, state: created } = start(matchId, pool, seed);
  let state = created;
  for (let guard = 0; guard < 20_000 && state.phase !== 'tactics'; guard++) {
    if (state.phase !== 'bidding') { state = openNextLotOrFinish(state, cards, ctx); continue; }
    const moves = state.seats.map((seat) => ({ seat, move: decideAuction2Bot(state, seat.seatId) }))
      .filter((entry) => entry.move.action !== 'wait')
      .sort((a, b) => ('delayMs' in a.move ? a.move.delayMs : 0) - ('delayMs' in b.move ? b.move.delayMs : 0));
    const first = moves[0];
    if (!first) state = applyClockExpiry(state, ctx);
    else if (first.move.action === 'bid') state = applyBid(state, first.seat.seatId, first.move.amount, ctx);
    else state = applyOut(state, first.seat.seatId, ctx);
  }
  return { lots: state.completedLots, state };
}

const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

describe('auction 2.0: a pack is judged by its own players', () => {
  it('reads a pack of full strength as it is, and a weaker one against its own players', () => {
    const strong = buildMatchDeck(pack(82, 97), 'level');
    expect(packLevelOf(strong, 44)).toBeNull();
    const weak = packLevelOf(buildMatchDeck(pack(66, 82), 'level'), 44)!;
    expect(weak.floor).toBeLessThan(76);
    // Its best is a star here, its usual signing worth a slot, and the order between players is never turned round.
    expect(ratingInPack(82, weak)).toBeGreaterThanOrEqual(89);
    expect(ratingInPack(weak.floor + 1, weak)).toBeGreaterThan(81);
    for (let rating = 60; rating < 97; rating++) expect(ratingInPack(rating + 1, weak)).toBeGreaterThan(ratingInPack(rating, weak));
    expect(ratingInPack(81, null)).toBe(81);
    // Ratings that lie close together count for more, but never more than double; a deck too small to tell says nothing.
    expect(packLevelOf(buildMatchDeck(pack(74, 76), 'level'), 44)!.stretch).toBe(2);
    expect(packLevelOf(pack(60, 70, 3), 44)).toBeNull();
  });

  it('writes the level down with the first lot and keeps it, and only for a weaker pack', () => {
    const weak = start('weak-table', pack(66, 82), 1);
    const opened = openNextLotOrFinish(weak.state, weak.cards, weak.ctx);
    expect(opened.packLevel).toEqual(packLevelOf(weak.cards, 44));
    const strong = start('strong-table', pack(82, 97), 1);
    expect(openNextLotOrFinish(strong.state, strong.cards, strong.ctx).packLevel).toBeUndefined();
  });

  it('has bots want an 80 in a weak pack and pay for him, and not in All-Stars', () => {
    const { ctx, cards, state } = start('want-table', pack(66, 82), 3);
    const opened = openNextLotOrFinish(state, cards, ctx);
    const lot = { ...opened.currentLot!, footballer: { ...opened.currentLot!.footballer, rating: 80 } };
    const plain = { ...opened, packLevel: undefined };
    for (const seat of opened.seats) {
      expect(botView(opened, seat, lot).limit).toBeGreaterThan(botView(plain, seat, lot).limit);
      expect(botEstimatedRating(opened.matchId, seat, lot, opened.packLevel)).toBeGreaterThan(botEstimatedRating(opened.matchId, seat, lot));
    }
    expect(average(opened.seats.map((seat) => botView(opened, seat, lot).limit))).toBeGreaterThan(20_000_000);
  });

  it('plays a weak pack in about as many lots as a strong one', () => {
    const lots = (pool: Auction2CardPool, name: string) => average(Array.from({ length: 12 }, (_, n) => play(`${name}-${n}`, pool, n + 1).lots.length));
    const strong = lots(pack(82, 97), 'strong');
    const weak = lots(pack(66, 82), 'weak');
    expect(weak).toBeLessThan(strong + 10);
  });
});

describe('auction 2.0: a star for the last buyer', () => {
  it('happens, but rarely', () => {
    let stars = 0;
    let handed = 0;
    const tables = 80;
    for (let n = 0; n < tables; n++) {
      for (const lot of play(`last-${n}`, pack(82, 97), n + 1).lots) {
        if (lot.resolution !== 'assigned' || !LINES.includes(lot.positionGroup as PositionGroup)) continue;
        handed++;
        if ((lot.footballer.rating ?? 0) >= 89) stars++;
      }
    }
    expect(handed).toBeGreaterThan(tables);
    expect(stars).toBeGreaterThan(0);
    expect(stars / tables).toBeLessThan(0.45);
  });
});

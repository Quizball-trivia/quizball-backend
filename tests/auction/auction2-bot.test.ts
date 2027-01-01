import { describe, expect, it } from 'vitest';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import {
  auctionSkillAtElo, botCharacter, botEstimatedRating, botFavourite, botFormation, botLimit, botOpeningTactic, botTalkTactic, botUnit, botView,
  decideAuction2Bot,
} from '../../src/modules/auction/v2/auction2.bot.js';
import { AUCTION2_BID_STEP, AUCTION2_MIN_PLAYER_COST, AUCTION2_STARTING_BUDGET } from '../../src/modules/auction/v2/auction2.constants.js';
import { applyBid, applyClockExpiry, applyOut, createAuction2Match, openNextLotOrFinish } from '../../src/modules/auction/v2/auction2.engine.js';
import { emptySlotsOf, maxBidFor, minBidFor, reserveFor } from '../../src/modules/auction/v2/auction2.rules.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

const M = 1_000_000;

function onePlayerPool(rating: number, extra: Partial<AuctionFootballer> = {}): Auction2CardPool {
  const card = (position: PositionGroup): AuctionFootballer => ({
    id: `${position}-only`, name: `${position} only`, positionGroup: position, rating, trueValue: 0, startingPrice: 0, ...extra,
  });
  return { GK: [card('GK')], DEF: [card('DEF')], MID: [card('MID')], FWD: [card('FWD')] };
}

/** A table of one human and three bots with the first lot (a goalkeeper of this rating) open. `seed` picks three other bots. */
function openLot(rating: number, matchId = 'bot-match', seed = 0): Auction2MatchState {
  let now = Date.parse('2026-12-06T12:00:00Z');
  let id = 0;
  const context = { now: () => new Date(now), random: () => 0.3, createId: () => `id-${id++}` };
  const created = createAuction2Match({
    matchId,
    humans: [{ userId: 'human', displayName: 'Human' }],
    bots: [0, 1, 2].map((index) => ({ displayName: `Bot ${seed}-${index}`, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: seed * 10 + index } })),
    context,
  });
  now += 5_000;
  return openNextLotOrFinish(created, onePlayerPool(rating), context);
}

const botsOf = (state: Auction2MatchState) => state.seats.filter((seat) => seat.isBot);
/** A bot nobody has met: `seed` is all that tells it from another. */
const stranger = (seed: number): AuctionPlayer => ({ ...openLot(85).seats[1], seatId: `seat-${seed}`, displayName: `Stranger ${seed}`, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: seed } });

describe('auction 2.0 bot bidding', () => {
  it('draws stable, well-spread numbers', () => {
    expect(botUnit('a', 1)).toBe(botUnit('a', 1));
    const draws = Array.from({ length: 2000 }, (_, i) => botUnit('seed', i));
    expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...draws)).toBeLessThan(1);
    const mean = draws.reduce((sum, value) => sum + value, 0) / draws.length;
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
  });

  it('works from an estimate of the rating, close to it and not the same for every bot', () => {
    const state = openLot(84);
    const lot = state.currentLot!;
    const estimates = botsOf(state).map((seat) => botEstimatedRating(state.matchId, seat, lot));
    for (const estimate of estimates) expect(Math.abs(estimate - 84)).toBeLessThanOrEqual(4.2);
    expect(new Set(estimates.map((value) => value.toFixed(3))).size).toBeGreaterThan(1);
  });

  it('pays for a star, less for a good player, and does not want a poor one at all', () => {
    for (let seed = 0; seed < 40; seed++) {
      const star = openLot(94, 'bot-match', seed);
      const good = openLot(86, 'bot-match', seed);
      const poor = openLot(70, 'bot-match', seed);
      for (const [index, seat] of botsOf(star).entries()) {
        const high = botLimit(star, seat, star.currentLot!);
        const middle = botLimit(good, botsOf(good)[index], good.currentLot!);
        expect(high).toBeGreaterThan(middle);
        expect(middle).toBeGreaterThan(AUCTION2_MIN_PLAYER_COST);
        expect(high).toBeLessThanOrEqual(maxBidFor(seat));
        expect(high % AUCTION2_BID_STEP).toBe(0);
        if (botFavourite(seat, poor.currentLot!.footballer.id, 70) === 0) {
          expect(botView(poor, botsOf(poor)[index], poor.currentLot!)).toMatchObject({ wanted: false, limit: 0 });
        }
      }
    }
  });

  it('never puts more than half of the money it started with on one player, whoever he is', () => {
    let dearest = 0;
    for (let seed = 0; seed < 300; seed++) {
      const state = openLot(99, `price-${seed}`, seed);
      for (const seat of botsOf(state)) dearest = Math.max(dearest, botLimit(state, seat, state.currentLot!));
    }
    expect(dearest).toBeLessThanOrEqual(AUCTION2_STARTING_BUDGET / 2);
    // …and a goalkeeper everybody knows is the best in the world is still worth real money to somebody.
    expect(dearest).toBeGreaterThan(60 * M);
  });

  it('gives the same decision for the same state, always a legal bid', () => {
    for (let seed = 0; seed < 30; seed++) {
      const state = openLot(86, 'bot-match', seed);
      for (const seat of botsOf(state)) {
        const first = decideAuction2Bot(state, seat.seatId);
        expect(decideAuction2Bot(state, seat.seatId)).toEqual(first);
        if (first.action !== 'bid') continue;
        expect(first.amount).toBeGreaterThanOrEqual(minBidFor(state.currentLot!));
        expect(first.amount).toBeLessThanOrEqual(maxBidFor(seat));
        expect(first.amount % AUCTION2_BID_STEP).toBe(0);
        expect(() => applyBid(state, seat.seatId, first.amount)).not.toThrow();
      }
    }
  });

  it('never bids for a human seat, as the leader, or past its limit', () => {
    const state = openLot(86);
    expect(decideAuction2Bot(state, 'seat-human-1')).toEqual({ action: 'wait' });

    const bot = state.seats.find((seat) => seat.isBot)!;
    const leading = applyBid(state, bot.seatId, 5_000_000);
    expect(decideAuction2Bot(leading, bot.seatId)).toEqual({ action: 'wait' });

    // The human bids more than any bot values the player at: every bot drops out or puts the paddle down,
    // and the lot is his, at once or when the clock runs out.
    const limit = Math.max(...botsOf(state).map((seat) => botLimit(state, seat, state.currentLot!)));
    let priced = applyBid(state, 'seat-human-1', limit);
    expect(priced.phase).toBe('bidding');
    for (const seat of botsOf(priced)) {
      const decision = decideAuction2Bot(priced, seat.seatId);
      expect(decision.action).not.toBe('bid');
      if (decision.action === 'out') priced = applyOut(priced, seat.seatId);
    }
    if (priced.phase === 'bidding') priced = applyClockExpiry(priced);
    expect(priced.phase).toBe('lot_result');
    expect(priced.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: 'seat-human-1', winningBid: limit });
  });

  it('passes on a player it does not want, unless it cannot afford to pass', () => {
    const actions = new Set<string>();
    for (let seed = 0; seed < 40; seed++) {
      const state = openLot(68, 'bot-match', seed);
      for (const seat of botsOf(state)) {
        if (botFavourite(seat, state.currentLot!.footballer.id, 68) > 0) continue;
        const decision = decideAuction2Bot(state, seat.seatId);
        expect(decision.action).not.toBe('bid');
        actions.add(decision.action);
      }
    }
    // Most say "I'm out"; a few just let the clock run.
    expect(actions.has('out')).toBe(true);

    // With nothing above the reserve a pass cannot be paid for: the player would be handed to the bot anyway.
    const state = openLot(68);
    const broke = { ...state, seats: state.seats.map((seat) => (seat.isBot ? { ...seat, budget: reserveFor(emptySlotsOf(seat)) } : seat)) };
    for (const seat of botsOf(broke)) expect(decideAuction2Bot(broke, seat.seatId)).toEqual({ action: 'wait' });
  });

  it('bids less for the same player once it has spent big, and takes players it would have passed on', () => {
    const modest: boolean[] = [];
    for (let seed = 0; seed < 20; seed++) {
      const rich = openLot(88, 'bot-match', seed);
      const poor = { ...rich, seats: rich.seats.map((seat) => ({ ...seat, budget: 70 * M })) };
      for (const [index, seat] of botsOf(rich).entries()) {
        expect(botLimit(poor, botsOf(poor)[index], poor.currentLot!)).toBeLessThan(botLimit(rich, seat, rich.currentLot!));
      }
      // A modest player: not worth a slot to a manager with a full wallet, good enough for one who has spent it.
      const modestRich = openLot(79, 'bot-match', seed);
      const modestPoor = { ...modestRich, seats: modestRich.seats.map((seat) => ({ ...seat, budget: 45 * M })) };
      for (const seat of botsOf(modestPoor)) modest.push(botView(modestPoor, seat, modestPoor.currentLot!).wanted);
    }
    // (Nearly all: now and then one thinks he is worse than he is.)
    expect(modest.filter(Boolean).length / modest.length).toBeGreaterThan(0.9);
  });

  it('ends a fight between bots without bidding all night', () => {
    const longest = Math.max(...Array.from({ length: 40 }, (_, seed) => {
      let state = openLot(88, 'bot-match', seed);
      let bids = 0;
      while (state.phase === 'bidding' && bids < 80) {
        const next = state.seats
          .map((seat) => ({ seat, decision: decideAuction2Bot(state, seat.seatId) }))
          .filter((entry) => entry.decision.action === 'bid')
          .sort((a, b) => (a.decision as { delayMs: number }).delayMs - (b.decision as { delayMs: number }).delayMs)[0];
        if (!next) break;
        state = applyBid(state, next.seat.seatId, (next.decision as { amount: number }).amount);
        bids++;
      }
      return bids;
    }));
    expect(longest).toBeGreaterThan(0);
    expect(longest).toBeLessThanOrEqual(30);
  });
});

describe('auction 2.0 bot characters', () => {
  const strangers = Array.from({ length: 400 }, (_, seed) => stranger(seed));

  it('gives a bot the same character every time, and different bots different ones', () => {
    expect(botCharacter(stranger(7))).toEqual(botCharacter(stranger(7)));
    const characters = strangers.map(botCharacter);
    expect(new Set(characters.map((character) => character.taste))).toEqual(new Set(['stars', 'balanced', 'bargains']));
    expect(new Set(characters.map((character) => character.lean))).toEqual(new Set(['attack', 'even', 'defence']));
    expect(new Set(characters.map((character) => character.hand))).toEqual(new Set(['nibbler', 'stepper', 'jumper', 'sniper']));
    expect(new Set(characters.map((character) => `${character.taste}/${character.lean}/${character.hand}`)).size).toBeGreaterThan(25);
  });

  it('has favourite players: a few, more often the biggest names, and it pays over the odds for them', () => {
    const fansOf = (rating: number) => strangers.filter((seat) => botFavourite(seat, 'the-player', rating) > 0).length / strangers.length;
    expect(fansOf(96)).toBeGreaterThan(0.08);
    expect(fansOf(96)).toBeLessThan(0.22);
    expect(fansOf(80)).toBeLessThan(0.08);
    for (const seat of strangers) expect(botFavourite(seat, 'the-player', 96)).toBeLessThanOrEqual(0.45);

    // The same manager, the same star: more when he is the favourite.
    const state = openLot(95);
    const seat = botsOf(state)[0];
    const lot = state.currentLot!;
    const ids = Array.from({ length: 400 }, (_, index) => `star-${index}`);
    const loved = ids.find((id) => botFavourite(seat, id, 95) > 0)!;
    const liked = ids.filter((id) => botFavourite(seat, id, 95) === 0).slice(0, 30);
    const limitFor = (id: string) => botLimit(state, seat, { ...lot, footballer: { ...lot.footballer, id } });
    const usual = Math.max(...liked.map(limitFor));
    expect(botView(state, seat, { ...lot, footballer: { ...lot.footballer, id: loved } }).fan).toBe(true);
    expect(limitFor(loved)).toBeGreaterThan(usual);
  });

  it('pays less for a player who has no slot of his own in its squad', () => {
    let now = Date.parse('2026-12-06T12:00:00Z');
    let id = 0;
    const context = { now: () => new Date(now), random: () => 0.3, createId: () => `id-${id++}` };
    const created = createAuction2Match({
      matchId: 'fit-match',
      humans: [{ userId: 'human', displayName: 'Human' }],
      bots: [0, 1, 2].map((index) => ({ displayName: `Bot ${index}`, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: index } })),
      context,
    });
    now += 5_000;
    const centreBack = (name: string): AuctionFootballer => ({ id: name, name, positionGroup: 'DEF', position: 'CB', rating: 86, trueValue: 0, startingPrice: 0 });
    // Every manager has his keeper; the bots already have both centre-backs of a back four (or all but one of a back three).
    const seated = {
      ...created,
      seats: created.seats.map((seat) => {
        const pairs = seat.isBot ? seat.team.formation.required.DEF - 2 : 0;
        return { ...seat, team: { ...seat.team, slots: { ...seat.team.slots, GK: [{ ...centreBack('keeper'), positionGroup: 'GK' as const, position: 'GK' }], DEF: [centreBack('cb-1'), centreBack('cb-2')].slice(0, Math.max(pairs, 0) || 2) } } };
      }),
    };
    const anotherCentreBack = openNextLotOrFinish(seated, onePlayerPool(90, { position: 'CB' }), context);
    const fullBack = openNextLotOrFinish(seated, onePlayerPool(90, { position: 'LB' }), context);
    expect(anotherCentreBack.currentLot?.positionGroup).toBe('DEF');
    let compared = 0;
    for (const [index, seat] of botsOf(anotherCentreBack).entries()) {
      // A back three is all centre-backs: nothing to compare there.
      if (seat.team.formation.name === '3-5-2') continue;
      const third = botView(anotherCentreBack, seat, anotherCentreBack.currentLot!);
      const left = botView(fullBack, botsOf(fullBack)[index], fullBack.currentLot!);
      expect(third.fits).toBe(false);
      expect(left.fits).toBe(true);
      if (third.fan || left.fan) continue;
      expect(third.limit).toBeLessThan(left.limit);
      compared++;
    }
    expect(compared).toBeGreaterThan(0);
  });

  it('chooses a shape and a tactic that suit it, not the same ones every time', () => {
    const shapes = strangers.map((seat) => botFormation('shape-match', seat).name);
    expect(new Set(shapes)).toEqual(new Set(['4-3-3', '4-4-2', '3-5-2']));

    const withManager = strangers.map((seat) => botOpeningTactic('tactic-match', { ...seat, manager: { id: 'm', name: 'Manager', style: 'tiki_taka' } }));
    const share = withManager.filter((tactic) => tactic === 'manager').length / withManager.length;
    // (Half the time: the rest play one of the three that beat each other, so matches have a tactical edge.)
    expect(share).toBeGreaterThan(0.4);
    expect(share).toBeLessThan(0.6);

    // Without a manager the squad decides: forwards far better than the defence go forward, and the other way round.
    const player = (line: PositionGroup, rating: number, index: number): AuctionFootballer => ({ id: `${line}-${index}`, name: `${line} ${index}`, positionGroup: line, rating, trueValue: 0, startingPrice: 0 });
    const squad = (seat: AuctionPlayer, back: number, front: number): AuctionPlayer => ({
      ...seat,
      team: { ...seat.team, slots: { GK: [player('GK', back, 0)], DEF: [0, 1, 2, 3].map((index) => player('DEF', back, index)), MID: [0, 1, 2].map((index) => player('MID', 85, index)), FWD: [0, 1, 2].map((index) => player('FWD', front, index)) } },
    });
    const count = (tactics: string[], tactic: string) => tactics.filter((entry) => entry === tactic).length;
    const attacking = strangers.map((seat) => botOpeningTactic('tactic-match', squad(seat, 80, 94)));
    const defensive = strangers.map((seat) => botOpeningTactic('tactic-match', squad(seat, 94, 80)));
    expect(count(attacking, 'aggressive')).toBeGreaterThan(count(attacking, 'counter') * 2);
    expect(count(defensive, 'counter')).toBeGreaterThan(count(defensive, 'aggressive') * 2);
    expect(new Set(attacking).size).toBe(3);
  });

  it('answers the tactic its next opponent played, mostly after a defeat, and keeps its manager\'s style when it wins', () => {
    const opponent: AuctionPlayer = { ...stranger(999), tactic: 'balanced' };
    const beaten = strangers.map((seat) => botTalkTactic('talk-seed', { ...seat, tactic: 'counter' }, true, opponent));
    const winners = strangers.map((seat) => botTalkTactic('talk-seed', { ...seat, tactic: 'counter' }, false, opponent));
    const answered = (tactics: string[]) => tactics.filter((tactic) => tactic === 'aggressive').length / tactics.length;
    expect(answered(beaten)).toBeGreaterThan(0.5);
    expect(answered(winners)).toBeLessThan(answered(beaten));
    expect(winners.filter((tactic) => tactic === 'counter').length).toBeGreaterThan(strangers.length / 2);

    const managed = { manager: { id: 'm', name: 'Manager', style: 'tiki_taka' }, tactic: 'manager' as const };
    for (const seat of strangers) expect(botTalkTactic('talk-seed', { ...seat, ...managed }, false, opponent)).toBe('manager');
    const shaken = strangers.map((seat) => botTalkTactic('talk-seed', { ...seat, ...managed }, true, opponent));
    expect(shaken.filter((tactic) => tactic === 'manager').length).toBeGreaterThan(strangers.length * 0.6);
    expect(shaken).toContain('aggressive');
  });

  it('a stronger bot knows the players better', () => {
    const at = (skill: number, rating: number) => {
      const state = openLot(rating, `skill-${rating}`);
      const seat = { ...state.seats.find((entry) => entry.isBot)!, botProfile: { baseSkill: skill, consistency: 0.5, personalitySeed: 1 } };
      return { error: Math.abs(botEstimatedRating(state.matchId, seat, state.currentLot!) - rating) };
    };
    expect(at(0.95, 84).error).toBeLessThan(at(0.5, 84).error);
    expect(at(0.5, 84).error).toBeLessThan(at(0.1, 84).error);
  });

  it('turns an Elo into bidding skill, rising all the way and level past the ends', () => {
    expect(auctionSkillAtElo(1000)).toBe(0.5);
    expect(auctionSkillAtElo(100)).toBe(auctionSkillAtElo(500));
    expect(auctionSkillAtElo(2400)).toBe(auctionSkillAtElo(1900));
    const skills = Array.from({ length: 15 }, (_, i) => auctionSkillAtElo(500 + i * 100));
    expect(skills).toEqual([...skills].sort((a, b) => a - b));
    expect(new Set(skills).size).toBe(15);
  });
});

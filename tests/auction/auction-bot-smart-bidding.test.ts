/**
 * Profile-parameterized bidding in decideAuctionBotAction.
 *
 * The function is a PURE FUNCTION OF STATE: the value estimate, the margin
 * drawn within the willingness band, jump impulses, and chemistry recognition
 * are all hash-derived from seat + round (+ standing price) identity — no RNG
 * parameter exists. So:
 *   - same persisted state ⇒ byte-identical decisions on every replica/retry
 *   - a seat with NO profile uses the ephemeral band, anchored (like every
 *     seat) to its PERCEIVED value of the card, never the hidden trueValue
 *   - higher base_skill ⇒ a tighter willingness band AND a smaller
 *     perception error
 * Behavioural variety comes from rounds and seats differing, not from
 * per-call randomness.
 */
import { describe, expect, it } from 'vitest';
import '../setup.js';

import { createEmptyTeam } from '../../src/modules/auction/auction-rules.js';
import { MIN_BID_INCREMENT } from '../../src/modules/auction/auction.constants.js';
import { decideAuctionBotAction } from '../../src/realtime/services/auction-bot.service.js';
import {
  AUCTION_BOT_ESTIMATE_ERROR_MAX,
  AUCTION_BOT_ESTIMATE_ERROR_SKILL_CUT,
  EPHEMERAL_AUCTION_BOT_ESTIMATE_ERROR,
  decideAuctionBotSoloPick,
  perceivedCardValue,
  recognizesChemistryLink,
  type AuctionBotProfile,
} from '../../src/realtime/services/auction-bot-profile.js';
import type { AuctionMatchState } from '../../src/modules/auction/auction-match-state.js';

const TRUE_VALUE = 100_000_000;

function buildState(options: {
  botProfile?: AuctionBotProfile | null;
  highestBid?: number | null;
  highestBidderSeatId?: string | null;
  roundId?: string;
}): AuctionMatchState {
  const formation = '2-2-2';
  return {
    matchId: 'm1',
    version: 1,
    locale: 'en',
    origin: 'queue',
    phase: 'bidding',
    formation,
    seats: [
      {
        seatId: 'seat-human',
        userId: 'human-1',
        displayName: 'Human',
        isBot: false,
        budget: 500_000_000,
        team: createEmptyTeam(formation),
        isEliminated: false,
      },
      {
        seatId: 'seat-bot',
        userId: 'bot-1',
        displayName: 'Bot',
        isBot: true,
        botProfile: options.botProfile ?? null,
        budget: 500_000_000,
        team: createEmptyTeam(formation),
        isEliminated: false,
      },
    ],
    currentRound: {
      roundId: options.roundId ?? 'r1',
      positionGroup: 'FWD',
      footballer: { id: 'f1', name: 'Striker', positionGroup: 'FWD', trueValue: TRUE_VALUE, startingPrice: 10_000_000, clues: [] },
      startingPrice: 10_000_000,
      highestBid: options.highestBid ?? null,
      highestBidderSeatId: options.highestBidderSeatId ?? null,
      currentTurnSeatId: 'seat-bot',
      turnOrder: ['seat-human', 'seat-bot'],
      foldedSeatIds: [],
      bids: [],
      turnEndsAt: new Date(Date.now() + 15_000).toISOString(),
      clueRevealIndex: 3,
      revealed: false,
      updatedAt: new Date().toISOString(),
    },
    completedRounds: [],
    soloPick: null,
    usedClueCardIds: [],
    rankings: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as AuctionMatchState;
}

// Skills stay inside the ranges production can actually produce: roster bots
// are constrained to 0.05–0.90, fabricated ephemeral profiles to 0.15–0.90.
const SKILLED: AuctionBotProfile = { baseSkill: 0.9, consistency: 0.8, personalitySeed: 11 };
const UNSKILLED: AuctionBotProfile = { baseSkill: 0.05, consistency: 0.2, personalitySeed: 11 };

const ROUND_IDS = (count: number) => Array.from({ length: count }, (_, i) => `round-${i}`);

/** The fixture bot's belief about the fixture card, matching the service's estimateKey. */
function fixturePerceivedValue(profile: AuctionBotProfile | null, roundId = 'r1'): number {
  return perceivedCardValue({
    trueValue: TRUE_VALUE,
    profile,
    seatId: 'seat-bot',
    estimateKey: `m1:${roundId}:f1`,
  });
}

describe('determinism', () => {
  it('same persisted state ⇒ byte-identical decisions (replica/retry safe)', () => {
    const state = buildState({ botProfile: SKILLED });
    const a = decideAuctionBotAction(state, 'seat-bot');
    const b = decideAuctionBotAction(state, 'seat-bot');
    expect(a).toEqual(b);
  });
});

describe('perceived value (bots must not peek at trueValue)', () => {
  it('honours the exact skill-scaled error formula and actually uses the band', () => {
    const manyRounds = ROUND_IDS(300);
    const errorBound = (profile: AuctionBotProfile | null) => profile
      ? AUCTION_BOT_ESTIMATE_ERROR_MAX - AUCTION_BOT_ESTIMATE_ERROR_SKILL_CUT * profile.baseSkill
      : EPHEMERAL_AUCTION_BOT_ESTIMATE_ERROR;
    for (const profile of [SKILLED, UNSKILLED, null]) {
      const bound = errorBound(profile);
      const signedErrors = manyRounds.map((r) => fixturePerceivedValue(profile, r) / TRUE_VALUE - 1);
      for (const error of signedErrors) expect(Math.abs(error)).toBeLessThanOrEqual(bound + 1e-6);
      // BOTH tails must be exercised, not just never exceeded — a constant
      // multiplier of 1.0 (or a one-sided estimator) would silently reinstate
      // a form of the trueValue oracle.
      expect(Math.max(...signedErrors)).toBeGreaterThan(bound * 0.9);
      expect(Math.min(...signedErrors)).toBeLessThan(-bound * 0.9);
    }
  });
});

describe('chemistry-aware valuation (350M profit economy)', () => {
  const CHEM_PROFILE: AuctionBotProfile = { baseSkill: 0.9, consistency: 0.9, personalitySeed: 21 };

  function stateWithSquadmate(cardClub: string | null, roundId: string): AuctionMatchState {
    // Raising over the standing bid must cost exactly 95% of what THIS bot
    // believes the card is worth (the pre-perception fixture pinned 85M
    // standing + 10M raise against a 100M value; anchoring to the perceived
    // value keeps that geometry: above the sharp bot's raw band top ~0.91,
    // inside its chem-boosted top ~1.08).
    const standingBid = Math.floor(fixturePerceivedValue(CHEM_PROFILE, roundId) * 0.95) - MIN_BID_INCREMENT;
    const state = buildState({
      botProfile: CHEM_PROFILE,
      highestBid: standingBid,
      highestBidderSeatId: 'seat-human',
      roundId,
    });
    const bot = state.seats.find((seat) => seat.seatId === 'seat-bot')!;
    // The bot already owns a Real Madrid defender; the lot either links to it
    // (same club → +chemistry for both) or does not.
    bot.team.slots.DEF.push({
      id: 'owned-def', name: 'Owned Defender', positionGroup: 'DEF',
      trueValue: 40_000_000, startingPrice: 10_000_000, clues: [],
      currentClub: 'Real Madrid', nationality: 'Spain',
    });
    state.currentRound!.footballer.currentClub = cardClub;
    return state;
  }

  it('chemistry can flip a fold into a raise, and never the reverse', () => {
    // Raising costs 95% of the bot's perceived value, above its whole margin
    // band on the raw card (tops out ~91%) — the UNLINKED card is always a
    // fold. A same-club link (+2 squad chemistry ≈ +18% effective value at
    // high chemWeight) lifts the band top past ~108%, so rounds where the
    // link is RECOGNIZED and the margin draw sits high enough flip to a
    // raise. Chemistry may only ever raise willingness, never lower it.
    let flippedToBid = 0;
    for (const roundId of Array.from({ length: 150 }, (_, i) => `chem-round-${i}`)) {
      const unlinked = decideAuctionBotAction(stateWithSquadmate('Chelsea', roundId), 'seat-bot');
      const linked = decideAuctionBotAction(stateWithSquadmate('Real Madrid', roundId), 'seat-bot');
      expect(unlinked.kind).toBe('fold');
      if (linked.kind === 'bid') flippedToBid += 1;
    }
    expect(flippedToBid).toBeGreaterThan(15);
  });

  it('an UNRECOGNIZED link prices exactly like no link at all', () => {
    // The card's club is concealed until reveal, so on rounds where the
    // recognition draw misses, a linked card must be indistinguishable from
    // an unlinked one — if the service quietly went back to always pricing
    // chemistry, this fails.
    const blindRounds = Array.from({ length: 200 }, (_, i) => `chem-blind-${i}`)
      .filter((r) => !recognizesChemistryLink({ profile: CHEM_PROFILE, seatId: 'seat-bot', estimateKey: `m1:${r}:f1` }))
      .slice(0, 40);
    expect(blindRounds.length).toBeGreaterThan(10);
    for (const roundId of blindRounds) {
      const linked = decideAuctionBotAction(stateWithSquadmate('Real Madrid', roundId), 'seat-bot');
      const unlinked = decideAuctionBotAction(stateWithSquadmate('Chelsea', roundId), 'seat-bot');
      expect(linked).toEqual(unlinked);
    }
  });
});

describe('bot solo picks (profit comparison, no peeking)', () => {
  const PROFILE: AuctionBotProfile = { baseSkill: 0.9, consistency: 0.9, personalitySeed: 31 };

  function soloState(optionA: { value: number; price: number }, optionB: { price: number }): AuctionMatchState {
    const state = buildState({ botProfile: PROFILE });
    state.phase = 'solo_pick' as AuctionMatchState['phase'];
    state.currentRound = null;
    state.soloPick = {
      playerSeatId: 'seat-bot',
      positionGroup: 'FWD',
      optionA: {
        type: 'revealed',
        footballer: { id: 'a', name: 'Known', positionGroup: 'FWD', trueValue: optionA.value, startingPrice: optionA.price, clues: [] },
      },
      optionB: {
        type: 'mystery',
        footballer: { id: 'b', name: 'Mystery', positionGroup: 'FWD', trueValue: 999_000_000, startingPrice: optionB.price, clues: [] },
      },
      selectedOption: null,
      startedAt: new Date().toISOString(),
    } as AuctionMatchState['soloPick'];
    return state;
  }

  it('takes the revealed bargain over an expensive mystery, deterministically', () => {
    // Known: 80M for 10M (=70M profit). Mystery: ~35M expected for 50M (=-15M).
    // The 85M gap dwarfs personality wobble → A. No RNG parameter exists any
    // more: the same persisted pick must yield the same verdict on every
    // replica (the wobble is hash-derived from the pick itself).
    const state = soloState({ value: 80_000_000, price: 10_000_000 }, { price: 50_000_000 });
    expect(decideAuctionBotSoloPick(state, 'seat-bot')).toBe('A');
    expect(decideAuctionBotSoloPick(state, 'seat-bot')).toBe(decideAuctionBotSoloPick(state, 'seat-bot'));
  });

  it('mystery judgement ignores the concealed card entirely (no peeking)', () => {
    // Two mysteries identical to a HUMAN (same price) but with wildly
    // different hidden values/links must produce the same choice.
    const modest = soloState({ value: 80_000_000, price: 10_000_000 }, { price: 50_000_000 });
    const jackpot = soloState({ value: 80_000_000, price: 10_000_000 }, { price: 50_000_000 });
    jackpot.soloPick!.optionB.footballer.trueValue = 500_000_000;
    jackpot.soloPick!.optionB.footballer.currentClub = 'Real Madrid';
    jackpot.soloPick!.optionB.footballer.nationality = 'Spain';
    expect(decideAuctionBotSoloPick(jackpot, 'seat-bot')).toBe(decideAuctionBotSoloPick(modest, 'seat-bot'));
  });

  it('uses the CAPPED charge for a budget-constrained bot, not the sticker price', () => {
    // Sticker 120M known bargain vs cheap mystery — but the bot only has 30M
    // left, so selection would charge it far less than sticker. It must still
    // see option A as a bargain (120M value for a <=30M real charge).
    const state = soloState({ value: 120_000_000, price: 120_000_000 }, { price: 10_000_000 });
    const bot = state.seats.find((seat) => seat.seatId === 'seat-bot')!;
    bot.budget = 30_000_000;
    expect(decideAuctionBotSoloPick(state, 'seat-bot')).toBe('A');
  });
});

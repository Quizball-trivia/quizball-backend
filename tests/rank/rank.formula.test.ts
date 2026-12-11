import { describe, expect, it } from 'vitest';
import { expectedScore, PLACEMENT_GAMES, REPEAT_FACTOR, rpFromMmr, START_MMR, stepRating, tierBands, tierOf, TIER_NAMES, type RatedResult, type RatingState } from '../../src/modules/rank/rank.formula.js';

const placed = (mmr: number, rp = rpFromMmr(mmr)): RatingState => ({ mmr, rp, placementPlayed: PLACEMENT_GAMES });

describe('rank formula v1', () => {
  it('equal players: a win and a loss cancel out, a draw is a small plus', () => {
    expect(stepRating(placed(1000), 1000, 'win').deltaRp).toBe(20);
    expect(stepRating(placed(1000), 1000, 'loss').deltaRp).toBe(-20);
    expect(stepRating(placed(1000), 1000, 'draw').deltaRp).toBe(2);
  });

  it('unequal players: beating a stronger one pays more, losing to a weaker one costs more', () => {
    const weak = placed(1000);
    const strong = placed(1200);
    expect(stepRating(weak, 1200, 'win').deltaRp).toBeGreaterThan(stepRating(strong, 1000, 'win').deltaRp);
    expect(stepRating(strong, 1000, 'loss').deltaRp).toBeLessThan(stepRating(weak, 1200, 'loss').deltaRp);
    // A draw is never a loss for either on its own.
    expect(stepRating(weak, 1200, 'draw').deltaRp).toBeGreaterThan(0);
    expect(stepRating(strong, 1000, 'draw').deltaRp).toBeGreaterThan(0);
  });

  it('a win always gains and a loss always costs, whatever the pull', () => {
    expect(stepRating(placed(1000, 2000), 600, 'win').deltaRp).toBeGreaterThanOrEqual(1);
    expect(stepRating(placed(1400, 0), 1800, 'loss').deltaRp).toBe(0); // the floor: RP never goes below zero
    expect(stepRating(placed(1400, 100), 1800, 'loss').deltaRp).toBeLessThanOrEqual(-1);
  });

  it('placement: three games at K 32, RP is what the MMR is worth and the count stops at three', () => {
    let state: RatingState = { mmr: START_MMR, rp: 0, placementPlayed: 0 };
    for (let game = 1; game <= PLACEMENT_GAMES; game += 1) {
      const step = stepRating(state, START_MMR, 'win');
      expect(step.placementGameNo).toBe(game);
      expect(step.rp).toBe(rpFromMmr(step.mmr));
      state = { mmr: step.mmr, rp: step.rp, placementPlayed: step.placementPlayed };
    }
    expect(state.mmr).toBeGreaterThan(START_MMR + 40);
    const next = stepRating(state, START_MMR, 'win');
    expect(next.placementGameNo).toBeNull();
    expect(next.placementPlayed).toBe(PLACEMENT_GAMES);
  });

  it('the same pair again and again is worth half: MMR and RP alike, placed or in placement', () => {
    expect(stepRating(placed(1000), 1000, 'win', REPEAT_FACTOR).deltaRp).toBe(10);
    expect(stepRating(placed(1000), 1000, 'loss', REPEAT_FACTOR).deltaRp).toBe(-10);
    const fresh: RatingState = { mmr: START_MMR, rp: 0, placementPlayed: 0 };
    const full = stepRating(fresh, START_MMR, 'win');
    const half = stepRating(fresh, START_MMR, 'win', REPEAT_FACTOR);
    expect(half.mmr - START_MMR).toBeCloseTo((full.mmr - START_MMR) / 2, 6);
    // The hidden MMR of a placed player is damped too: a pair feeding each other results moves nothing in full.
    expect(stepRating(placed(1000), 1000, 'win', REPEAT_FACTOR).mmr - 1000).toBeCloseTo((stepRating(placed(1000), 1000, 'win').mmr - 1000) / 2, 6);
    expect(stepRating(placed(1000), 1000, 'loss', REPEAT_FACTOR).mmr - 1000).toBeCloseTo((stepRating(placed(1000), 1000, 'loss').mmr - 1000) / 2, 6);
  });

  it('long run at 50 % against equals stays flat (no climbing by volume)', () => {
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    let state = placed(1000);
    for (let i = 0; i < 2_000; i += 1) {
      const result: RatedResult = rand() < 0.5 ? 'win' : 'loss';
      // A field of equals at 1000: winning half of those never adds up to a climb.
      const step = stepRating(state, 1000, result);
      state = { mmr: step.mmr, rp: step.rp, placementPlayed: step.placementPlayed };
    }
    expect(Math.abs(state.rp - rpFromMmr(1000))).toBeLessThan(200);
    expect(Math.abs(state.rp - rpFromMmr(state.mmr))).toBeLessThan(100);
  });

  it('two equal players drawing forever settle near their MMR, they do not climb', () => {
    let a = placed(1000);
    for (let i = 0; i < 1_000; i += 1) {
      const step = stepRating(a, 1000, 'draw');
      a = { mmr: step.mmr, rp: step.rp, placementPlayed: step.placementPlayed };
    }
    expect(a.rp - rpFromMmr(1000)).toBeLessThanOrEqual(60);
  });

  it('bot-only play: beating an equally rated bot half the time does not climb; beating it always does, with shrinking gains', () => {
    let state = placed(1000);
    const gains: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const step = stepRating(state, 1000, 'win');
      gains.push(step.deltaRp);
      state = { mmr: step.mmr, rp: step.rp, placementPlayed: step.placementPlayed };
    }
    expect(gains[39]).toBeLessThan(gains[0]);
    expect(gains[39]).toBeGreaterThanOrEqual(1);
  });

  it('expected score is symmetric and the tiers cover every RP', () => {
    expect(expectedScore(1000, 1200) + expectedScore(1200, 1000)).toBeCloseTo(1, 9);
    expect(tierOf('tenable', 0)).toBe(TIER_NAMES[0]);
    expect(tierOf('tenable', rpFromMmr(START_MMR))).toBe('Bench');
    expect(tierOf('tenable', 99_999)).toBe('GOAT');
    expect(tierBands('tenable').map((b) => b.minRp)).toEqual([...tierBands('tenable').map((b) => b.minRp)].sort((x, y) => x - y));
  });
});

describe('coins of a ranked match', () => {
  it('participation rule: 60 s and half the turns; a loss needs a point or every turn tried; walk-outs, guests-as-such and bots earn nothing', async () => {
    const { coinsFor, rankedGame, MIN_PLAY_MS } = await import('../../src/modules/rank/rank.games.js');
    const game = rankedGame('tenable');
    const played = { byForfeit: false, playedMs: 240_000, repeatFactor: 1 };
    const side = (over: Record<string, unknown>) => ({ admittedAs: 'user', result: 'win' as const, forfeit: false, points: 10, turns: { attempted: 8, total: 10 }, ...over });
    expect(coinsFor(game, side({}), played)).toEqual({ coins: 300, rule: 'paid' });
    expect(coinsFor(game, side({ result: 'draw' }), played)).toEqual({ coins: 200, rule: 'paid' });
    expect(coinsFor(game, side({ result: 'loss' }), played)).toEqual({ coins: 100, rule: 'paid' });
    // Too short, or under half the turns tried.
    expect(coinsFor(game, side({}), { ...played, playedMs: MIN_PLAY_MS - 1 })).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side({ turns: { attempted: 4, total: 10 } }), played)).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side({ turns: { attempted: 5, total: 10 } }), played)).toEqual({ coins: 300, rule: 'paid' });
    // A loss: a point, or every turn tried.
    expect(coinsFor(game, side({ result: 'loss', points: 0, turns: { attempted: 6, total: 10 } }), played)).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side({ result: 'loss', points: 0, turns: { attempted: 10, total: 10 } }), played)).toEqual({ coins: 100, rule: 'paid' });
    expect(coinsFor(game, side({ result: 'loss', points: 0, scored: true, turns: { attempted: 6, total: 10 } }), played)).toEqual({ coins: 100, rule: 'paid' });
    // A game that does not report turns is judged on time and points.
    expect(coinsFor(game, side({ turns: null }), played)).toEqual({ coins: 300, rule: 'paid' });
    expect(coinsFor(game, side({ forfeit: true, result: 'loss' }), { ...played, byForfeit: true })).toEqual({ coins: 0, rule: 'forfeit' });
    expect(coinsFor(game, side({ admittedAs: 'bot' }), played)).toEqual({ coins: 0, rule: null });
    expect(coinsFor(game, side({}), { ...played, repeatFactor: REPEAT_FACTOR })).toEqual({ coins: 150, rule: 'paid' });
    expect(coinsFor(null, side({}), played)).toEqual({ coins: 0, rule: null });
  });

  it('daily allowance: full pay while the day is under 1,500 (the crossing result too), then nothing; +100 on the day\'s first paying result', async () => {
    const { allowanceFor, DAILY_RANKED_COINS, FIRST_RESULT_BONUS } = await import('../../src/modules/rank/rank.payout.js');
    expect(allowanceFor({ amount: 300, coinsToday: 0, matchesToday: 0 })).toEqual({ coins: 300 + FIRST_RESULT_BONUS, limited: false });
    expect(allowanceFor({ amount: 100, coinsToday: 0, matchesToday: 0 })).toEqual({ coins: 200, limited: false }); // a paying loss takes the bonus too
    // The day's first result did not qualify (a walk-out): the bonus waits for the first result that pays.
    expect(allowanceFor({ amount: 0, coinsToday: 0, matchesToday: 0 })).toEqual({ coins: 0, limited: false });
    expect(allowanceFor({ amount: 300, coinsToday: 0, matchesToday: 1 })).toEqual({ coins: 400, limited: false });
    expect(allowanceFor({ amount: 300, coinsToday: 400, matchesToday: 2 })).toEqual({ coins: 300, limited: false });
    expect(allowanceFor({ amount: 300, coinsToday: DAILY_RANKED_COINS - 1, matchesToday: 5 })).toEqual({ coins: 300, limited: false });
    expect(allowanceFor({ amount: 300, coinsToday: DAILY_RANKED_COINS, matchesToday: 5 })).toEqual({ coins: 0, limited: true });
    // The most a day can pay: 400 + 300 × 4 = 1,600.
    let day = 0;
    for (let i = 0; i < 20; i += 1) day += allowanceFor({ amount: 300, coinsToday: day, matchesToday: i }).coins;
    expect(day).toBe(1_600);
  });
});

describe('Tic Tac Toe bot calibration', () => {
  it('a Grid bot is played at the middle of its tier\'s band: rising with the tier, Reserve when unknown', async () => {
    const { gridBotMmr } = await import('../../src/modules/football-grid/football-grid.rank.js');
    const { TIER_NAMES, rpFromMmr, tierOf } = await import('../../src/modules/rank/rank.formula.js');
    expect(TIER_NAMES.map((tier) => gridBotMmr(tier))).toEqual([750, 850, 950, 1050, 1150, 1250, 1363, 1488, 1625, 1800, 2000]);
    // The rating lands back inside the tier it stands for.
    for (const tier of TIER_NAMES) expect(tierOf('football_grid', rpFromMmr(gridBotMmr(tier)))).toBe(tier);
    expect(gridBotMmr(null)).toBe(950);
    expect(gridBotMmr('not a tier')).toBe(950);
  });
});

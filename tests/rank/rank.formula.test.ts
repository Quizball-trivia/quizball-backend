import { describe, expect, it } from 'vitest';
import { applyStake, drawStake, shownStakes, eloScaleOf, ELO_FLOOR, expectedScore, PLACEMENT_GAMES, REPEAT_FACTOR, stakeOf, stakesFor, START_MMR, tierBands, tierOf, TIER_NAMES } from '../../src/modules/rank/rank.formula.js';

const placed = (mmr: number) => ({ mmr, placementPlayed: PLACEMENT_GAMES });
/** The win and loss a placed player of `mmr` is shown against `rival`. */
const shown = (mmr: number, rival: number) => stakesFor(placed(mmr), [rival]);

describe('Elo', () => {
  it('what a match is worth follows the opponent: the stronger they are, the more a win gives and the less a loss takes', () => {
    expect(shown(1000, 1000)).toEqual([20, -20]);
    expect([800, 900, 1000, 1100, 1200, 1300, 1425, 1900].map((rival) => shown(1000, rival))).toEqual([
      [10, -30], [14, -26], [20, -20], [26, -14], [30, -10], [34, -6], [37, -3], [40, -1],
    ]);
  });

  it('the two sides of a table see mirrored numbers (one wins what the other loses)', () => {
    for (const [a, b] of [[1000, 1000], [1000, 1180], [1320, 905], [1700, 1150]] as const) {
      expect(shown(a, b)[0]).toBe(-shown(b, a)[1]);
      expect(drawStake(shown(a, b)) + drawStake(shown(b, a))).toBeCloseTo(0, 6);
    }
  });

  it('a draw gives to the weaker side and takes from the stronger one', () => {
    expect(drawStake(shown(1000, 1000))).toBe(0);
    expect(drawStake(shown(1000, 1200))).toBe(10);
    expect(drawStake(shown(1200, 1000))).toBe(-10);
  });

  it('a win always gains and a loss always costs, however uneven; nobody falls through the floor', () => {
    expect(shown(2400, 400)).toEqual([1, -24]);
    expect(shown(400, 2400)).toEqual([40, -1]);
    expect(shownStakes(shown(ELO_FLOOR, 100), ELO_FLOOR)).toEqual([20, 0]);
    expect(shownStakes(shown(ELO_FLOOR + 5, 100), ELO_FLOOR + 5)[1]).toBe(-5);
    expect(applyStake({ mmr: 105, rp: 105, placementPlayed: 3 }, -20).rp).toBe(ELO_FLOOR);
  });

  it('at the floor a draw is worked out first and only then meets the floor: two equals there draw for nothing', () => {
    expect(drawStake(shown(ELO_FLOOR, ELO_FLOOR), ELO_FLOOR)).toBe(0);
    expect(drawStake(shown(ELO_FLOOR + 5, ELO_FLOOR + 205), ELO_FLOOR + 5)).toBe(10);
    expect(drawStake(shown(ELO_FLOOR + 205, ELO_FLOOR + 5), ELO_FLOOR + 205)).toBe(-10);
    // Two seats that walked out of a table of four share 3rd and 4th from the whole values.
    const four = stakesFor({ mmr: ELO_FLOOR, placementPlayed: 3 }, [ELO_FLOOR, ELO_FLOOR, ELO_FLOOR]);
    expect(applyStake({ mmr: ELO_FLOOR, rp: ELO_FLOOR, placementPlayed: 3 }, stakeOf(four, 3, 2)).rp).toBe(ELO_FLOOR);
  });

  it('placement: three games that move more, counted 1 to 3', () => {
    expect(stakesFor({ mmr: START_MMR, placementPlayed: 0 }, [START_MMR])).toEqual([32, -32]);
    let state = { mmr: START_MMR, rp: START_MMR, placementPlayed: 0 };
    for (let game = 1; game <= PLACEMENT_GAMES; game += 1) {
      const step = applyStake(state, stakesFor(state, [START_MMR])[0]);
      expect(step.placementGameNo).toBe(game);
      state = step;
    }
    expect(state.rp).toBeGreaterThan(1080);
    expect(applyStake(state, 20)).toMatchObject({ placementGameNo: null, placementPlayed: PLACEMENT_GAMES, deltaRp: 20 });
    // A computer player moves like a placed one from its first match: its numbers never set it apart.
    expect(stakesFor({ mmr: START_MMR, placementPlayed: 0, bot: true }, [START_MMR])).toEqual([20, -20]);
  });

  it('the very top settles: results move it less', () => expect(shown(1900, 1900)).toEqual([12, -12]));

  it('the same pair again and again is worth half', () => {
    expect(stakesFor(placed(1000), [1000], REPEAT_FACTOR)).toEqual([10, -10]);
  });

  it('a table of four: one value per place, worth as much in all as a 1v1', () => {
    expect(stakesFor(placed(1000), [1000, 1000, 1000])).toEqual([20, 7, -7, -20]);
    const strong = stakesFor(placed(1000), [1300, 1300, 1300]);
    const weak = stakesFor(placed(1300), [1000, 1000, 1000]);
    expect(strong[0]).toBeGreaterThan(30);
    expect(strong[3]).toBeGreaterThan(-10);
    expect(weak[0]).toBeLessThan(10);
    // Second among weaker players still costs the favourite.
    expect(weak[1]).toBeLessThan(0);
    for (const stakes of [strong, weak]) expect([...stakes].sort((a, b) => b - a)).toEqual(stakes);
  });

  it('Auction has more luck in it: the same gap moves its numbers the same way, only less', () => {
    const at = (rival: number, game: string) => stakesFor(placed(1000), [rival, rival, rival], 1, eloScaleOf(game));
    expect(at(1000, 'auction')).toEqual(at(1000, 'zone_match'));
    expect(at(1400, 'auction')).toEqual([29, 15, 2, -11]);
    expect(at(1400, 'auction')[0]).toBeLessThan(at(1400, 'zone_match')[0]);
  });

  it('level seats share their places\' values', () => {
    const stakes = stakesFor(placed(1000), [1000, 1000, 1000]);
    expect(stakeOf(stakes, 1)).toBe(20);
    expect(stakeOf(stakes, 1, 3)).toBe(7);
    expect(stakeOf(stakes, 3, 2)).toBe(-13);
    expect(stakeOf(stakes, 4)).toBe(-20);
  });

  it('results pull a player to the Elo their play is worth, and playing more does not climb by itself', () => {
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const settle = (strength: number) => {
      let state = { mmr: START_MMR, rp: START_MMR, placementPlayed: 0 };
      let sum = 0;
      for (let i = 0; i < 4_000; i += 1) {
        // Seven of ten opponents near the player, three of ten stronger, as the matchmaking draws them.
        const rival = state.mmr + (rand() < 0.7 ? rand() * 150 - 75 : 100 + rand() * 200);
        state = applyStake(state, stakesFor(state, [rival])[rand() < expectedScore(strength, rival) ? 0 : 1]);
        if (i >= 1_000) sum += state.rp;
      }
      return sum / 3_000;
    };
    for (const strength of [800, 1000, 1250, 1500]) expect(Math.abs(settle(strength) - strength)).toBeLessThan(40);
  });

  it('expected score is symmetric and the tiers cover every Elo', () => {
    expect(expectedScore(1000, 1200) + expectedScore(1200, 1000)).toBeCloseTo(1, 9);
    expect(tierOf('auction', 100)).toBe(TIER_NAMES[0]);
    expect(tierOf('auction', START_MMR)).toBe('Bench');
    expect(tierOf('auction', 1899)).toBe('Legend');
    expect(tierOf('auction', 1900)).toBe('GOAT');
    expect(tierBands('auction').map((b) => b.minRp)).toEqual([...tierBands('auction').map((b) => b.minRp)].sort((x, y) => x - y));
  });
});

describe('coins of a ranked match', () => {
  it('a main ranked mode pays 100 for a win, a draw and a loss alike; every other ranked game pays no coins', async () => {
    const { coinsFor, rankedGame, RANKED_GAMES, RANKED_GAME_COINS } = await import('../../src/modules/rank/rank.games.js');
    const played = { byForfeit: false, playedMs: 240_000, repeatFactor: 1 };
    const side = (result: 'win' | 'draw' | 'loss') => ({ admittedAs: 'user', result, forfeit: false, points: 10, turns: { attempted: 8, total: 10 } });
    expect(RANKED_GAME_COINS).toBe(100);
    for (const key of ['zone_match', 'football_grid']) {
      for (const result of ['win', 'draw', 'loss'] as const) expect(coinsFor(rankedGame(key), side(result), played)).toEqual({ coins: 100, rule: 'paid' });
    }
    const others = Object.keys(RANKED_GAMES).filter((key) => key !== 'zone_match' && key !== 'football_grid');
    expect(others.length).toBeGreaterThan(10);
    // Still 'paid' (the match was really played, which the rewards read): the amount is what is zero.
    for (const key of others) expect(coinsFor(rankedGame(key), side('win'), played)).toEqual({ coins: 0, rule: 'paid' });
  });

  it('participation rule: 60 s and half the turns; a loss needs a point or every turn tried; walk-outs, guests-as-such and bots earn nothing', async () => {
    const { coinsFor, rankedGame, MIN_PLAY_MS } = await import('../../src/modules/rank/rank.games.js');
    const game = rankedGame('zone_match');
    const played = { byForfeit: false, playedMs: 240_000, repeatFactor: 1 };
    const side = (over: Record<string, unknown>) => ({ admittedAs: 'user', result: 'win' as const, forfeit: false, points: 10, turns: { attempted: 8, total: 10 }, ...over });
    expect(coinsFor(game, side({}), played)).toEqual({ coins: 100, rule: 'paid' });
    // Too short, or under half the turns tried.
    expect(coinsFor(game, side({}), { ...played, playedMs: MIN_PLAY_MS - 1 })).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side({ turns: { attempted: 4, total: 10 } }), played)).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side({ turns: { attempted: 5, total: 10 } }), played)).toEqual({ coins: 100, rule: 'paid' });
    // A loss pays the same as a win, but only when it was really played: a point, or every turn tried.
    expect(coinsFor(game, side({ result: 'loss', points: 0, turns: { attempted: 6, total: 10 } }), played)).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side({ result: 'loss', points: 0, turns: { attempted: 10, total: 10 } }), played)).toEqual({ coins: 100, rule: 'paid' });
    expect(coinsFor(game, side({ result: 'loss', points: 0, scored: true, turns: { attempted: 6, total: 10 } }), played)).toEqual({ coins: 100, rule: 'paid' });
    // A game that does not report turns is judged on time and points.
    expect(coinsFor(game, side({ turns: null }), played)).toEqual({ coins: 100, rule: 'paid' });
    expect(coinsFor(game, side({ forfeit: true, result: 'loss' }), { ...played, byForfeit: true })).toEqual({ coins: 0, rule: 'forfeit' });
    expect(coinsFor(game, side({ admittedAs: 'bot' }), played)).toEqual({ coins: 0, rule: null });
    expect(coinsFor(game, side({}), { ...played, repeatFactor: REPEAT_FACTOR })).toEqual({ coins: 50, rule: 'paid' });
    expect(coinsFor(null, side({}), played)).toEqual({ coins: 0, rule: null });
    // Auction pays its own coins: the verdict counts the match, no ranked coins are added.
    expect(coinsFor(rankedGame('auction') ?? { key: 'auction' }, side({ turns: null, points: 0, result: 'loss' }), played)).toEqual({ coins: 0, rule: 'paid' });
    expect(coinsFor({ key: 'auction' }, side({ forfeit: true, result: 'loss' }), played)).toEqual({ coins: 0, rule: 'forfeit' });
  });

  it('daily allowance: the first three paying games of the day pay, then nothing; no first-result bonus', async () => {
    const { allowanceFor, DAILY_RANKED_COINS, FIRST_RESULT_BONUS } = await import('../../src/modules/rank/rank.payout.js');
    expect(DAILY_RANKED_COINS).toBe(300);
    expect(FIRST_RESULT_BONUS).toBe(0);
    expect(allowanceFor({ amount: 100, coinsToday: 0, matchesToday: 0 })).toEqual({ coins: 100, limited: false });
    // A result that did not qualify (a walk-out) pays nothing and uses none of the day.
    expect(allowanceFor({ amount: 0, coinsToday: 0, matchesToday: 0 })).toEqual({ coins: 0, limited: false });
    expect(allowanceFor({ amount: 100, coinsToday: 200, matchesToday: 4 })).toEqual({ coins: 100, limited: false });
    expect(allowanceFor({ amount: 100, coinsToday: DAILY_RANKED_COINS, matchesToday: 5 })).toEqual({ coins: 0, limited: true });
    // The most a day can pay: 100 × 3.
    let day = 0;
    for (let i = 0; i < 20; i += 1) day += allowanceFor({ amount: 100, coinsToday: day, matchesToday: i }).coins;
    expect(day).toBe(300);
  });
});

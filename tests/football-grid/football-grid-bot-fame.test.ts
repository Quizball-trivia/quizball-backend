import { describe, expect, it } from 'vitest';
import '../setup.js';

const { cellEase, gridFameOf, nameFootballer } = await import('../../src/modules/football-grid/football-grid-bot-fame.js');
const { chooseFootballGridBotCell, footballGridBotDraw, footballGridBotEffectiveAccuracy, footballGridBotTierPolicyForVersion, RATED_GRID_BOT } = await import('../../src/modules/football-grid/football-grid-bot.service.js');

const fame = gridFameOf([{ id: 'star', named: 3000 }, { id: 'known', named: 900 }, { id: 'minor', named: 40 }, { id: 'rest', named: 20_000 }])!;
const accuracy = (tier: string, ease?: number) => footballGridBotEffectiveAccuracy({ ...RATED_GRID_BOT, tier, strengthAdjustment: 0, chosenCellUnusedAnswerCount: 12, ease }).effectiveAccuracy;

describe('a rated bot knows who people know', () => {
  it('a cell with well-known footballers is easier than one with obscure ones, at every rank', () => {
    const easy = cellEase(fame, ['star', 'minor', 'x']);
    const hard = cellEase(fame, ['minor', 'x', 'y']);
    expect(easy).toBeGreaterThan(0);
    expect(hard).toBeLessThan(-0.5);
    for (const tier of ['Academy', 'Bench', 'Captain', 'GOAT']) expect(accuracy(tier, easy)).toBeGreaterThan(accuracy(tier, hard) + 0.02);
    expect(accuracy('GOAT', hard)).toBeGreaterThan(accuracy('Academy', hard) + 0.3);
  });

  it('names footballers as people do; nobody known there leaves it to the usual order', () => {
    const named = Array.from({ length: 1000 }, (_, i) => nameFootballer(fame, ['minor', 'known', 'star', 'x'], 0.3, (i + 0.5) / 1000));
    const count = (id: string) => named.filter((n) => n === id).length;
    expect(count('star')).toBeGreaterThan(count('known'));
    expect(count('known')).toBeGreaterThan(count('minor'));
    expect(count('x')).toBe(0);
    expect(nameFootballer(fame, ['x', 'y'], 0.5, 0.4)).toBeNull();
  });

  it('is unknown until enough games were played', () => expect(gridFameOf([{ id: 'a', named: 100 }])).toBeNull());

  it('plays where it has an answer, but still takes the win', () => {
    const state = (claims: number[]) => ({ turnNumber: 3, claims: claims.map((cellIndex) => ({ cellIndex, claimantUserId: 'bot' })), players: [{ userId: 'bot' }, { userId: 'human' }] }) as never;
    const policy = { ...footballGridBotTierPolicyForVersion(2, 2, 'GOAT'), tacticalOptimality: 1 };
    const ease = (cell: number) => (cell === 7 ? 0.9 : -1.6);
    for (let seed = 1; seed < 40; seed += 1) {
      expect(chooseFootballGridBotCell(state([]), 'bot', seed, 'GOAT', policy, ease)).toBe(7);
      expect(chooseFootballGridBotCell(state([0, 1]), 'bot', seed, 'GOAT', policy, ease)).toBe(2);
    }
  });

  it('decides each thing by itself: going for the winning cell says nothing about getting it right', () => {
    // Two in a row and the third free: the winning cell is 2.
    const at = (turnNumber: number) => ({ turnNumber, claims: [0, 1].map((cellIndex) => ({ cellIndex, claimantUserId: 'bot' })), players: [{ userId: 'bot' }, { userId: 'human' }] }) as never;
    const policy = footballGridBotTierPolicyForVersion(RATED_GRID_BOT.modelVersion, RATED_GRID_BOT.configVersion, 'Academy');
    const ease = (cell: number) => (cell === 2 ? -3 : 0);
    const right = (seed: number, turn: number) => footballGridBotDraw(policy, seed, turn, 0x19660d) <= 0.6;
    const seeds = Array.from({ length: 20_000 }, (_, i) => (i + 1) * 7919);
    const went = seeds.filter((seed) => chooseFootballGridBotCell(at(3), 'bot', seed, 'Academy', policy, ease) === 2);
    expect(went.length / seeds.length).toBeCloseTo(policy.tacticalOptimality, 1);
    expect(went.filter((seed) => right(seed, 3)).length / went.length).toBeCloseTo(0.6, 1);
    const missed = seeds.filter((seed) => !right(seed, 3));
    expect(missed.filter((seed) => right(seed, 5)).length / missed.length).toBeCloseTo(0.6, 1);
    // The policy before kept the old draws: there the two hang together.
    const old = footballGridBotTierPolicyForVersion(2, 1, 'Academy');
    const oldWent = seeds.filter((seed) => footballGridBotDraw(old, seed, 3, 0x44aa91) <= 0.5);
    expect(Math.abs(oldWent.filter((seed) => footballGridBotDraw(old, seed, 3, 0x19660d) <= 0.6).length / oldWent.length - 0.6)).toBeGreaterThan(0.2);
  });

  it('is right more often on an ordinary cell the stronger it is, about 7 in 10 at the start Elo', () => {
    const tiers = ['Academy', 'Youth Prospect', 'Reserve', 'Bench', 'Rotation', 'Starting11', 'Key Player', 'Captain', 'World-Class', 'Legend', 'GOAT'];
    const at = tiers.map((tier) => accuracy(tier, 0));
    for (let i = 1; i < at.length; i += 1) expect(at[i]).toBeGreaterThan(at[i - 1]);
    expect(at[3]).toBeGreaterThan(0.65);
    expect(at[3]).toBeLessThan(0.75);
  });
});

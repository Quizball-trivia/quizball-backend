import { describe, expect, it } from 'vitest';
import '../setup.js';

const { cellEase, gridFameOf, nameFootballer } = await import('../../src/modules/football-grid/football-grid-bot-fame.js');
const { chooseFootballGridBotCell, footballGridBotEffectiveAccuracy, footballGridBotTierPolicyForVersion, RATED_GRID_BOT } = await import('../../src/modules/football-grid/football-grid-bot.service.js');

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
});

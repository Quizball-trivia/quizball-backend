import { describe, expect, it } from 'vitest';
import {
  FOOTBALL_GRID_EASY_BOT_CAPS,
  RATED_GRID_BOT,
  footballGridBotShouldAcceptDraw,
  chooseFootballGridBotCell,
  footballGridBotActionIsOnTime,
  footballGridBotEffectiveAccuracy,
  footballGridBotRecognizableCandidates,
  footballGridBotScarcityMultiplier,
  footballGridBotTierPolicy,
  footballGridBotTierPolicyForVersion,
  footballGridBotTierPolicyV2,
} from '../../src/modules/football-grid/football-grid-bot.service.js';
import type { FootballGridState } from '../../src/modules/football-grid/football-grid.types.js';

describe('Football Grid bot tier model', () => {
  it('allows the exact bot deadline but fails closed after it or for malformed dates', () => {
    const deadline = '2026-08-26T10:00:00.000Z';
    const deadlineMs = Date.parse(deadline);
    expect(footballGridBotActionIsOnTime(deadlineMs, deadline)).toBe(true);
    expect(footballGridBotActionIsOnTime(deadlineMs + 1, deadline)).toBe(false);
    expect(footballGridBotActionIsOnTime(deadlineMs, 'not-a-date')).toBe(false);
    expect(footballGridBotActionIsOnTime(Number.NaN, deadline)).toBe(false);
  });

  it('dispatches live matches only through their pinned policy version', () => {
    expect(footballGridBotTierPolicyForVersion(1, 1, 'Captain')).toEqual(
      footballGridBotTierPolicy('Captain'),
    );
    expect(footballGridBotTierPolicyForVersion(2, 1, 'Captain')).toEqual(
      footballGridBotTierPolicyV2('Captain'),
    );
    expect(() => footballGridBotTierPolicyForVersion(3, 1, 'Captain')).toThrow(
      'Unsupported Football Grid bot policy 3/1',
    );
  });

  it('rated games use a ladder of their own, wider than v2, same at the middle of the field', () => {
    const rated = (tier: string) => footballGridBotTierPolicyForVersion(RATED_GRID_BOT.modelVersion, RATED_GRID_BOT.configVersion, tier);
    expect(rated('Bench').accuracy).toBe(footballGridBotTierPolicyV2('Bench').accuracy);
    expect(rated('Academy').accuracy).toBeLessThan(footballGridBotTierPolicyV2('Academy').accuracy);
    expect(rated('GOAT').accuracy).toBeGreaterThan(footballGridBotTierPolicyV2('GOAT').accuracy);
    const ladder = ['Academy', 'Youth Prospect', 'Reserve', 'Bench', 'Rotation', 'Starting11', 'Key Player', 'Captain', 'World-Class', 'Legend'].map((tier) => rated(tier).accuracy);
    expect(ladder).toEqual([...ladder].sort((a, b) => a - b));
    expect(footballGridBotEffectiveAccuracy({ modelVersion: 2, configVersion: 2, tier: 'Bench', strengthAdjustment: 0, chosenCellUnusedAnswerCount: 20 }).effectiveAccuracy).toBe(0.54);
    expect(footballGridBotRecognizableCandidates(2, 2, ['a', 'b', 'c', 'd', 'e', 'f'])).toHaveLength(5);
  });

  it('uses chosen-cell scarcity and never lets the governor strengthen a v2 tier', () => {
    expect(footballGridBotScarcityMultiplier(2, 1, 9)).toBe(0.85);
    expect(footballGridBotScarcityMultiplier(2, 1, 10)).toBe(0.92);
    expect(footballGridBotScarcityMultiplier(2, 1, 14)).toBe(0.92);
    expect(footballGridBotScarcityMultiplier(2, 1, 15)).toBe(1);

    const broad = footballGridBotEffectiveAccuracy({
      modelVersion: 2,
      configVersion: 1,
      tier: 'GOAT',
      strengthAdjustment: 0,
      chosenCellUnusedAnswerCount: 20,
    });
    const scarce = footballGridBotEffectiveAccuracy({
      modelVersion: 2,
      configVersion: 1,
      tier: 'GOAT',
      strengthAdjustment: -0.20,
      chosenCellUnusedAnswerCount: 9,
    });
    expect(broad).toEqual({ baseAccuracy: 0.82, scarcityMultiplier: 1, effectiveAccuracy: 0.82 });
    expect(scarce.baseAccuracy).toBe(0.82);
    expect(scarce.effectiveAccuracy).toBeCloseTo((0.82 - 0.20) * 0.85, 12);
    expect(scarce.effectiveAccuracy).toBeLessThan(broad.effectiveAccuracy);
    expect(footballGridBotEffectiveAccuracy({
      modelVersion: 2,
      configVersion: 1,
      tier: 'GOAT',
      strengthAdjustment: 0,
      chosenCellUnusedAnswerCount: 0,
    }).effectiveAccuracy).toBe(0);
    expect(() => footballGridBotEffectiveAccuracy({
      modelVersion: 2,
      configVersion: 1,
      tier: 'Academy',
      strengthAdjustment: 0.01,
      chosenCellUnusedAnswerCount: 20,
    })).toThrow('invalid strength adjustment');
    expect(() => footballGridBotEffectiveAccuracy({
      modelVersion: 2,
      configVersion: 1,
      tier: 'Academy',
      strengthAdjustment: -0.2001,
      chosenCellUnusedAnswerCount: 20,
    })).toThrow('invalid strength adjustment');
  });

  it('preserves v1 candidate sampling but restricts v2 to five recognizable answers', () => {
    const candidates = Array.from({ length: 12 }, (_, index) => `player-${index + 1}`);
    expect(footballGridBotRecognizableCandidates(1, 1, candidates)).toEqual(candidates);
    expect(footballGridBotRecognizableCandidates(2, 1, candidates)).toEqual(candidates.slice(0, 5));
    expect(footballGridBotRecognizableCandidates(2, 1, candidates.slice(0, 3))).toEqual(candidates.slice(0, 3));
  });

  it('takes a winning cell before considering a block', () => {
    const state = {
      turnNumber: 0,
      players: [{ userId: 'bot' }, { userId: 'human' }],
      claims: [
        { cellIndex: 0, claimantUserId: 'bot' },
        { cellIndex: 1, claimantUserId: 'bot' },
        { cellIndex: 3, claimantUserId: 'human' },
        { cellIndex: 4, claimantUserId: 'human' },
      ],
    } as FootballGridState;
    expect(chooseFootballGridBotCell(state, 'bot', 1, 'GOAT')).toBe(2);
  });

  it('blocks an immediate opponent win when it has no winning move', () => {
    const state = {
      turnNumber: 0,
      players: [{ userId: 'bot' }, { userId: 'human' }],
      claims: [
        { cellIndex: 3, claimantUserId: 'human' },
        { cellIndex: 4, claimantUserId: 'human' },
      ],
    } as FootballGridState;
    expect(chooseFootballGridBotCell(state, 'bot', 1, 'GOAT')).toBe(5);
  });
});

describe('Football Grid easy bot difficulty', () => {
  it('never lets governor or scarcity lift an easy bot above the cap', () => {
    for (const modelVersion of [1, 2]) {
      const result = footballGridBotEffectiveAccuracy({
        modelVersion,
        configVersion: 1,
        tier: 'GOAT',
        strengthAdjustment: 0,
        chosenCellUnusedAnswerCount: 40,
        difficulty: 'easy',
      });
      expect(result.effectiveAccuracy).toBeLessThanOrEqual(FOOTBALL_GRID_EASY_BOT_CAPS.accuracy);
    }
    const weak = footballGridBotEffectiveAccuracy({
      modelVersion: 2,
      configVersion: 1,
      tier: 'Academy',
      strengthAdjustment: -0.2,
      chosenCellUnusedAnswerCount: 2,
      difficulty: 'easy',
    });
    expect(weak.effectiveAccuracy).toBeLessThan(FOOTBALL_GRID_EASY_BOT_CAPS.accuracy);
  });
});

describe('Football Grid bot draw policy', () => {
  const bot = 'bot';
  const human = 'human';
  const stateWith = (claims: Array<[number, string]>): FootballGridState => ({
    players: [{ userId: bot, isBot: true }, { userId: human, isBot: false }],
    claims: claims.map(([cellIndex, claimantUserId]) => ({ cellIndex, claimantUserId })),
  } as unknown as FootballGridState);

  it('accepts when the bot can no longer complete a line', () => {
    // Human holds the whole middle row and column: every line the bot could use is cut.
    const state = stateWith([[3, human], [4, human], [5, human], [1, human], [7, human], [0, bot], [8, bot]]);
    expect(footballGridBotShouldAcceptDraw(state, bot, 'adaptive')).toBe(true);
  });

  it('declines while only the bot can still win', () => {
    const state = stateWith([[3, bot], [4, bot], [5, bot], [1, bot], [7, bot], [0, human], [8, human]]);
    expect(footballGridBotShouldAcceptDraw(state, bot, 'adaptive')).toBe(false);
    expect(footballGridBotShouldAcceptDraw(state, bot, 'easy')).toBe(false);
  });

  it('declines an early balanced offer but settles a late one, earlier on easy', () => {
    const early = stateWith([[0, bot], [8, human]]);
    expect(footballGridBotShouldAcceptDraw(early, bot, 'adaptive')).toBe(false);
    expect(footballGridBotShouldAcceptDraw(early, bot, 'easy')).toBe(false);
    const mid = stateWith([[0, bot], [8, human], [2, human], [6, bot]]);
    expect(footballGridBotShouldAcceptDraw(mid, bot, 'adaptive')).toBe(false);
    expect(footballGridBotShouldAcceptDraw(mid, bot, 'easy')).toBe(true);
    const late = stateWith([[0, bot], [8, human], [2, human], [6, bot], [1, bot], [7, human]]);
    expect(footballGridBotShouldAcceptDraw(late, bot, 'adaptive')).toBe(true);
  });
});

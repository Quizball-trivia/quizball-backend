import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { readLevels, playerMarkets, repo } = vi.hoisted(() => ({
  readLevels: vi.fn(), playerMarkets: vi.fn(),
  repo: {
    getConfig: vi.fn(), listConfigs: vi.fn(), getCompletionForUserOnDay: vi.fn(async () => null), listPublishedQuestionsByTypeAndCategories: vi.fn(),
    listRecentlyServedQuestions: vi.fn(async () => []), recordServedQuestions: vi.fn(async () => undefined), getBestCompletionScoreBeforeDay: vi.fn(async () => null),
  },
}));
vi.mock('../../src/db/index.js', () => ({ sql: (...args: unknown[]) => readLevels(...args) }));
vi.mock('../../src/modules/markets/markets.service.js', () => ({ playerMarkets, marketsService: {}, invalidateMarketsCache: vi.fn() }));
vi.mock('../../src/modules/daily-challenges/daily-challenges.repo.js', () => ({ dailyChallengesRepo: repo }));
vi.mock('../../src/modules/categories/categories.repo.js', () => ({ categoriesRepo: { listByIds: vi.fn(async () => []) } }));

import { withSeed, getRandom } from '../../src/core/rng.js';
import { dailyChallengesService } from '../../src/modules/daily-challenges/daily-challenges.service.js';
import { marketMixService } from '../../src/modules/markets/index.js';

const LEVELS = ['easy', 'medium', 'hard'] as const;
const question = (n: number, category: string) => ({
  id: `q${n}`, category_id: category, difficulty: LEVELS[n % 3], prompt: { en: `Which moon is number ${n}?` }, explanation: null, category_name: { en: category },
  payload: { type: 'mcq_single', options: ['Zorb', 'Blip', 'Krill', 'Ollo'].map((text, i) => ({ id: `o${i}`, text: { en: `${text} ${n}` }, is_correct: i === 0 })) },
});
const POOL = Array.from({ length: 60 }, (_, n) => question(n, n % 5 === 0 ? 'cup' : 'clubs'));
const level = (key: string, value: string) => ({ market: 'moon', scope: 'category', key, level: value });

describe('levels in the daily challenges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    marketMixService.forget();
    readLevels.mockResolvedValue([]);
    playerMarkets.mockResolvedValue(['moon']);
    repo.getConfig.mockResolvedValue({ challenge_type: 'moneyDrop', is_active: true, settings: { categoryIds: [], questionCount: 6, secondsPerQuestion: 30, startingMoney: 1000 } });
    repo.listPublishedQuestionsByTypeAndCategories.mockResolvedValue(POOL);
    vi.spyOn(Math, 'random').mockImplementation(getRandom);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const set = async (seed: number, guest = false) => {
    const session = await withSeed(seed, () => dailyChallengesService.getChallengeSession('ann', 'moneyDrop', 'en', { guest }));
    return (session as { questions: Array<{ id: string; category: string }> }).questions;
  };
  const cups = async () => { let n = 0; for (let seed = 0; seed < 60; seed += 1) n += (await set(seed)).filter((q) => q.category === 'cup').length; return n; };

  it('an empty table changes nothing: the same set as a plain draw, nothing asked about the player', async () => {
    for (let seed = 0; seed < 20; seed += 1) expect(await set(seed)).toEqual(await set(seed, true));
    expect(playerMarkets).not.toHaveBeenCalled();
    expect(readLevels).toHaveBeenCalledTimes(1);
    expect(repo.listPublishedQuestionsByTypeAndCategories).toHaveBeenCalledWith('mcq_single', [], expect.objectContaining({ limit: 48 }));
  });

  it('the switches of the countries\' own questions cost a player nothing: not a question to the database, not a random number', async () => {
    const { forgetLocalSwitch, localQuestionsOn } = await import('../../src/modules/daily-challenges/local-questions.js');
    forgetLocalSwitch();
    await set(1);
    readLevels.mockClear();
    const random = vi.mocked(Math.random);
    const drawn = async (guest: boolean) => { random.mockClear(); await set(7, guest); return random.mock.calls.length; };
    // A guest's draw has no such step in it at all.
    expect(await drawn(false)).toBe(await drawn(true));
    expect(readLevels).not.toHaveBeenCalled();
    expect(localQuestionsOn('moneyDrop')).toBe(false);
  });

  it('gives a member more of what their country is set to more of, out of a wider sample, and keeps the difficulties', async () => {
    const usual = await cups();
    marketMixService.forget();
    readLevels.mockResolvedValue([level('cup', 'most')]);
    expect(await cups()).toBeGreaterThan(usual * 1.8);
    expect(repo.listPublishedQuestionsByTypeAndCategories).toHaveBeenLastCalledWith('mcq_single', [], expect.objectContaining({ limit: 160 }));
    expect(await set(1)).toHaveLength(6);
  });

  it('leaves out what is set to never while there is enough else', async () => {
    readLevels.mockResolvedValue([level('cup', 'never')]);
    expect(await cups()).toBe(0);
    marketMixService.forget();
    readLevels.mockResolvedValue([level('clubs', 'never'), level('cup', 'never')]);
    expect(await set(1)).toHaveLength(6);
  });

  it('brings no question again to avoid what is set to never, and keeps the never ones behind every fresh one', async () => {
    // 12 of the 60 are in "cup"; all of those were served lately, or all but two.
    const cupIds = POOL.filter((q) => q.category_id === 'cup').map((q) => q.id);
    readLevels.mockResolvedValue([level('clubs', 'never')]);
    repo.listRecentlyServedQuestions.mockResolvedValue(cupIds.map((id) => ({ question_id: id, answer_keys: [] })) as never);
    for (let seed = 0; seed < 20; seed += 1) for (const q of await set(seed)) expect(cupIds).not.toContain(q.id);
    repo.listRecentlyServedQuestions.mockResolvedValue(cupIds.slice(2).map((id) => ({ question_id: id, answer_keys: [] })) as never);
    for (let seed = 0; seed < 20; seed += 1) {
      const ids = (await set(seed)).map((q) => q.id);
      expect(ids).toHaveLength(6);
      for (const id of cupIds.slice(0, 2)) expect(ids).toContain(id);
      for (const id of cupIds.slice(2)) expect(ids).not.toContain(id);
    }
    repo.listRecentlyServedQuestions.mockResolvedValue([]);
  });

  it('keeps the mix of difficulties when a country only wants more of something', async () => {
    // Every easy question was served lately: without a "never" the round still has its easy ones.
    const easy = POOL.filter((q) => q.difficulty === 'easy').map((q) => q.id);
    repo.listRecentlyServedQuestions.mockResolvedValue(easy.map((id) => ({ question_id: id, answer_keys: [] })) as never);
    const easies = async () => { let n = 0; for (let seed = 0; seed < 20; seed += 1) n += (await set(seed)).filter((q) => easy.includes(q.id)).length; return n; };
    const usual = await easies();
    marketMixService.forget();
    readLevels.mockResolvedValue([level('cup', 'more')]);
    expect(await easies()).toBe(usual);
    expect(usual).toBeGreaterThan(0);
    repo.listRecentlyServedQuestions.mockResolvedValue([]);
  });

  it('knows which question types are drawn from more than one category', async () => {
    const config = (challenge_type: string, categoryIds: string[]) => ({ challenge_type, is_active: true, settings: { categoryIds } });
    repo.listConfigs.mockResolvedValue([config('moneyDrop', []), config('careerPath', ['one']), config('clues', ['a', 'b']), config('statSniper', []), config('cardDetective', [])]);
    expect(await dailyChallengesService.drawnQuestionTypes()).toEqual([{ type: 'mcq_single', categoryIds: [] }, { type: 'clue_chain', categoryIds: ['a', 'b'] }]);
  });
});

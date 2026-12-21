import { expect, it, vi } from 'vitest';
import { takeCheck } from '../../src/modules/open-answers/open-answers.budget.js';

const { query, settings } = vi.hoisted(() => ({
  query: vi.fn(async (..._args: unknown[]) => [{ used: 1 }]),
  settings: { ANSWER_CHECK_DAILY_SEARCHES: 500, ANSWER_CHECK_DAILY_RECALLS: 20000,
    FOOTBALL_GRID_RANKED_DAILY_SEARCHES: undefined as number | undefined },
}));
vi.mock('../../src/core/config.js', () => ({ config: settings }));
vi.mock('../../src/db/index.js', () => ({ sql: query }));

it('isolates the ranked search cap and preserves the existing shared counter', async () => {
  const ranked = 'football_grid_ranked';
  await takeCheck(ranked, 'search', 0.25);
  settings.FOOTBALL_GRID_RANKED_DAILY_SEARCHES = 2000;
  await takeCheck(ranked, 'search', 0.25);
  await takeCheck(ranked, 'recall', 0.25);
  await takeCheck('football_grid_unranked', 'search', 0.25);
  await takeCheck('sky_shot_live', 'search', 0.5);
  settings.FOOTBALL_GRID_RANKED_DAILY_SEARCHES = 0;
  expect(await takeCheck(ranked, 'search', 0.25)).toBe(false);
  expect(query.mock.calls.map(call => call.slice(1))).toEqual([
    [ranked, 'search', 125], [ranked, 'search', 2000], [ranked, 'recall', 5000],
    ['football_grid_unranked', 'search', 125], ['sky_shot_live', 'search', 250],
  ]);
});

import { expect, it, vi } from 'vitest';
import { giveBackCheck, takeCheck, takeCheckOn } from '../../src/modules/open-answers/open-answers.budget.js';

const { query, settings } = vi.hoisted(() => ({
  query: vi.fn(async (..._args: unknown[]) => [{ day: '2030-01-02' }]),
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

it('a check goes back to the day it was taken on, also after midnight', async () => {
  settings.FOOTBALL_GRID_RANKED_DAILY_SEARCHES = 2000;
  const day = await takeCheckOn('football_grid_ranked', 'search', 0.25);
  expect(day).toBe('2030-01-02');
  query.mockClear();
  await giveBackCheck('football_grid_ranked', 'search', day!);
  const [strings, ...values] = query.mock.calls[0]! as [string[], ...unknown[]];
  expect(values).toEqual(['2030-01-02', 'football_grid_ranked', 'search']);
  expect(strings.join('?')).not.toContain('now()');
  // Used up: nothing was taken, so there is nothing to give back.
  query.mockResolvedValueOnce([]);
  expect(await takeCheckOn('football_grid_ranked', 'search', 0.25)).toBeNull();
});

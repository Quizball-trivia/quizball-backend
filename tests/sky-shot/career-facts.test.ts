import { expect, it, vi, afterEach } from 'vitest';
import { config } from '../../src/core/config.js';
import { questionKey } from '../../src/modules/open-answers/career-facts.js';
import { judge } from '../../src/modules/sky-shot/sky-shot.judge.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import type { SkyShotPrompt } from '../../src/modules/sky-shot/sky-shot.rules.js';
const db = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/index.js', () => ({ sql: db }));
const prompt: SkyShotPrompt = { id: 'test', kind: 'footballer', question: { en: 'Name a striker' }, rule: 'Senior team', open: true,
  answers: [{ id: 'a', name: { en: 'Ivo Lumen' }, tier: 3, alt: [] }] };
const original = config.NODE_ENV;
afterEach(() => { config.NODE_ENV = original; db.mockReset(); });
function run(p = prompt, typed = 'Иво Лумен') {
  return judge(p, buildMatcher(p.answers, true), typed, { waitMs: 3000, pool: 'ranked' }, {
    store: { get: async () => null, put: vi.fn(), touch: vi.fn() },
    enabled: () => false, take: vi.fn(), recall: vi.fn(), search: vi.fn(),
  });
}
it('maps a full alias to the same listed answer and tier even with conflicting exclusions', async () => {
  config.NODE_ENV = 'staging';
  db.mockResolvedValue([{ canonical: 'Ivo Lumen', excluded: [questionKey(prompt)] }]);
  expect(await run()).toEqual({ fits: true, answer: 0, name: 'Ivo Lumen', tier: 3 });
});
it('requires the reviewed question revision and a unique identity', async () => {
  config.NODE_ENV = 'staging';
  const f = { canonical: 'Jude Lumen', excluded: [questionKey(prompt)] };
  db.mockResolvedValue([f]);
  expect(await run()).toEqual({ fits: false });
  expect(await run({ ...prompt, rule: 'Youth team' })).toBeNull();
  db.mockResolvedValue([f, f]);
  expect(await run()).toBeNull();
  db.mockRejectedValue(new Error('offline'));
  expect(await run()).toBeNull();
});
it('skips surnames, unrelated questions and a local server', async () => {
  config.NODE_ENV = 'staging';
  await run(prompt, 'Лумен');
  await run({ ...prompt, kind: 'club' });
  config.NODE_ENV = 'local';
  await run();
  expect(db).not.toHaveBeenCalled();
});
it('reads the facts on production as on staging', async () => {
  config.NODE_ENV = 'prod';
  db.mockResolvedValue([{ canonical: 'Ivo Lumen', excluded: [] }]);
  expect(await run()).toEqual({ fits: true, answer: 0, name: 'Ivo Lumen', tier: 3 });
});

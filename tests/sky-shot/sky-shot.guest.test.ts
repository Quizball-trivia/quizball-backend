import { expect, it, vi } from 'vitest';
import '../setup.js';
import { createSkyShotService, type SkyShotDeps } from '../../src/modules/sky-shot/sky-shot.service.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { type SkyShotPrompt, type RunState, KICKS_PER_DAY } from '../../src/modules/sky-shot/sky-shot.rules.js';

const day = '2026-12-22';
const prompts: SkyShotPrompt[] = Array.from({ length: KICKS_PER_DAY }, (_, i) => ({
  id: 'clubs-' + i, kind: 'club', question: { en: 'Name a club' }, rule: 'Any club', open: false,
  answers: [{ id: 'north', name: { en: 'Northfield' }, alt: [], tier: 1 }],
}));

function fixture() {
  let row: Record<string, unknown>;
  const repo = {
    withTx: (fn: (tx: object) => unknown) => fn({}),
    lockDay: async () => 1, runDay: async () => day, lockRun: async () => row,
    insertRun: async (_tx: unknown, data: { ranked: boolean; state: RunState; player: { guestId?: string; userId?: string } }) =>
      (row = { id: 'run', day, guest_id: data.player.guestId, user_id: data.player.userId, ranked: data.ranked,
        content_version: 1, state: data.state, state_version: 0, closed: false }),
    saveState: async (_tx: unknown, _id: string, data: { state: RunState; stateVersion: number }) =>
      (row = { ...row, state: data.state, state_version: data.stateVersion }),
    rankOf: vi.fn(),
  };
  const service = createSkyShotService({
    repo: repo as unknown as SkyShotDeps['repo'],
    content: async () => new Map([day, '2026-12-23'].map((date, index) => [
      date, { day: date, number: 10 + index, contentVersion: 1, prompts, matchers: prompts.map(p => buildMatcher(p.answers, false)) },
    ])),
    contentStale: vi.fn(), now: () => new Date(day + 'T12:00:00Z'), finishedDays: vi.fn(), judgeBudgetMs: () => 0, judge: vi.fn(),
  });
  return { service, repo };
}

it('allows all seven kicks today without ranking guest finishes', async () => {
  const { service, repo } = fixture();
  const guest = { kind: 'guest', guestId: 'guest' } as const;
  let result = await service.start(day, guest);
  for (let i = 0; i < KICKS_PER_DAY; i++) {
    const open = await service.next(guest, result.run.id, result.run.version);
    result = await service.answer(guest, open.run.id, open.run.version, 'Northfield');
  }
  expect(result.state).toMatchObject({ ranked: false, done: true });
  expect(result.state.rank).toBeUndefined();
  expect(repo.rankOf).not.toHaveBeenCalled();
});

it('keeps the live member attempt ranked and future dates unavailable', async () => {
  const { service } = fixture();
  expect((await service.start(day, { kind: 'member', userId: 'member' })).state.ranked).toBe(true);
  await expect(service.start('2026-12-23', { kind: 'guest', guestId: 'guest' })).rejects.toMatchObject({ statusCode: 404 });
});

import { afterEach, expect, it, vi } from 'vitest';
import { draftFree } from '../../src/modules/draft/draft-play.service.js';
import { draftPacks } from '../../src/modules/draft/draft.content.js';
import { draftRepo, type FreeRunRow } from '../../src/modules/draft/draft.repo.js';
import { newRunState } from '../../src/modules/draft/draft.run.js';
import { inventedUniverse } from './draft.fixture.js';

const player = { kind: 'guest', guestId: 'guest' } as const;
function fixture() {
  const row: FreeRunRow = {
    id: 'run', guest_id: player.guestId, user_id: null, kind: 'free', challenge_code: null,
    setup: { release: 'pack', leagueId: 'sol', era: 'all', formation: '4-3-3', variant: 'classic', seed: 'test-12345' },
    state: newRunState(), state_version: 0, done: false, coins_earned: 0, created_at: new Date(),
  };
  const order: string[] = [];
  vi.spyOn(draftRepo, 'withTx').mockImplementation(async fn => {
    order.push('begin');
    try { return await fn({} as never); } finally { order.push('end'); }
  });
  const lock = vi.spyOn(draftRepo, 'lockFreeRun').mockResolvedValue(row);
  const save = vi.spyOn(draftRepo, 'saveFreeRun').mockImplementation(async (_, __, data) =>
    ({ ...row, state: data.state, state_version: data.version }));
  const u = inventedUniverse();
  const ready = vi.spyOn(draftPacks, 'ready').mockReturnValue(u);
  vi.spyOn(draftPacks, 'get').mockImplementation(async () => { order.push('load'); return u; });
  return { row, order, ready, lock, save };
}

afterEach(() => { vi.restoreAllMocks(); });

it('uses a single locked read for a warm spin', async () => {
  const { order, lock, save } = fixture();
  const response = await draftFree.spin(player, 'run', 0);
  expect(response.run.version).toBe(1);
  expect(lock).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
  expect(order).toEqual(['begin', 'end']);
});

it('releases the lock before loading a cold pack and rejects a concurrent move', async () => {
  const { row, order, ready, lock, save } = fixture();
  ready.mockReturnValue(null);
  lock.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, state_version: 1 });
  await expect(draftFree.spin(player, 'run', 0)).rejects.toMatchObject({ code: 'stale_state' });
  expect(order).toEqual(['begin', 'end', 'load', 'begin', 'end']);
  expect(save).not.toHaveBeenCalled();
});

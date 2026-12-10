import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

const create = vi.fn();
vi.mock('../../src/modules/weekend-league/wl-redis.js', () => ({ wlRedisNowMs: async () => Date.parse('2026-12-01T10:00:00Z') }));
vi.mock('../../src/modules/weekend-league/wl-orchestrator.repo.js', () => ({ wlOrchestratorRepo: { createWithInitialEvent: create } }));
vi.mock('../../src/modules/weekend-league/wl-orchestrator.js', () => ({ getWlOrchestratorIo: vi.fn(), wlRunLockedTick: vi.fn() }));

const { wlCreateTestTournament } = await import('../../src/modules/weekend-league/wl-ops.service.js');

describe('WL create-test', () => {
  it('refuses event_date: it keys the weekly host-run show (one per date) and analytics count it as a show night', async () => {
    await expect(wlCreateTestTournament({
      actor: 'test', compressed: { checkin_seconds: 60 },
      config: { event_slug: 'orshabatoba', event_date: '2026-12-07' },
    } as never)).rejects.toThrow(/event_date is reserved/);
    expect(create).not.toHaveBeenCalled();
  });
});

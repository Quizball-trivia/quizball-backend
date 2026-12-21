import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ achievements: vi.fn(), xp: vi.fn(), objectives: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: mocks.warn, error: mocks.error } }));
vi.mock('../../src/modules/achievements/index.js', () => ({ achievementsService: { evaluateForMatch: mocks.achievements } }));
vi.mock('../../src/modules/progression/progression.service.js', () => ({ progressionService: { awardCompletedMatchXp: mocks.xp } }));
vi.mock('../../src/modules/objectives/index.js', () => ({ objectivesService: { evaluateForMatch: mocks.objectives } }));
vi.mock('../../src/core/config.js', () => ({ config: { OBJECTIVES_ENABLED: true } }));
// The job bookkeeping (party_reward_jobs) is covered against a real database in party-reward-reconciler.integration;
// here every claim succeeds so the tests isolate scheduling.
vi.mock('../../src/db/index.js', () => {
  const sql = vi.fn();
  return { sql, withStatementTimeout: (run: (tx: unknown) => unknown) => run(sql) };
});
const claimAlwaysSucceeds = async (strings: TemplateStringsArray) => {
  const text = strings.join('?');
  if (text.includes('gen_random_uuid()')) return [{ attempts: 1, token: 'token', occurred_at: new Date() }];
  return text.includes('RETURNING 1') ? [{}] : [];
};
const { runPartyCompletionWork } = await import('../../src/realtime/party-completion-work.js');
const { sql } = await import('../../src/db/index.js');

describe('Party completion database budget', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(sql).mockImplementation(claimAlwaysSucceeds as never);
    mocks.achievements.mockResolvedValue({});
    mocks.xp.mockResolvedValue(undefined);
    mocks.objectives.mockResolvedValue(undefined);
  });

  it('a failed step skips no other player, objectives, XP or result refresh, and the job is left to retry', async () => {
    mocks.achievements.mockRejectedValueOnce(new Error('achievement unavailable'));
    mocks.xp.mockRejectedValueOnce(new Error('xp unavailable'));
    const refresh = vi.fn(async () => {});
    await runPartyCompletionWork('A', ['u1', 'u2'], refresh);
    expect(mocks.achievements).toHaveBeenCalledTimes(2);
    expect(mocks.objectives).toHaveBeenCalledWith('A', expect.any(Date));
    expect(mocks.xp).toHaveBeenCalledWith('A', expect.any(Date));
    expect(refresh).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ matchId: 'A', failures: [expect.stringContaining('achievements u1'), expect.stringContaining('xp')] }),
      expect.stringContaining('will retry'),
    );
  });

  it('writes match XP after every other reward step, so the reconciler never reads "XP present" for a half-rewarded match', async () => {
    const steps: string[] = [];
    mocks.achievements.mockImplementation(async () => { steps.push('achievements'); });
    mocks.objectives.mockImplementation(async () => { steps.push('objectives'); });
    mocks.xp.mockImplementation(async () => { steps.push('xp'); });
    await runPartyCompletionWork('A', ['u1', 'u2'], async () => { steps.push('refresh'); });
    expect(steps).toEqual(['achievements', 'achievements', 'objectives', 'xp', 'refresh']);
  });

  it('P2 (round 2): a backlog of 50 completed matches (3 s of reward work each) rewards all 50, none expire', async () => {
    vi.useFakeTimers();
    try {
      const rewarded = new Set<string>();
      mocks.achievements.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 3_000)));
      mocks.xp.mockImplementation(async (matchId: string) => { rewarded.add(matchId); });
      const jobs = Array.from({ length: 50 }, (_, i) => runPartyCompletionWork(`B${i}`, ['u1'], async () => {}).catch(() => {}));
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await Promise.all(jobs);
      expect(rewarded.size).toBe(50);
    } finally { vi.useRealTimers(); }
  });
});

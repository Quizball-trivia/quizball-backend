import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/harness/harness.evidence.js', () => ({ inbox: async () => undefined }));
vi.mock('../../src/modules/harness/harness.maker-costs.js', () => ({ makerCosts: { sample: async () => undefined, runDue: async () => undefined } }));

const looked = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => []), withStatementTimeout: vi.fn(async () => undefined) }));
vi.mock('../../src/modules/harness/harness.home-checks.js', () => ({ homeChecks: { runDue: looked } }));
vi.mock('../../src/modules/harness/harness.home-days.js', () => ({ homeDays: { runDue: async () => null } }));
const ordered = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../src/modules/harness/harness.refill.js', () => ({ refill: { runDue: ordered } }));
// What goes before it in the round fails: it is reached all the same.
const fails = vi.hoisted(() => async () => { throw new Error('away'); });
vi.mock('../../src/modules/harness/harness.closest-wins.js', () => ({ closestWins: { runDue: fails } }));
vi.mock('../../src/modules/harness/harness.duel-days.js', () => ({ duelDays: { runDue: fails } }));
vi.mock('../../src/modules/harness/harness.room-days.js', () => ({ roomDays: { runDue: fails } }));
vi.mock('../../src/modules/harness/harness.treble-men.js', () => ({ trebleMen: { runDue: fails } }));
vi.mock('../../src/modules/harness/harness.daily-types.js', () => ({ dailyTypes: { tidy: fails, moveOn: fails } }));
vi.mock('../../src/modules/harness/harness.goal-boards.js', () => ({ goalBoards: { tidy: fails, moveOn: fails } }));
vi.mock('../../src/modules/harness/harness.labels.js', () => ({ labels: { runDue: fails } }));
vi.mock('../../src/modules/harness/harness.player-reports.js', () => ({ playerReports: { tidy: fails } }));
vi.mock('../../src/modules/harness/harness.kick-off-copies.js', () => ({ kickOffCopies: { runDue: fails } }));
const { config } = await import('../../src/core/config.js');
const { startReportsLoop, stopReportsLoop } = await import('../../src/modules/harness/harness.reports.js');

describe('the half-hour round of HQ', () => {
  const env = config.NODE_ENV;
  afterEach(() => { stopReportsLoop(); vi.useRealTimers(); (config as { NODE_ENV: string }).NODE_ENV = env; });

  it('looks which questions of the countries are ready, at its start and at every round, also while HQ is paused', async () => {
    (config as { NODE_ENV: string }).NODE_ENV = 'prod';
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] });
    startReportsLoop();
    expect(looked).not.toHaveBeenCalled();
    const settle = async (times: number) => { for (let i = 0; i < 400 && looked.mock.calls.length < times; i += 1) await new Promise((r) => setImmediate(r)); };
    vi.advanceTimersByTime(5 * 60_000 + 1);
    await settle(1);
    expect(looked).toHaveBeenCalledTimes(1);
    await new Promise((r) => setImmediate(r));
    vi.advanceTimersByTime(30 * 60_000);
    await settle(2);
    expect(looked).toHaveBeenCalledTimes(2);
    // Paused, HQ orders nothing by itself.
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    expect(ordered).not.toHaveBeenCalled();
  });
});

import { afterEach, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/harness/harness.maker-costs.js', () => ({ makerCosts: { sample: async () => undefined, runDue: async () => undefined } }));

const seen = vi.hoisted(() => ({ rounds: [] as Array<{ name: string; whole: boolean; ran: Array<[string, boolean]> }>, db: 'paused' as 'broken' | 'paused' }));
vi.mock('../../src/db/index.js', () => ({ sql: async () => { if (seen.db === 'broken') throw new Error('invented'); return [{ paused: true }]; } }));
vi.mock('../../src/core/config.js', async (load) => { const real = await load<{ config: object }>(); return { ...real, config: { ...real.config, NODE_ENV: 'prod' } }; });
vi.mock('../../src/modules/harness/harness.kick-off-copies.js', () => ({ kickOffCopies: { runDue: async () => undefined } }));
vi.mock('../../src/modules/harness/harness.rounds.js', async (load) => {
  const real = await load<typeof import('../../src/modules/harness/harness.rounds.js')>();
  class Round extends real.Round {
    override async over(): Promise<void> {
      const { name, whole, ran } = this as unknown as { name: string; whole: boolean; ran: Map<string, { ok: boolean }> };
      seen.rounds.push({ name, whole, ran: [...ran].map(([what, r]) => [what, r.ok]) });
    }
  }
  return { ...real, Round };
});
const { startReportsLoop, stopReportsLoop } = await import('../../src/modules/harness/harness.reports.js');
const { ROUNDS } = await import('../../src/modules/harness/harness.rounds.js');

afterEach(() => { stopReportsLoop(); vi.useRealTimers(); });

it('remembers what stopped a whole round, not only what stopped one step of it, and that it went well again', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  startReportsLoop();
  seen.db = 'broken';
  const next = async () => { const n = seen.rounds.length; await vi.advanceTimersByTimeAsync(3 * 60_000); await vi.waitFor(() => expect(seen.rounds.length).toBeGreaterThan(n)); return seen.rounds[n]!; };
  const copies = ['Kick Off copies not held against the question bank', true];
  expect(await next()).toEqual({ name: ROUNDS.quick, whole: false, ran: [['Account availability not recorded', true], copies, ['Makers did not move on', false]] });
  seen.db = 'paused';
  expect(await next()).toMatchObject({ whole: false, ran: [['Account availability not recorded', true], copies, ['Makers did not move on', true]] });
});

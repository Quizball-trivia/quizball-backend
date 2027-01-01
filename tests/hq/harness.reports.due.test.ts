import { expect, it, vi } from 'vitest';
import '../setup.js';

// Every report is owed, and the numbers they need cannot be read.
const tx = vi.hoisted(() => async (words: TemplateStringsArray) => (words.join('').includes('FROM harness.agents') ? [{ status: 'paused' }] : []));
vi.mock('../../src/db/index.js', () => ({ sql: Object.assign(vi.fn(tx), { begin: (work: (t: unknown) => unknown) => work(tx) }), withStatementTimeout: vi.fn() }));
const numbers = vi.hoisted(() => vi.fn(async (): Promise<object> => { throw new Error('zorq'); }));
vi.mock('../../src/modules/hq/hq.analytics.service.js', () => ({ hqAnalyticsService: { analytics: numbers } }));
vi.mock('../../src/modules/harness/harness.games.js', () => ({ gamesHub: { overview: async () => ({ games: [] }) } }));
const { REPORT_AGENTS, reports } = await import('../../src/modules/harness/harness.reports.js');

it('a round in which no report can be started says so, after each had its turn; a paused agent is no failure', async () => {
  await expect(reports.runDue()).rejects.toThrow('zorq');
  expect(numbers).toHaveBeenCalledTimes(REPORT_AGENTS.filter((a) => a.every).length);
  numbers.mockResolvedValue({});
  await expect(reports.runDue()).resolves.toEqual([]);
});

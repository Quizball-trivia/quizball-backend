import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const state = vi.hoisted(() => ({
  makers: [] as Array<Record<string, unknown>>,
  policies: new Map<string, boolean>(),
}));

vi.mock('../../src/db/index.js', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = strings.join(' ');
    if (q.includes('SELECT * FROM harness.makers')) return Promise.resolve(state.makers);
    if (q.includes('FROM harness.policies WHERE key = ANY')) {
      const keys = (values[0] as string[]) ?? [];
      return Promise.resolve(keys.filter((k) => state.policies.has(k)).map((key) => ({ key, on: state.policies.get(key) === true })));
    }
    if (q.includes('UPDATE harness.makers SET run_asked_at = NULL')) {
      const ids = (values[0] as string[]) ?? [];
      return Promise.resolve(ids.map((id) => ({ id })));
    }
    return Promise.resolve([]);
  },
}));

const { makersService } = await import('../../src/modules/harness/harness.makers.js');

describe('makersService.sync type-switch gating (train-3 blocker)', () => {
  beforeEach(() => {
    state.makers = [];
    state.policies.clear();
  });

  it('denies missing-xi-prod and pass-chain-puzzles-prod while their type policies are OFF or absent, even with no maker row or on_switch=true', async () => {
    const res = await makersService.sync('facts', { ask: ['missing-xi-prod', 'pass-chain-puzzles-prod', 'pass-chain-prod'], reports: [], take: false });
    expect(res.makers).toEqual([
      { id: 'missing-xi-prod', on: false, run: false },
      { id: 'pass-chain-puzzles-prod', on: false, run: false },
      { id: 'pass-chain-prod', on: true, run: false },
    ]);

    // Even with explicit on_switch=true and a pending run_asked_at, take=true refuses to run while type switch is false.
    const now = new Date('2026-12-29T12:00:00Z');
    state.makers = [
      { id: 'missing-xi-prod', on_switch: true, run_asked_at: new Date('2026-12-29T11:59:00Z'), connected_at: now, seen_at: null, started_at: null, finished_at: null },
      { id: 'pass-chain-puzzles-prod', on_switch: true, run_asked_at: new Date('2026-12-29T11:59:00Z'), connected_at: now, seen_at: null, started_at: null, finished_at: null },
    ];
    state.policies.set('types.missing_xi', false);
    state.policies.set('types.pass_chain', false);
    const blocked = await makersService.sync('facts', { ask: ['missing-xi-prod', 'pass-chain-puzzles-prod'], reports: [], take: true }, now);
    expect(blocked.makers).toEqual([
      { id: 'missing-xi-prod', on: false, run: false },
      { id: 'pass-chain-puzzles-prod', on: false, run: false },
    ]);

    // Turning types.missing_xi ON allows only missing-xi-prod (respecting on_switch too).
    state.policies.set('types.missing_xi', true);
    const half = await makersService.sync('facts', { ask: ['missing-xi-prod', 'pass-chain-puzzles-prod'], reports: [], take: true }, now);
    expect(half.makers).toEqual([
      { id: 'missing-xi-prod', on: true, run: true },
      { id: 'pass-chain-puzzles-prod', on: false, run: false },
    ]);

    // If the maker's own switch is OFF, types.missing_xi=true still stays OFF.
    state.makers[0]!.on_switch = false;
    const ownOff = await makersService.sync('facts', { ask: ['missing-xi-prod'], reports: [], take: true }, now);
    expect(ownOff.makers).toEqual([{ id: 'missing-xi-prod', on: false, run: false }]);
  });
});

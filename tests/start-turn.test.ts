import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import './setup.js';
import { logger } from '../src/core/logger.js';
import { everythingLoaded, READINESS_CAP_MS, readinessState, registerBackgroundLoad, registerReadinessGate, resetReadinessGates } from '../src/core/readiness.js';
import { settledIn } from '../src/core/sweep-interval.js';
import { takeStartTurn, TURN_HELD_MS, TURN_TTL_MS, TURN_WAIT_MS, type TurnStore } from '../src/core/start-turn.js';

/** One turn as Redis holds it: it runs out by itself. */
function shared() {
  let held: { token: string; until: number } | null = null;
  const owner = () => (held && held.until > Date.now() ? held.token : null);
  const store = (): TurnStore & { closed: boolean } => ({
    closed: false,
    async take(token, ttlMs) { if (owner()) return false; held = { token, until: Date.now() + ttlMs }; return true; },
    async keep(token, ttlMs) { if (owner() !== token) return false; held!.until = Date.now() + ttlMs; return true; },
    async giveBack(token) { if (owner() === token) held = null; },
    async close() { this.closed = true; },
  });
  return { store, owner };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); vi.spyOn(logger, 'info').mockImplementation(() => undefined); vi.spyOn(logger, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetReadinessGates(); });

it('the second server begins once the first has loaded, not before', async () => {
  const turn = shared();
  let firstLoaded = false;
  const first = turn.store();
  await takeStartTurn(async () => first, () => firstLoaded);
  let secondBegan = false;
  void takeStartTurn(async () => turn.store(), () => true).then(() => { secondBegan = true; });
  await vi.advanceTimersByTimeAsync(TURN_TTL_MS * 2);
  expect(secondBegan).toBe(false);
  firstLoaded = true;
  await vi.advanceTimersByTimeAsync(3_000);
  expect([secondBegan, first.closed]).toEqual([true, true]);
});

it('waits no longer than its limit for a server that takes very long, and leaves that one its turn', async () => {
  const turn = shared();
  await takeStartTurn(async () => turn.store(), () => false);
  const owner = turn.owner();
  let began = false;
  void takeStartTurn(async () => turn.store(), () => true).then(() => { began = true; });
  await vi.advanceTimersByTimeAsync(TURN_WAIT_MS - 2_000);
  expect(began).toBe(false);
  await vi.advanceTimersByTimeAsync(4_000);
  expect([began, turn.owner()]).toEqual([true, owner]);
  await vi.advanceTimersByTimeAsync(TURN_HELD_MS);
  expect(turn.owner()).toBeNull();
});

it('a server that dies while loading holds nobody up for long', async () => {
  const turn = shared();
  await turn.store().take('dead', TURN_TTL_MS);
  let began = false;
  void takeStartTurn(async () => turn.store(), () => true).then(() => { began = true; });
  await vi.advanceTimersByTimeAsync(TURN_TTL_MS + 2_000);
  expect(began).toBe(true);
});

it('starts at once without Redis, and soon when Redis stops answering', async () => {
  await takeStartTurn(async () => { throw new Error('down'); }, () => true);
  const silent: TurnStore = { take: () => new Promise(() => undefined), keep: async () => true, giveBack: async () => undefined, close: vi.fn(async () => undefined) };
  let began = false;
  void takeStartTurn(async () => silent, () => true).then(() => { began = true; });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(began).toBe(true);
  expect(silent.close).toHaveBeenCalled();
});

it('nothing counts as loaded before the server has named what it loads', () => {
  expect(everythingLoaded()).toBe(false);
  let ready = false;
  registerReadinessGate('lists', () => true);
  expect(everythingLoaded()).toBe(false);
  registerReadinessGate('boot', () => ready);
  expect(everythingLoaded()).toBe(false);
  ready = true;
  expect(everythingLoaded()).toBe(true);
});

it('the wait leaves a slow server most of its time to load', () => {
  expect(TURN_WAIT_MS).toBeLessThanOrEqual(READINESS_CAP_MS / 4);
  for (let i = 0; i < 50; i += 1) {
    const at = settledIn(20, 40);
    expect(at).toBeGreaterThanOrEqual(20 * 60_000);
    expect(at).toBeLessThan(40 * 60_000);
  }
});

it('a clock set back lengthens nothing, and the connection closes even when Redis refuses to end the turn', async () => {
  const turn = shared();
  const first = turn.store();
  first.giveBack = async () => { throw new Error('refused'); };
  await takeStartTurn(async () => first, () => true);
  vi.setSystemTime(Date.now() - 3_600_000);
  let began = false;
  void takeStartTurn(async () => ({ ...turn.store(), take: async () => false }), () => true).then(() => { began = true; });
  await vi.advanceTimersByTimeAsync(TURN_WAIT_MS + 2_000);
  expect([began, first.closed]).toEqual([true, true]);
});

it('a list players need not wait for still keeps the next server waiting', () => {
  resetReadinessGates();
  let names = false;
  registerReadinessGate('boot', () => true);
  registerBackgroundLoad('names', () => names);
  expect([readinessState(0).ready, everythingLoaded()]).toEqual([true, false]);
  names = true;
  expect(everythingLoaded()).toBe(true);
  resetReadinessGates();
});

import { afterEach, expect, it, vi } from 'vitest';
import { startSweepInterval } from '../../src/core/sweep-interval.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('spreads the first polls, keeps the interval and cancels before or after the first poll', () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.8);
  const a = vi.fn(), b = vi.fn(), cancelled = vi.fn();
  const stopA = startSweepInterval(a, 10_000);
  const stopB = startSweepInterval(b, 10_000);
  startSweepInterval(cancelled, 10_000)();
  vi.advanceTimersByTime(5_000);
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).not.toHaveBeenCalled();
  vi.advanceTimersByTime(4_000);
  expect(b).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5_999);
  expect(a).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(a).toHaveBeenCalledTimes(2);
  stopA();
  stopB();
  vi.advanceTimersByTime(30_000);
  expect(a).toHaveBeenCalledTimes(2);
  expect(b).toHaveBeenCalledTimes(1);
  expect(cancelled).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

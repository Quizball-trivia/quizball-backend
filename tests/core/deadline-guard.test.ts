import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeadlineGuard } from '../../src/core/deadline-guard.js';

function hanging() {
  let settle: () => void = () => undefined;
  const promise = new Promise<string>((resolve) => { settle = () => resolve('late'); });
  return { promise, settle };
}

afterEach(() => { vi.useRealTimers(); });

describe('createDeadlineGuard', () => {
  it('two overlapping runs of one key both abandoned: the key stays refused until the older one settles too', async () => {
    vi.useFakeTimers();
    const guard = createDeadlineGuard((key) => new Error(`timeout:${key}`));
    const older = hanging();
    const newer = hanging();
    const start = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    // Both start before either deadline (the keeper and a suggestion refresh asking at once).
    const a = guard.run('room pairs', 1_000, start);
    await vi.advanceTimersByTimeAsync(500);
    const b = guard.run('room pairs', 1_000, start);
    const failedA = expect(a).rejects.toThrow('timeout:room pairs');
    const failedB = expect(b).rejects.toThrow('timeout:room pairs');
    await vi.advanceTimersByTimeAsync(1_000);
    await failedA;
    await failedB;
    // The newer one settles first: the older still holds its connection, so nothing new starts.
    newer.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(guard.stuck('room pairs')).toBe(true);
    await expect(guard.run('room pairs', 1_000, start)).rejects.toThrow('timeout:room pairs');
    expect(start).toHaveBeenCalledTimes(2);
    // Every abandoned run has settled: the key runs again.
    older.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(guard.stuck('room pairs')).toBe(false);
    await expect(guard.run('room pairs', 1_000, async () => 'fresh')).resolves.toBe('fresh');
  });

  it('our own processor work does not count, and the deadline starts afresh after it', async () => {
    vi.useFakeTimers();
    const guard = createDeadlineGuard((key) => new Error(`timeout:${key}`));
    const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
    const slow = guard.run('list', 1_000, async (offTheClock) => {
      await wait(900);
      await offTheClock(() => wait(50_000));
      await wait(900);
      return 'built';
    });
    await vi.advanceTimersByTimeAsync(51_800);
    await expect(slow).resolves.toBe('built');

    const stuckAfter = guard.run('list', 1_000, async (offTheClock) => {
      await offTheClock(() => wait(5_000));
      return hanging().promise;
    });
    const failed = expect(stuckAfter).rejects.toThrow('timeout:list');
    await vi.advanceTimersByTimeAsync(6_000);
    await failed;
  });

  it('a run given up hands its result over when it finishes after all', async () => {
    vi.useFakeTimers();
    const guard = createDeadlineGuard((key) => new Error(`timeout:${key}`));
    const work = hanging();
    const late = vi.fn();
    const failed = expect(guard.run('list', 1_000, () => work.promise, late)).rejects.toThrow('timeout:list');
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;
    expect(late).not.toHaveBeenCalled();
    work.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(late.mock.calls).toEqual([['late']]);
    expect(guard.stuck('list')).toBe(false);
  });

  it('a run that answers in time passes through and leaves no timer or stuck key', async () => {
    vi.useFakeTimers();
    const guard = createDeadlineGuard((key) => new Error(key));
    await expect(guard.run('k', 1_000, async () => 5)).resolves.toBe(5);
    expect(vi.getTimerCount()).toBe(0);
    expect(guard.stuck('k')).toBe(false);
  });
});

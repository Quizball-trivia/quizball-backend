import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { logger } from '../src/core/logger.js';
import { BOOT_RETRY_MS, READINESS_CAP_MS, untilLoaded, readinessState, registerWarmup, resetReadinessGates } from '../src/core/readiness.js';

afterEach(() => { resetReadinessGates(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('keeps traffic on the previous deploy until all first attempts settle, within one cap', async () => {
  let complete!: () => void;
  registerWarmup('archive', new Promise<void>((resolve) => { complete = resolve; }));
  registerWarmup('other', Promise.reject(new Error('unavailable')));
  expect(readinessState(1).waiting).toEqual(['archive', 'other']);
  await Promise.resolve();
  expect(readinessState(2)).toEqual({ ready: false, waiting: ['archive'] });
  expect(readinessState(65_000).ready).toBe(false);
  expect(readinessState(READINESS_CAP_MS).ready).toBe(true);
  complete();
  await Promise.resolve();
  expect(readinessState(3).ready).toBe(true);
});

it('waits for a list that failed to load at first, and asks for it again', async () => {
  vi.useFakeTimers();
  vi.spyOn(process, 'uptime').mockReturnValue(20);
  const load = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  registerWarmup('footballers', untilLoaded(load));
  await vi.advanceTimersByTimeAsync(BOOT_RETRY_MS - 1);
  expect(readinessState(20_000)).toEqual({ ready: false, waiting: ['footballers'] });
  await vi.advanceTimersByTimeAsync(1);
  expect(readinessState(25_000).ready).toBe(true);
  expect(load).toHaveBeenCalledTimes(2);
});

it('a list that keeps failing past the cap stays reported as missing, and is still asked for', async () => {
  vi.useFakeTimers();
  const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  const started = Date.now();
  vi.spyOn(process, 'uptime').mockImplementation(() => (Date.now() - started) / 1000);
  const load = vi.fn().mockResolvedValue(false);
  registerWarmup('footballers', untilLoaded(load));
  await vi.advanceTimersByTimeAsync(READINESS_CAP_MS);
  expect(readinessState(READINESS_CAP_MS - 1).waiting).toEqual(['footballers']);
  expect(readinessState(READINESS_CAP_MS).ready).toBe(true);
  expect(error).toHaveBeenCalledTimes(1);
  const tries = load.mock.calls.length;
  load.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(load.mock.calls.length).toBe(tries + 1);
  expect(readinessState(1).waiting).toEqual([]);
});

it('says so once when a replica opens without its content', () => {
  const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  registerWarmup('footballers', new Promise<void>(() => undefined));
  expect(readinessState(READINESS_CAP_MS).ready).toBe(true);
  expect(readinessState(READINESS_CAP_MS + 1).ready).toBe(true);
  expect(error).toHaveBeenCalledTimes(1);
  expect(error.mock.calls[0]![0]).toMatchObject({ waiting: ['footballers'] });
});

it('the platform gives a new replica more time than the replica gives itself', () => {
  const { deploy } = JSON.parse(readFileSync('railway.json', 'utf8')) as { deploy: { healthcheckTimeout: number } };
  expect(deploy.healthcheckTimeout * 1000).toBeGreaterThanOrEqual(READINESS_CAP_MS + 90_000);
});

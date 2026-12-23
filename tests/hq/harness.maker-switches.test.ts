import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../setup.js';

const written = vi.hoisted(() => [] as string[]);
vi.mock('../../src/db/index.js', () => ({
  sql: (text: TemplateStringsArray, ...values: unknown[]) => {
    const said = values.find((v) => v === 'ok' || v === 'failed');
    if (text.join('').includes('INTO harness.maker_runs')) written.push(String(said));
    return Promise.resolve([]);
  },
}));
const { makerWorked } = await import('../../src/modules/harness/harness.maker-switches.js');

beforeEach(() => { vi.useFakeTimers(); written.length = 0; });
afterEach(() => { vi.useRealTimers(); });
const call = async (id: string, result: 'ok' | 'failed') => { makerWorked(id, result, ''); await vi.advanceTimersByTimeAsync(5_000); };

it('does not call one slow answer among many a failure, nor writes each one down', async () => {
  for (let i = 0; i < 720; i++) await call('busy', i % 50 === 49 ? 'failed' : 'ok');
  // An hour of an answer every five seconds.
  expect(new Set(written)).toEqual(new Set(['ok']));
  expect(written.length).toBeLessThanOrEqual(7);
});

it('says so within a minute when nothing works, and when it works again', async () => {
  for (let i = 0; i < 20; i++) await call('broken', 'ok');
  for (let i = 0; i < 6; i++) await call('broken', 'failed');
  expect(written.at(-1)).toBe('failed');
  for (let i = 0; i < 14; i++) await call('broken', 'ok');
  expect(written.at(-1)).toBe('ok');
});

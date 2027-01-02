import { describe, expect, it } from 'vitest';
import '../setup.js';
import { checkSeatAlarm, noStepAlarm, readCheckSeat } from '../../src/modules/harness/harness.typed-alarms.js';

const NOW = new Date('2030-01-02T10:00:00Z');
const ge = (at: Date | string) => new Date(at).toISOString().slice(0, 16);
const windows = (five: number | null, week: number, resets = '2030-01-02T12:00:00Z') => ({ five_hour: { utilization: five, resets_at: resets }, seven_day: { utilization: week, resets_at: '2030-01-08T00:00:00Z' } });

describe('alarms about what players type', () => {
  it('says how many refused right answers nobody works on, and since when', () => {
    const since = new Date('2030-01-01T00:00:00Z');
    // The old pile alone raises nothing.
    expect(noStepAlarm({ fresh: 0, oldest: null, pile: 1200 }, ge)).toEqual([]);
    expect(noStepAlarm({ fresh: 1, oldest: since, pile: 0 }, ge)[0]!.text).toBe('Answers players typed: 1 new right answer is still refused and nobody works on it, the oldest since 2030-01-01T00:00');
    expect(noStepAlarm({ fresh: 12, oldest: since, pile: 1200 }, ge)).toMatchObject([{ key: 'no-step:refused-answers', level: 'orange',
      text: 'Answers players typed: 12 new right answers are still refused and nobody works on them, the oldest since 2030-01-01T00:00. Besides, 1,200 old ones from before 1 January 2027 are left' }]);
  });

  it('warns before the account of the live check is full, without its name', () => {
    expect(checkSeatAlarm(null, NOW, ge)).toEqual([]);
    expect(checkSeatAlarm(windows(0.79, 0.3), NOW, ge)).toEqual([]);
    expect(checkSeatAlarm(windows(null, 0.3), NOW, ge)).toEqual([]);
    // A reading from before the reset says nothing any more.
    expect(checkSeatAlarm(windows(0.99, 0.3, '2030-01-02T09:00:00Z'), NOW, ge)).toEqual([]);
    const [alarm] = checkSeatAlarm(windows(0.8, 0.85), NOW, ge);
    expect(alarm).toMatchObject({ key: 'seat:live-check', level: 'orange' });
    expect(alarm!.text).toBe('Live answer check: its account has used 80% of its 5 hours (new 2030-01-02T12:00) and 85% of its week (new 2030-01-08T00:00). When it is full, right answers that are not on a list do not count');
    expect(alarm!.plain).toBe(alarm!.text);
  });

  it('an account nobody knows yet is not an account with room', async () => {
    const rows = (found: unknown[]) => (async () => found) as never;
    await expect(readCheckSeat(rows([]), null)).rejects.toThrow(/not known/);
    await expect(readCheckSeat(rows([]), 'moss-1')).rejects.toThrow(/not known/);
    expect(await readCheckSeat(rows([{ windows: null }]), 'moss-1')).toEqual({});
  });
});

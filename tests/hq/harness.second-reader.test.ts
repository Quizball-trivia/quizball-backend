import { describe, expect, it } from 'vitest';
import '../setup.js';
import { isSetAside, waitingState } from '../../src/modules/harness/harness.second-reader.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const hours = (n: number) => new Date(NOW - n * 3_600_000);
const stock = [
  { category_id: 'full', views_30d: '9000', pool: '90' },
  { category_id: 'thin', views_30d: '9001', pool: '90' },
];

describe('waiting for the second reader', () => {
  it('counts every category and takes the oldest', () => {
    expect(waitingState([], stock, 100, NOW)).toEqual({ waiting: 0, since: null, late: false, short: [], red: false });
    expect(waitingState([{ category_id: 'full', n: 2, since: hours(5) }, { category_id: null, n: 1, since: hours(7) }], stock, 100, NOW)).toEqual({
      waiting: 3, since: hours(7), late: false, short: [], red: false,
    });
  });
  it('is red after 48 hours, and at once where less than 30 days of questions are left', () => {
    expect(waitingState([{ category_id: 'full', n: 1, since: hours(47.9) }], stock, 100, NOW).red).toBe(false);
    expect(waitingState([{ category_id: 'full', n: 1, since: hours(48) }], stock, 100, NOW)).toMatchObject({ red: true, late: true, short: [] });
    expect(waitingState([{ category_id: 'thin', n: 1, since: hours(1) }], stock, 100, NOW)).toMatchObject({ red: true, late: false, short: ['thin'] });
  });
  it('lets a person use only what the second reader set aside', () => {
    expect(isSetAside('rejected', [{ code: 'second-reader', problem: 'ka: another year' }])).toBe(true);
    expect([isSetAside('rejected', [{ field: 'answer', problem: 'wrong' }]), isSetAside('escalated', [{ code: 'second-reader' }]), isSetAside('rejected', null), isSetAside('rejected', [])]).toEqual([false, false, false, false]);
  });
});

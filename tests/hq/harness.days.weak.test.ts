import { describe, expect, it } from 'vitest';
import '../setup.js';

const { weakSaid } = await import('../../src/modules/harness/harness.days.weak.js');

describe('the line about weak days', () => {
  it('counts each day of the next 30 once, by game', () => {
    const days = [{ game: 'moon', day: '2099-03-10' }, { game: 'moon', day: '2099-03-10' }, { game: 'moon', day: '2099-04-08' }, { game: 'sun', day: '2099-03-12' }, { game: 'sun', day: '2099-04-09' }, { game: 'sun', day: '2099-03-09' }];
    expect(weakSaid(days, '2099-03-10', (g) => g.toUpperCase())).toBe('Weak days in the next 30 days: 3 (MOON 2, SUN 1)');
    expect(weakSaid([], '2099-03-10', (g) => g)).toBeNull();
  });
});

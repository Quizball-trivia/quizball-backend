import { describe, expect, it } from 'vitest';
import { orshabatobaEpisode, orshabatobaEpisodeDate, orshabatobaNextDate } from '../../src/modules/weekend-league/orshabatoba-history.js';

const ms = (iso: string) => Date.parse(iso);

describe('orshabatobaNextDate', () => {
  it('moves to next Monday once tonight\'s show has finished', () => {
    expect(orshabatobaNextDate(ms('2026-11-23T23:30:00+04:00'), new Set(['2026-11-23']))).toBe('2026-11-30');
  });

  it('stays on this week\'s Monday while its show is still open (not started yet), like the orchestrator', () => {
    expect(orshabatobaNextDate(ms('2026-11-24T10:00:00+04:00'), new Set())).toBe('2026-11-23');
  });
});

describe('orshabatobaEpisode', () => {
  it('numbers Mondays from 301 on 2026-11-23, one per week, both ways', () => {
    expect(orshabatobaEpisode('2026-11-23')).toBe(301);
    expect(orshabatobaEpisode('2026-11-30')).toBe(302);
    expect(orshabatobaEpisode('2027-01-04')).toBe(307);
    expect(orshabatobaEpisodeDate(307)).toBe('2027-01-04');
  });
});

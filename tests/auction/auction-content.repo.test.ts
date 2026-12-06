import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

type SqlFragment = {
  text: string;
  values: unknown[];
};

const dbMocks = vi.hoisted(() => {
  const queryCalls: SqlFragment[] = [];
  const results: unknown[][] = [];

  function renderValue(value: unknown): string {
    if (value && typeof value === 'object' && 'text' in value) {
      return (value as SqlFragment).text;
    }
    if (value && typeof value === 'object' && '__array' in value) {
      return 'ARRAY_PARAM';
    }
    if (value && typeof value === 'object' && '__rows' in value) {
      return `ROWS(${JSON.stringify((value as { __rows: unknown[] }).__rows)})`;
    }
    return '$param';
  }

  const sql = Object.assign(
    vi.fn((strings: TemplateStringsArray | unknown[], ...values: unknown[]) => {
      // sql(rows) helper form (bulk INSERT values) — not a tagged template.
      if (!Array.isArray((strings as TemplateStringsArray).raw)) {
        return { __rows: strings as unknown[] };
      }
      const text = (strings as TemplateStringsArray).reduce((acc, part, index) => (
        acc + part + (index < values.length ? renderValue(values[index]) : '')
      ), '');
      const fragment = { text, values };

      if (/^\s*SELECT\b/i.test(text) || /^\s*INSERT\b/i.test(text)) {
        queryCalls.push(fragment);
        return Promise.resolve(results.shift() ?? []);
      }

      return fragment;
    }),
    {
      array: (values: unknown[]) => ({ __array: values }),
    }
  );

  return { queryCalls, results, sql };
});

vi.mock('../../src/db/index.js', () => ({
  sql: dbMocks.sql,
}));

import { auctionContentRepo } from '../../src/modules/auction/auction-content.repo.js';

describe('auctionContentRepo', () => {
  beforeEach(() => {
    dbMocks.queryCalls.length = 0;
    dbMocks.results.length = 0;
    vi.clearAllMocks();
  });

  it('skips the recently-seen query entirely when there are no human users', async () => {
    await expect(auctionContentRepo.getRecentlySeenFootballPlayerIds([], 14)).resolves.toEqual([]);
    expect(dbMocks.queryCalls).toHaveLength(0);
  });

  it('records a seen card for every human participant and bumps seen_at on repeat', async () => {
    dbMocks.results.push([]);

    await auctionContentRepo.recordSeenClueCards(
      ['55555555-5555-5555-5555-555555555555', '66666666-6666-6666-6666-666666666666'],
      ['33333333-3333-3333-3333-333333333333']
    );

    const query = dbMocks.queryCalls[0].text;
    expect(query).toContain('INSERT INTO auction_seen_cards');
    expect(query).toContain('ON CONFLICT (user_id, clue_card_id) DO UPDATE SET seen_at = NOW()');
    // One row per (user, card) pair — both humans get their own history entry.
    expect(query).toContain('"user_id":"55555555-5555-5555-5555-555555555555"');
    expect(query).toContain('"user_id":"66666666-6666-6666-6666-666666666666"');
    expect(query).toContain('"clue_card_id":"33333333-3333-3333-3333-333333333333"');
  });

  it('writes nothing when there are no humans or no cards to record', async () => {
    await auctionContentRepo.recordSeenClueCards([], ['33333333-3333-3333-3333-333333333333']);
    await auctionContentRepo.recordSeenClueCards(['55555555-5555-5555-5555-555555555555'], []);

    expect(dbMocks.queryCalls).toHaveLength(0);
  });

  it('returns null when no valuation carries the opening price (view estimate)', async () => {
    dbMocks.results.push([]);

    await expect(auctionContentRepo.getStartingPriceValuationDate('c', 'p', 1)).resolves.toBeNull();
  });
});

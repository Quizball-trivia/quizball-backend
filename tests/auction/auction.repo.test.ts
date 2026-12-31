import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

type SqlFragment = {
  text: string;
  values: unknown[];
};

const dbMocks = vi.hoisted(() => {
  const taggedCalls: SqlFragment[] = [];
  const unsafeCalls: { query: string; params: unknown[] }[] = [];
  const taggedResults: unknown[][] = [];
  const unsafeResults: unknown[][] = [];
  /** What the look at the clues' words finds, before and after a change. */
  const clueReads: unknown[][] = [];

  function renderValue(value: unknown): string {
    if (value && typeof value === 'object' && 'text' in value) {
      return (value as SqlFragment).text;
    }
    return '$param';
  }

  const unsafe = vi.fn((query: string, params: unknown[] = []) => {
    unsafeCalls.push({ query, params });
    return Promise.resolve(unsafeResults.shift() ?? []);
  });

  const begin = vi.fn(async (fn: (tx: { unsafe: (query: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
    fn({ unsafe: (query, params) => (query.includes('FOR UPDATE OF c') ? Promise.resolve(clueReads.shift() ?? []) : unsafe(query, params)) })
  );

  const sql = Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce(
        (acc, part, index) => acc + part + (index < values.length ? renderValue(values[index]) : ''),
        ''
      );
      const fragment = { text, values };

      // SELECT / UPDATE ... RETURNING are awaited queries; bare fragments
      // (filters, cardSelect) are returned for interpolation.
      if (/^\s*(SELECT|UPDATE)\b/i.test(text)) {
        taggedCalls.push(fragment);
        return Promise.resolve(taggedResults.shift() ?? []);
      }

      return fragment;
    }),
    {
      begin,
      unsafe,
      array: (values: unknown[]) => values,
    }
  );

  return { taggedCalls, unsafeCalls, taggedResults, unsafeResults, clueReads, begin, unsafe, sql };
});

vi.mock('../../src/db/index.js', () => ({
  sql: dbMocks.sql,
}));

import { auctionRepo } from '../../src/modules/auction/auction.repo.js';

const CARD_ID = '11111111-1111-1111-1111-111111111111';
const PLAYER_ID = '22222222-2222-2222-2222-222222222222';
const FAMILY_ID = '33333333-3333-3333-3333-333333333333';

const viewRow = {
  id: CARD_ID,
  player_id: '22222222-2222-2222-2222-222222222222',
  position_group: 'FWD',
  true_value_eur: 100_000_000,
  starting_price_eur: 20_000_000,
  value_type: 'current',
  card_type: 'normal',
  difficulty: 'medium',
  status: 'needs_review',
  verification_status: 'needs_review',
  p_name: 'Lionel Messi',
  created_at: '2026-06-19T00:00:00.000Z',
  updated_at: '2026-06-19T00:00:00.000Z',
};

describe('auctionRepo (player_clue_cards backend)', () => {
  beforeEach(() => {
    dbMocks.taggedCalls.length = 0;
    dbMocks.unsafeCalls.length = 0;
    dbMocks.taggedResults.length = 0;
    dbMocks.unsafeResults.length = 0;
    dbMocks.clueReads.length = 0;
    vi.clearAllMocks();
  });

  it('shapes en clues + ka sibling clues into ordered clue rows', async () => {
    // First query returns the en card row; second returns the ka sibling clues.
    dbMocks.taggedResults.push([
      {
        clue_1: 'First',
        clue_2: 'Second',
        clue_3: 'Third',
        locale: 'en',
        football_player_id: PLAYER_ID,
        card_family_id: FAMILY_ID,
        variant_key: 'medium',
      },
    ]);
    dbMocks.taggedResults.push([{ clue_1: 'Pirveli', clue_2: 'Meore', clue_3: 'Mesame' }]);

    const clues = await auctionRepo.getClues(CARD_ID);

    expect(dbMocks.taggedCalls[0].text).toMatch(/clue_1,\s+clue_2,\s+clue_3/);
    expect(dbMocks.taggedCalls[0].text).toContain('player_clue_cards');
    expect(clues).toHaveLength(3);
    expect(clues.map((c) => c.clue_order)).toEqual([1, 2, 3]);
    expect(clues.map((c) => c.clue_en)).toEqual(['First', 'Second', 'Third']);
    expect(clues.map((c) => c.clue_ka)).toEqual(['Pirveli', 'Meore', 'Mesame']);
    expect(clues.every((c) => c.clue_kind === 'fact')).toBe(true);
    const siblingQuery = dbMocks.taggedCalls[1];
    expect(siblingQuery.text).toContain('card_family_id = $param::uuid');
    expect(siblingQuery.text).toContain('variant_key IS NULL');
    expect(siblingQuery.values).toContain(FAMILY_ID);
  });

  it('updates the en inline clues + ka sibling on player_clue_cards', async () => {
    dbMocks.unsafeResults.push([{ id: CARD_ID }]); // UPDATE en ... RETURNING id
    dbMocks.unsafeResults.push([]); // UPDATE ka sibling
    dbMocks.taggedResults.push([viewRow]); // getCardDetail reload

    const updated = await auctionRepo.updateCardAndReplaceClues(CARD_ID, {
      difficulty: 'hard',
      clues: [
        { clue_order: 1, clue_en: 'A', clue_ka: 'ა', clue_kind: 'fact', supported_fact_ids: [] },
        { clue_order: 2, clue_en: 'B', clue_ka: 'ბ', clue_kind: 'fact', supported_fact_ids: [] },
        { clue_order: 3, clue_en: 'C', clue_ka: 'გ', clue_kind: 'fact', supported_fact_ids: [] },
      ],
    });

    expect(updated).not.toBeNull();
    expect(dbMocks.begin).toHaveBeenCalledTimes(1);
    // One UPDATE for the en row, one for the ka sibling.
    expect(dbMocks.unsafe).toHaveBeenCalledTimes(2);

    const updateQuery = dbMocks.unsafe.mock.calls[0][0] as string;
    expect(updateQuery).toContain('UPDATE player_clue_cards');
    expect(updateQuery).toContain('clue_1');
    expect(updateQuery).toContain('clue_2');
    expect(updateQuery).toContain('clue_3');
    // The second call targets the ka sibling.
    const kaQuery = dbMocks.unsafe.mock.calls[1][0] as string;
    expect(kaQuery).toContain("locale = 'ka'");
    expect(kaQuery).toContain('ka.card_family_id = en.card_family_id');
    // Without the "ka." the database does not know which of the two rows is meant and refuses the whole edit.
    for (const clue of ['clue_1', 'clue_2', 'clue_3']) expect(kaQuery).toContain(`ELSE ka.${clue} END`);
    expect(kaQuery).toContain("(en.locale = 'en' OR ka.id = en.id)");
    expect(kaQuery).toContain("(ka.status <> 'rejected' OR en.status = 'rejected')");
    expect(kaQuery).toContain('en.variant_key IS NULL');
    expect(kaQuery).toContain('ka.variant_key IS NULL');
    expect(updateQuery).toContain('difficulty');
    expect(updateQuery).not.toContain('auction_card_clues');

    const params = dbMocks.unsafe.mock.calls[0][1] as unknown[];
    expect(params[0]).toBe(CARD_ID);
    expect(params[2]).toBe('A');
    expect(params[4]).toBe('B');
    expect(params[6]).toBe('C');
  });

  it('also publishes the ka sibling when an en card is published (same transaction)', async () => {
    dbMocks.unsafeResults.push([{
      id: CARD_ID,
      locale: 'en',
      football_player_id: PLAYER_ID,
      card_family_id: FAMILY_ID,
      variant_key: 'medium',
    }]); // en UPDATE
    dbMocks.unsafeResults.push([]); // ka sibling UPDATE
    dbMocks.taggedResults.push([viewRow]); // getCardDetail reload

    const result = await auctionRepo.updateStatus(CARD_ID, 'published', 'admin-uuid');

    expect(result).not.toBeNull();
    expect(dbMocks.begin).toHaveBeenCalledTimes(1);
    // Both writes happen inside the one transaction: en UPDATE + ka sibling UPDATE.
    expect(dbMocks.unsafe).toHaveBeenCalledTimes(2);

    // First unsafe call: the en card UPDATE keyed by id ($1).
    const enUpdate = dbMocks.unsafeCalls[0];
    expect(enUpdate.query).toContain('UPDATE player_clue_cards');
    expect(enUpdate.query).toContain('WHERE id = $1');
    expect(enUpdate.params[0]).toBe(CARD_ID);
    expect(enUpdate.params[1]).toBe('published');

    // Second unsafe call: the ka sibling UPDATE is keyed by V2 card family.
    const kaUpdate = dbMocks.unsafeCalls[1];
    expect(kaUpdate.query).toContain('UPDATE player_clue_cards');
    expect(kaUpdate.query).toContain("status = 'published'");
    expect(kaUpdate.query).toContain('card_family_id = $1::uuid');
    expect(kaUpdate.query).toContain("locale = 'ka'");
    expect(kaUpdate.query).toContain("status <> 'published'"); // idempotent guard
    expect(kaUpdate.params).toEqual([FAMILY_ID, null, 'medium', PLAYER_ID, []]);
  });

  const KA_ID = '99999999-9999-4999-8999-999999999999';
  const clueRow = (id: string, locale: string, clue: string, status = 'needs_review', second: string | null = null) => ({ id, locale, status, clues: [clue, second, null], en: ['He won the Moon Cup.', null, null] });

  it('leaves the Georgian card behind when one of its clues holds a broken word', async () => {
    dbMocks.clueReads.push([clueRow(CARD_ID, 'en', 'He won the cup.'), clueRow(KA_ID, 'ka', 'მან თაsი მოიგო.')]);
    dbMocks.unsafeResults.push([{ id: CARD_ID, locale: 'en', football_player_id: PLAYER_ID, card_family_id: FAMILY_ID, variant_key: 'medium' }], []);
    dbMocks.taggedResults.push([viewRow]);
    await auctionRepo.updateStatus(CARD_ID, 'published', 'admin-uuid');
    expect(dbMocks.unsafeCalls[1].query).toContain('AND id = ANY($5::uuid[])');
    // Only what was read and is right: not the broken card, and none that was written a moment later.
    expect(dbMocks.unsafeCalls[1].params[4]).toEqual([CARD_ID]);
  });

  it('refuses the card itself for a broken word, also when it is forced', async () => {
    for (const force of [false, true]) {
      dbMocks.clueReads.push([clueRow(CARD_ID, 'en', 'He won the Mооn Cup.')]);
      await expect(auctionRepo.updateStatus(CARD_ID, 'published', 'admin-uuid', force)).rejects.toThrow('"Mооn"');
    }
    expect(dbMocks.unsafe).not.toHaveBeenCalled();
  });

  it('an edit of a card in the game may not bring a broken word in, and an old one stops nobody', async () => {
    const edit = { clues: [{ clue_order: 1, clue_en: 'A', clue_ka: 'ა', clue_kind: 'fact' as const, supported_fact_ids: [] }] } as never;
    dbMocks.clueReads.push([clueRow(KA_ID, 'ka', 'თასი', 'published')], [clueRow(KA_ID, 'ka', 'თაsი', 'published')]);
    dbMocks.unsafeResults.push([{ id: CARD_ID }], []);
    await expect(auctionRepo.updateCardAndReplaceClues(CARD_ID, edit)).rejects.toThrow('"თაsი"');
    // Two were broken, one of them is put right now.
    dbMocks.clueReads.push([clueRow(KA_ID, 'ka', 'თაsი და გoლი', 'published')], [clueRow(KA_ID, 'ka', 'თაsი და გოლი', 'published')]);
    dbMocks.unsafeResults.push([{ id: CARD_ID }], []);
    dbMocks.taggedResults.push([viewRow]);
    await expect(auctionRepo.updateCardAndReplaceClues(CARD_ID, edit)).resolves.not.toBeNull();
    // An old one copied into the next clue is a new fault.
    dbMocks.clueReads.push([clueRow(KA_ID, 'ka', 'თაsი', 'published', 'გოლი')], [clueRow(KA_ID, 'ka', 'თაsი', 'published', 'თაsი')]);
    dbMocks.unsafeResults.push([{ id: CARD_ID }], []);
    await expect(auctionRepo.updateCardAndReplaceClues(CARD_ID, edit)).rejects.toThrow('clue 2 (ka)');
    // And so is one that stands there twice now.
    dbMocks.clueReads.push([clueRow(KA_ID, 'ka', 'თაsი', 'published')], [clueRow(KA_ID, 'ka', 'თაsი და თაsი', 'published')]);
    dbMocks.unsafeResults.push([{ id: CARD_ID }], []);
    await expect(auctionRepo.updateCardAndReplaceClues(CARD_ID, edit)).rejects.toThrow('clue 1 (ka)');
  });

  it('does NOT touch a ka sibling for non-publish status changes on an en card', async () => {
    dbMocks.unsafeResults.push([{
      id: CARD_ID,
      locale: 'en',
      football_player_id: PLAYER_ID,
      card_family_id: FAMILY_ID,
      variant_key: 'medium',
    }]); // en UPDATE
    dbMocks.taggedResults.push([viewRow]); // getCardDetail reload

    const result = await auctionRepo.updateStatus(CARD_ID, 'approved');

    expect(result).not.toBeNull();
    // Only the single en UPDATE ran inside the transaction; no sibling UPDATE.
    expect(dbMocks.unsafe).toHaveBeenCalledTimes(1);
    const siblingUpdates = dbMocks.unsafeCalls.filter((c) => c.query.includes("locale = 'ka'"));
    expect(siblingUpdates).toHaveLength(0);
  });
});

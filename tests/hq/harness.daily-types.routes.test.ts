import { describe, expect, it } from 'vitest';
import '../setup.js';

const { undoSchema } = await import('../../src/http/routes/admin-daily-types.routes.js');
const { EDITABLE_POLICIES } = await import('../../src/modules/harness/harness.schemas.js');

describe('the Daily questions maker in HQ', () => {
  it('takes out these, a day or all, never a guess at what was meant', () => {
    const ok = (body: unknown) => undoSchema.safeParse(body).success;
    expect([{ all: true }, { day: '2026-12-25' }, { ids: ['7a7a7a7a-7777-4777-8777-7777777a7a01'], partnerOnly: true }].every(ok)).toBe(true);
    expect([{}, { partnerOnly: true }, { ids: [] }, { all: true, day: '2026-12-25' }, { day: '2026-02-31' }, { all: false }].some(ok)).toBe(false);
  });
  it('has its switches among those a founder can turn', () => {
    expect(EDITABLE_POLICIES['types.on'].safeParse(true).success).toBe(true);
    expect(EDITABLE_POLICIES['types.partner'].safeParse('yes').success).toBe(false);
    expect(EDITABLE_POLICIES['types.per_day'].safeParse(500).success).toBe(false);
  });
});

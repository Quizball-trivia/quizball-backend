import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const db = vi.hoisted(() => ({ queries: [] as string[], params: [] as unknown[] }));
vi.mock('../../src/db/index.js', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    db.queries.push(strings.join('$').replace(/\s+/g, ' ').trim());
    db.params.push(...values);
    return Promise.resolve([]);
  };
  return { sql, default: sql };
});

const { recordPartnerPlayerCountry } = await import('../../src/modules/partners/partner-sessions.service.js');
const config = { slug: 'freecroco', environment: 'production' } as Parameters<typeof recordPartnerPlayerCountry>[0];
const PLAYER = '00000000-0000-4000-8000-000000000001';

describe('partner player country', () => {
  beforeEach(() => { db.queries.length = 0; db.params.length = 0; });

  it('fills only an empty country, from the player\'s own browser request', async () => {
    await recordPartnerPlayerCountry(config, PLAYER, 'GE');
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0]).toContain('UPDATE users u SET country = $');
    expect(db.queries[0]).toContain('u.country IS NULL');
    expect(db.queries[0]).toContain('p.partner_slug = $');
    expect(db.params).toEqual(['GE', PLAYER, 'freecroco']);
  });

  it('writes nothing for an unknown or malformed country', async () => {
    await recordPartnerPlayerCountry(config, PLAYER, null);
    await recordPartnerPlayerCountry(config, PLAYER, 'XXL');
    await recordPartnerPlayerCountry(config, PLAYER, 'ge');
    expect(db.queries).toHaveLength(0);
  });
});

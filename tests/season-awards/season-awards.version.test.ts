import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** A stored run, read through a stand-in for the database; every statement is recorded. */
const db = vi.hoisted(() => ({ run: null as Record<string, unknown> | null, statements: [] as string[] }));
vi.mock('../../src/db/index.js', async (orig) => ({
  ...(await orig<typeof import('../../src/db/index.js')>()),
  sql: Object.assign(async (strings: TemplateStringsArray) => {
    const text = strings.join('?').trim();
    db.statements.push(text);
    if (text.includes('to_regclass')) return [{ ok: true }];
    if (text.startsWith('SELECT * FROM season_award_runs')) return [db.run];
    return [];
  }, { reserve: () => { throw new Error('the grant started'); }, begin: () => { throw new Error('the grant started'); } }),
}));

const { config } = await import('../../src/core/config.js');
const { SEASON_AWARDS_RULES_VERSION, digestOf } = await import('../../src/modules/season-awards/season-awards.rules.js');
const { approveSeason, grantSeason } = await import('../../src/modules/season-awards/season-awards.service.js');

const frozenUnder = (version: number, approved: boolean): string => {
  const result = { season: 2, rulesVersion: version, recaps: [], awards: [], tots: [] };
  const digest = digestOf(result as never);
  db.run = { season: 2, rules_version: version, result, digest, approved_digest: approved ? digest : null, granted_at: null };
  return digest;
};

describe('a run is approved and granted only under the rules it was frozen with', () => {
  beforeEach(() => {
    db.statements = [];
    config.SEASON3_BADGES_ENABLED = 'on';
  });
  const writes = () => db.statements.filter((s) => !s.startsWith('SELECT'));

  it('an approved run of older rules (granted in part or not at all) does not resume', async () => {
    frozenUnder(SEASON_AWARDS_RULES_VERSION - 1, true);
    await expect(grantSeason(2)).rejects.toMatchObject({ code: 'rules' });
    expect(writes()).toEqual([]);
  });

  it('its digest can no longer be approved either', async () => {
    const digest = frozenUnder(SEASON_AWARDS_RULES_VERSION - 1, false);
    await expect(approveSeason(2, digest)).rejects.toMatchObject({ code: 'rules' });
    expect(writes()).toEqual([]);
  });

  it('a run of the current rules is approved, and its grant gets past the check', async () => {
    const digest = frozenUnder(SEASON_AWARDS_RULES_VERSION, false);
    await approveSeason(2, digest);
    expect(writes()).toHaveLength(1);
    frozenUnder(SEASON_AWARDS_RULES_VERSION, true);
    await expect(grantSeason(2)).rejects.toThrow('the grant started');
  });

  it('the rules version is part of the digest', () => {
    expect(frozenUnder(1, false)).not.toBe(frozenUnder(2, false));
  });
});

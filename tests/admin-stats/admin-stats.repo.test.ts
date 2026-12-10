import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Renders the repo's real SQL through a recording fake of the postgres.js tag,
// so the tests assert what is sent to the database (not a re-implementation).
const db = vi.hoisted(() => {
  const queries: string[] = [];
  const params: unknown[] = [];
  // hq.games_days rollup state the fake returns; null = no state row (as before the first refresh).
  const rollup: { state: Record<string, unknown> | null; lock: boolean } = { state: null, lock: false };
  class Frag {
    constructor(public text: string) {}
    then(resolve: (rows: unknown[]) => unknown) {
      const text = this.text.replace(/\s+/g, ' ').trim();
      queries.push(text);
      if (text.includes('FROM hq.games_rollup_state')) return Promise.resolve(rollup.state ? [rollup.state] : []).then(resolve);
      if (text.includes('pg_try_advisory_xact_lock')) return Promise.resolve([{ ok: rollup.lock }]).then(resolve);
      return Promise.resolve([{ n: 0, dau: 0, wau: 0, mau: 0 }]).then(resolve);
    }
  }
  const render = (v: unknown): string => {
    if (v instanceof Frag) return v.text;
    if (v && typeof v === 'object' && '__ident' in v) {
      return String((v as { __ident: string }).__ident).split('.').map((p) => `"${p}"`).join('.');
    }
    params.push(v);
    return `$${params.length}`;
  };
  const sql = (first: unknown, ...rest: unknown[]) => {
    if (Array.isArray(first) && 'raw' in first) {
      let text = (first as string[])[0];
      rest.forEach((v, i) => { text += render(v) + (first as string[])[i + 1]; });
      return new Frag(text);
    }
    return { __ident: first };
  };
  return { sql, queries, params, rollup };
});

vi.mock('../../src/db/index.js', () => ({
  sql: db.sql,
  withStatementTimeout: (fn: (tx: unknown) => unknown) => fn(db.sql),
}));

const { adminStatsRepo } = await import('../../src/modules/admin-stats/admin-stats.repo.js');

beforeEach(() => {
  db.queries.length = 0;
  db.params.length = 0;
});

describe('hq.games_days rollup', () => {
  const isRollupRead = (q: string) => /^SELECT to_char\(day, 'YYYY-MM-DD'\) AS day, mode, games FROM hq\.games_days_v2 WHERE day BETWEEN/.test(q);
  beforeEach(() => { db.rollup.state = null; db.rollup.lock = false; });

  it('reads a covered, fresh rollup without locking or counting', async () => {
    db.rollup.state = { computed_from: '2000-01-01', complete_through: '2999-01-01', fresh: true };
    await adminStatsRepo.gamesPerDay(30);
    expect(db.queries.some((q) => q.includes('advisory'))).toBe(false);
    expect(db.queries.some((q) => q.startsWith('INSERT INTO hq.games_days'))).toBe(false);
    expect(isRollupRead(db.queries.at(-1)!)).toBe(true);
  });

  it('fills a cold rollup with the gamesInRange count under a try-lock, newest days first', async () => {
    db.rollup.lock = true;
    await adminStatsRepo.gamesPerDay(30);
    const insert = db.queries.find((q) => q.startsWith('INSERT INTO hq.games_days'))!;
    expect(insert).toContain('SELECT wg.at, wg.mode');
    expect(db.queries.some((q) => q.startsWith('SELECT pg_advisory_xact_lock'))).toBe(false); // never waits
    expect(db.queries.some((q) => q.startsWith('UPDATE hq.games_rollup_state'))).toBe(true);
    // The fake never reports coverage, so after its bounded steps the reader gets the raw count, not a partial rollup.
    expect(isRollupRead(db.queries.at(-1)!)).toBe(false);
    expect(db.queries.at(-1)).toContain("'weekend_league'");
  });

  it('serves the raw count when another replica holds the lock on an uncovered window', async () => {
    db.rollup.lock = false;
    await adminStatsRepo.gamesPerDay(30);
    expect(db.queries.some((q) => q.startsWith('INSERT INTO hq.games_days'))).toBe(false);
    expect(db.queries.at(-1)).toContain("'weekend_league'");
  });

  it('reads and writes only the _v2 rollup (an old replica during a deploy writes the old tables)', async () => {
    db.rollup.lock = true;
    await adminStatsRepo.gamesPerDay(30);
    const touched = db.queries.filter((q) => /hq\.games_(days|rollup_state)/.test(q));
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((q) => !/hq\.games_(days|rollup_state)(?!_v2)/.test(q))).toBe(true);
  });
});

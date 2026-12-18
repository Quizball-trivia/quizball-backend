import { afterAll, expect, it, vi } from 'vitest';

// Keep fixtures private even when other suites use the same PostgreSQL server.
const db = await vi.hoisted(async () => {
  const { default: postgres } = await import('postgres');
  return { sql: postgres(process.env.MIGRATION_TEST_DATABASE_URL ?? 'postgres://localhost:1/unused', { max: 1 }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
afterAll(() => db.sql.end());

it.skipIf(!process.env.MIGRATION_TEST_DATABASE_URL)('preserves every seeded offset and the exhausted-pool fallback', async () => {
  const { squadSpinRepo: repo } = await import('../../src/modules/squad-spin/squad-spin.repo.js');
  await db.sql.begin(async tx => {
    await tx.unsafe(`
      CREATE TEMP TABLE squad_spin_combos ON COMMIT DROP AS
        SELECT n::text AS id, CASE WHEN n=4 THEN 5 ELSE 3 END AS reels, n != 6 AS active,
               n AS club_id, n AS nation_id, 'GK' AS position_group, '{}'::int[] AS extra_ids,
               ARRAY[n] AS answer_ids, 1 AS n_answers, 't3e' AS tier
        FROM generate_series(8,1,-1) n;
      CREATE TEMP TABLE squad_spin_seen_combos (user_id text, combo_id text, seen_at timestamptz) ON COMMIT DROP;
      INSERT INTO squad_spin_seen_combos VALUES
        ('one','1',now()), ('one','3',now() - interval '90 days'), ('two','2',now()), ('one','7',now());
    `);
    const eligible = ['2','3','5','8'];
    const active = ['1','2','3','5','7','8'];
    expect(await repo.countEligibleCombos(tx, 'one', 3)).toBe(eligible.length);
    for (const [offset, id] of eligible.entries()) {
      expect(await repo.getEligibleComboAtOffset(tx, 'one', 3, offset)).toMatchObject({ id, answer_ids: [Number(id)] });
    }
    expect(await repo.getEligibleComboAtOffset(tx, 'one', 3, eligible.length)).toBeNull();
    await tx.unsafe("INSERT INTO squad_spin_seen_combos SELECT 'one', id, now() FROM squad_spin_combos");
    expect(await repo.countEligibleCombos(tx, 'one', 3)).toBe(0);
    expect(await repo.getEligibleComboAtOffset(tx, 'one', 3, 0)).toBeNull();
    for (const [offset, id] of active.entries()) {
      expect(await repo.getComboAtOffset(tx, 3, offset)).toMatchObject({ id, answer_ids: [Number(id)] });
    }
    expect(await repo.getComboAtOffset(tx, 3, active.length)).toBeNull();
  });
});

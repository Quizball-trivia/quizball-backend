import { afterAll, expect, it, vi } from 'vitest';

const db = await vi.hoisted(async () => {
  const { default: postgres } = await import('postgres');
  return { sql: postgres(process.env.MIGRATION_TEST_DATABASE_URL ?? 'postgres://localhost:1/unused', { max: 1 }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
afterAll(() => db.sql.end());

it.skipIf(!process.env.MIGRATION_TEST_DATABASE_URL)('answers count as the lists of today would have judged them', async () => {
  const { squadSpinRepo: repo } = await import('../../src/modules/squad-spin/squad-spin.repo.js');
  await db.sql.begin(async tx => {
    await tx.unsafe(`
      CREATE TEMP TABLE users ON COMMIT DROP AS SELECT 'one' AS id, false AS is_ai UNION ALL SELECT 'robot', true;
      CREATE TEMP TABLE squad_spin_events ON COMMIT DROP AS
        SELECT n AS id, CASE WHEN n > 120 THEN 'robot' ELSE 'one' END AS user_id, 'answer' AS event_type, 't4' AS tier, n % 2 = 0 AS answer_correct,
               now() - CASE WHEN n <= 100 THEN interval '2 days' ELSE interval '1 hour' END AS created_at
        FROM generate_series(1, 130) n;
      CREATE TEMP TABLE squad_spin_list_loads (version text, loaded_at timestamptz, undone_at timestamptz, hit_lift_bp jsonb, price_lift_bp jsonb) ON COMMIT DROP;
    `);
    expect(await repo.getHumanTierObservations(tx)).toEqual([{ tier: 't4', correct: 60, total: 120 }]);
    expect(await repo.getListPriceLift(tx)).toEqual({});
    await tx.unsafe(`INSERT INTO squad_spin_list_loads VALUES
      ('a', now() - interval '1 day', NULL, '{"t4":500,"t5":900}', '{"t4":150}'),
      ('b', now() - interval '1 day', NULL, '{}', '{"t4":50,"t5":10}'),
      ('c', now() - interval '1 day', now(), '{"t4":3000}', '{"t4":3000}')`);
    expect(await repo.getHumanTierObservations(tx)).toEqual([{ tier: 't4', correct: 59, total: 120 }]);
    expect(await repo.getListPriceLift(tx)).toEqual({ t4: 200, t5: 10 });
    // 'c' is out again: the 20 answers given while it was in lose what it gave them (6), the 100 from before keep theirs.
    // A year of nightly loads without a lift, and one older than the window, change nothing.
    await tx.unsafe(`INSERT INTO squad_spin_list_loads SELECT 'n' || n, now() - n * interval '1 hour', NULL, '{}', '{}' FROM generate_series(1, 365) n;
      INSERT INTO squad_spin_list_loads VALUES ('old', now() - interval '40 days', NULL, '{"t4":5000}', '{}')`);
    expect(await repo.getHumanTierObservations(tx)).toEqual([{ tier: 't4', correct: 59, total: 120 }]);
    expect(await repo.getListPriceLift(tx)).toEqual({ t4: 200, t5: 10 });
    // Loaded 40 days ago and undone an hour and a half ago: only the 100 answers from inside that time are lowered.
    await tx.unsafe(`TRUNCATE squad_spin_list_loads; INSERT INTO squad_spin_list_loads VALUES ('long', now() - interval '40 days', now() - interval '90 minutes', '{"t4":1000}', '{"t4":100}')`);
    expect(await repo.getHumanTierObservations(tx)).toEqual([{ tier: 't4', correct: 50, total: 120 }]);
    expect(await repo.getListPriceLift(tx)).toEqual({});
    // Loaded again since: lifted for every answer from before, so those 100 come out even and the 20 in between stay as they were.
    await tx.unsafe(`INSERT INTO squad_spin_list_loads VALUES ('again', now() - interval '80 minutes', NULL, '{"t4":1000}', '{"t4":100}')`);
    expect(await repo.getHumanTierObservations(tx)).toEqual([{ tier: 't4', correct: 60, total: 120 }]);
    await tx.unsafe(`TRUNCATE squad_spin_list_loads; INSERT INTO squad_spin_list_loads VALUES ('all', now() - interval '9 days', now(), '{"t4":9900}', '{}')`);
    expect(await repo.getHumanTierObservations(tx)).toEqual([{ tier: 't4', correct: 0, total: 120 }]);
  });
});

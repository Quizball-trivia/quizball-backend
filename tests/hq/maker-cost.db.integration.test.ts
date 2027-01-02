import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const root = url ? postgres(url, { max: 1 }) : null!;
let db: typeof root;
vi.mock('../../src/db/index.js', () => ({ withStatementTimeout: (fn: (tx: typeof db) => unknown) => fn(db), get sql() { return db; } }));
const { makerCosts } = await import('../../src/modules/harness/harness.maker-costs.js');

describe.skipIf(!url)('nightly costs', () => {
  afterAll(() => root.end());
  it('counts a planning call once, splits its cost, and keeps empty days and observed hours apart', async () => {
    await expect(root.begin(async tx => {
      db = tx as unknown as typeof root;
      await db`DELETE FROM harness.jobs`;
      const now = new Date('2099-03-11T22:00Z');
      await db`INSERT INTO harness.jobs (kind, agent_slug, status, input)
        VALUES ('round_plan', 'day-builder', 'done', '{"game":"pistas"}')`;
      await db`INSERT INTO harness.day_rounds (game,status,difficulty,subject,subject_key,plan_job_id,updated_at,used_on)
        SELECT 'pistas',s,'easy',s,s,id,'2099-03-10T20:01Z',CASE WHEN s='used' THEN date '2099-04-01' END
        FROM harness.jobs CROSS JOIN unnest(ARRAY['used','dropped']) s WHERE kind='round_plan'`;
      await db`INSERT INTO harness.runs (job_id,agent_slug,provider,model,prompt_version,worker,status,started_at,tokens_in,tokens_out,cost_cents)
        SELECT id,agent_slug,'codex','x','1','w','succeeded','2099-03-10T20:00Z',60,40,3 FROM harness.jobs WHERE kind='round_plan'`;
      await db`UPDATE harness.accounts SET status='disabled' WHERE provider='claude'`;
      await makerCosts.sample(now);
      await makerCosts.sample(now);
      await makerCosts.runDue(now);
      await makerCosts.runDue(now);
      const rows = await db`SELECT day::text, game, live, tokens_per_live::float, runs_per_live::float, refused_share::float, list_cents::float, hours_seen, hours_without_account FROM harness.maker_cost_days`;
      expect(rows.filter(r => r.game === 'pistas')).toEqual([expect.objectContaining({ day: '2099-03-11', live: 1, tokens_per_live: 100, runs_per_live: 1, refused_share: 0.5, list_cents: 3 })]);
      expect(rows.filter(r => r.game === 'accounts-claude')).toHaveLength(15);
      expect(rows.find(r => r.game === 'accounts-claude' && r.day === '2099-03-12')).toMatchObject({ hours_seen: 1, hours_without_account: 1 });
      expect(rows.find(r => r.game === 'accounts-claude' && r.day === '2099-03-11')).toMatchObject({ hours_seen: null, hours_without_account: null, tokens_per_live: null });
      expect((await makerCosts.board()).price).toContain('list price, nothing is paid');
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });
});

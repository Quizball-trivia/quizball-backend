import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const root = url ? postgres(url, { max: 1 }) : null!;
afterAll(async () => { if (url) await root.end(); });
let db: typeof root;
vi.mock('../../src/db/index.js', () => ({ withStatementTimeout: (fn: (tx: typeof db) => unknown) => fn(db), get sql() { return db; } }));
const { makerCosts } = await import('../../src/modules/harness/harness.maker-costs.js');

describe.skipIf(!url)('nightly costs', () => {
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
      await db`WITH rounds AS (
        INSERT INTO harness.content_rounds(game,asked,status,result,finished_at)
        SELECT g,'[{},{}]','done','{"added":1,"turnedDown":0}','2099-03-10T21:00Z'
        FROM unnest(ARRAY['bank','conexiones_rooms','zone_match']) g RETURNING id
      ), jobs AS (
        INSERT INTO harness.jobs(kind,agent_slug,status,content_round_id)
        SELECT 'content_check',a,'done',id FROM rounds CROSS JOIN unnest(ARRAY['answer-checker-claude','answer-checker-codex']) a RETURNING id,agent_slug
      ) INSERT INTO harness.runs(job_id,agent_slug,provider,model,prompt_version,worker,status,started_at,tokens_in)
        SELECT id,agent_slug,'codex','x','1','w','succeeded','2099-03-10T21:00Z',10 FROM jobs`;
      await makerCosts.sample(now);
      await makerCosts.sample(now);
      await makerCosts.runDue(now);
      await makerCosts.runDue(now);
      const rows = await db`SELECT day::text, game, live, tokens_per_live::float, runs_per_live::float, refused_share::float, list_cents::float, hours_seen, hours_without_account FROM harness.maker_cost_days`;
      const checks = await db`SELECT game,runs::int,live FROM harness.maker_cost_days WHERE runs=2 ORDER BY game`;
      expect([...checks]).toEqual([{ game: 'conexiones_rooms', runs: 2, live: 1 }, { game: 'shared-bank', runs: 2, live: 0 }, { game: 'zone_match', runs: 2, live: 0 }]);
      expect(rows.filter(r => r.game === 'pistas')).toEqual([expect.objectContaining({ day: '2099-03-11', live: 1, tokens_per_live: 100, runs_per_live: 1, refused_share: 0.5, list_cents: 3 })]);
      expect(rows.filter(r => r.game === 'accounts-claude')).toHaveLength(15);
      expect(rows.find(r => r.game === 'accounts-claude' && r.day === '2099-03-12')).toMatchObject({ hours_seen: 1, hours_without_account: 1 });
      expect(rows.find(r => r.game === 'accounts-claude' && r.day === '2099-03-11')).toMatchObject({ hours_seen: null, hours_without_account: null, tokens_per_live: null });
      expect((await makerCosts.board()).price).toContain('list price, nothing is paid');
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });
});

describe.skipIf(!url)('proof on the cost page', () => {
  it('never clears on a partial or older read, counts an unaided recovery and a retry separately', async () => {
    const { observe, alarmHistory, people, scriptDays, inbox, markAlarm } = await import('../../src/modules/harness/harness.evidence.js');
    await expect(root.begin(async tx => {
      db = tx as unknown as typeof root;
      const now = new Date();
      const first = new Date(+now-10000);
      await observe('hq', [{ key: 'a', stopped: new Date(+first-60_000).toISOString() }, { key: 'b', retried: true }], first);
      await observe('hq', [], new Date(+now-5000), false);
      await observe('hq', [], new Date(+now-8000));
      expect((await alarmHistory()).filter(a => a.cleared_at)).toHaveLength(0);
      await observe('hq', [], now);
      const rows = await alarmHistory();
      expect(rows.find(a => a.key === 'a')).toMatchObject({ false_alarm: true, minutes_to_notice: '1.0' });
      const retry = rows.find(a => a.key === 'b')!;
      expect(retry.false_alarm).toBe(false);
      expect(await markAlarm({ day: retry.day, key: 'b', source: 'hq', action: 'false' })).toBe(true);
      expect((await alarmHistory()).find(a => a.key === 'b')!.false_alarm).toBe(true);
      await inbox();
      await db`INSERT INTO harness.events(type,message,data) VALUES ('editor','x','{"action":"approve"}')`;
      expect((await people()).find(p => p.kind === 'question')).toMatchObject({ pressed: 1, under_ten: true });
      // The claim uses clock_timestamp(), the corresponding state change uses transaction time.
      await db`INSERT INTO harness.editor_decisions (user_id,member,kind,item_id,word)
        SELECT gen_random_uuid(),'Reader','refused',lpad(i::text,16,'0'),'yes' FROM generate_series(1,5) i`;
      await db`INSERT INTO harness.refused_answers (id,day,game,question,answer,players,verdict,action,owner,state,state_by,state_at)
        SELECT item_id,current_date,'moon-quiz','q',item_id,1,'right','check','person','ready',member,now()
        FROM harness.editor_decisions WHERE kind='refused'`;
      expect((await people()).find(p => p.kind === 'refused')).toMatchObject({ pressed: 5, daily_total: 6, under_ten: true });
      await scriptDays();
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });
});

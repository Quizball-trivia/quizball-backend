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
        FROM unnest(ARRAY['bank','conexiones_rooms','zone_match','zone-match']) g RETURNING id
      ), jobs AS (
        INSERT INTO harness.jobs(kind,agent_slug,status,content_round_id)
        SELECT 'content_check',a,'done',id FROM rounds CROSS JOIN unnest(ARRAY['answer-checker-claude','answer-checker-codex']) a RETURNING id,agent_slug
      ) INSERT INTO harness.runs(job_id,agent_slug,provider,model,prompt_version,worker,status,started_at,tokens_in)
        SELECT id,agent_slug,'codex','x','1','w','succeeded','2099-03-10T21:00Z',10 FROM jobs`;
      // Work of no one game: by its job, by its agent where there is no job. A game it names goes first, and a run nobody knows stays unassigned.
      await db`WITH jobs AS (
        INSERT INTO harness.jobs(kind,agent_slug,status,input) VALUES ('refusal_read','refusal-reader-codex','done','{"items":[],"round":1}'),('transfer_news','transfer-scout','done','{"items":[],"round":1}'),('quality_read','quality-reader','done','{"items":[],"round":1,"game":"pistas"}') RETURNING id,agent_slug
      ) INSERT INTO harness.runs(job_id,agent_slug,provider,model,prompt_version,worker,status,started_at,tokens_in)
        SELECT id,a,'codex','x','1','w','succeeded','2099-03-09T21:00Z',10 FROM (SELECT id,agent_slug a FROM jobs UNION ALL SELECT NULL,unnest(ARRAY['words-reader-claude','words-reader-codex','local-helper','fact-checker'])) r`;
      await makerCosts.sample(now);
      await makerCosts.sample(now);
      await makerCosts.runDue(now);
      await makerCosts.runDue(now);
      const rows = await db`SELECT day::text, game, live, tokens_per_live::float, runs_per_live::float, refused_share::float, list_cents::float, hours_seen, hours_without_account FROM harness.maker_cost_days`;
      const checks = await db`SELECT game,runs::int,live FROM harness.maker_cost_days WHERE runs>=2 AND game<>'Who Am I?' AND day='2099-03-11' ORDER BY game COLLATE "C"`;
      // Both ids of Kick Off are one line.
      expect([...checks]).toEqual([{ game: 'Connections', runs: 2, live: 1 }, { game: 'Kick Off', runs: 4, live: 0 }, { game: 'shared-bank', runs: 2, live: 0 }]);
      expect([...await db`SELECT game,runs::int,tokens::int FROM harness.maker_cost_days WHERE day='2099-03-10' AND runs > 0 ORDER BY game COLLATE "C"`]).toEqual([
        ['Local questions', 1], ['Player reports', 2], ['Refused answers', 1], ['Transfer Scout', 1], ['Who Am I?', 1], ['unassigned', 1]].map(([game, runs]) => ({ game, runs, tokens: Number(runs) * 10 })));
      expect(rows.filter(r => r.game === 'Who Am I?' && r.day === '2099-03-11')).toEqual([expect.objectContaining({ day: '2099-03-11', live: 1, tokens_per_live: 100, runs_per_live: 1, refused_share: 0.5, list_cents: 3 })]);
      expect(rows.filter(r => r.game === 'accounts-claude')).toHaveLength(15);
      expect(rows.find(r => r.game === 'accounts-claude' && r.day === '2099-03-12')).toMatchObject({ hours_seen: 1, hours_without_account: 1 });
      expect(rows.find(r => r.game === 'accounts-claude' && r.day === '2099-03-11')).toMatchObject({ hours_seen: null, hours_without_account: null, tokens_per_live: null });
      expect((await makerCosts.board()).price).toContain('list price, nothing is paid');
      // A day counted before the change is counted again, also at noon and although yesterday is marked.
      await db`INSERT INTO harness.maker_cost_days(day,game,runs) VALUES ('2099-03-11','zone_match',9)`;
      await makerCosts.runDue(new Date('2099-03-12T08:00Z'));
      expect(await db`SELECT 1 FROM harness.maker_cost_days WHERE game = 'zone_match' OR (game NOT LIKE 'accounts-%' AND check_cents IS NULL)`).toHaveLength(0);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });
});

describe.skipIf(!url)('proof on the cost page', () => {
  it('never clears on a partial or older read, counts an unaided recovery and a retry separately', async () => {
    const { observe, hqSnapshot, alarmHistory, people, scriptDays, inbox, markAlarm } = await import('../../src/modules/harness/harness.evidence.js');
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
      // A job that failed has failed: the good run after it does not make the alarm a false one.
      await observe('job-tell', [{ key: 'failed:moon' }], first);
      await observe('job-tell', [], now);
      expect((await alarmHistory()).find(a => a.key === 'failed:moon')).toMatchObject({ false_alarm: false, cleared_at: expect.any(Date) });
      // HQ could not read something for a moment: that is on its page and no alarm of the day.
      expect(hqSnapshot({ outputs: [], queues: [], alarms: [{ key: 'not-read' }, { key: 'monday-show' }] } as never).map(a => a.key)).toEqual(['monday-show']);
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

  const evidence = () => import('../../src/modules/harness/harness.evidence.js');
  const undone = (work: () => Promise<void>) => expect(root.begin(async (tx) => { db = tx as unknown as typeof root; await work(); throw new Error('rollback'); })).rejects.toThrow('rollback');

  it('counts an alarm that goes over midnight once, from its first day', async () => {
    const { observe, alarmHistory, markAlarm, week } = await evidence();
    await undone(async () => {
      // Midnight in Georgia is 20:00 UTC.
      const midnight = new Date(); midnight.setUTCDate(midnight.getUTCDate() - 3); midnight.setUTCHours(20, 0, 0, 0);
      const at = (minutes: number) => new Date(+midnight + minutes * 60_000);
      const day = (minutes: number) => new Date(+at(minutes) + 4 * 3_600_000).toISOString().slice(0, 10);
      const night = [{ key: 'output:moon', stopped: at(-120).toISOString() }];
      await observe('hq', night, at(-115));
      await observe('hq', night, at(5));
      expect(await markAlarm({ day: day(-115), source: 'hq', key: 'output:moon', action: 'person' })).toBe(true);
      await observe('hq', [], at(15));
      const rows = (await alarmHistory()).filter((a) => a.key === 'output:moon');
      expect(rows).toEqual([expect.objectContaining({ day: day(-115), minutes_to_notice: '5.0', false_alarm: false })]);
      expect(rows[0]!.cleared_at).toEqual(at(15));
      expect((await week()).find((w) => w.source === 'hq')).toMatchObject({ days_observed: 2, alarms: 1, false_alarms: 0, known_starts: 1, within_hour: 1 });
    });
  });

  it('reads the scripted days past records that are no lists', async () => {
    const { scriptDays } = await evidence();
    await undone(async () => {
      await db`INSERT INTO harness.events (type, message, data) VALUES ('day_build', 'x', '{"game":"moon","built":"none"}')`;
      await db`SET LOCAL session_replication_role = replica`;
      await db`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ((now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date, 1, 1, '{"release":"moon","seed":1}')`;
      expect(await scriptDays()).toMatchObject([{ game: 'name-chain', code_before_open: null }]);
    });
  });

  it('counts a doubt a person settled, once, also when an editor did it', async () => {
    const { people } = await evidence();
    await undone(async () => {
      await db`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, decided_by)
        SELECT 'moon', 'days', i::text, 't', 'd', now(), 'w', 'i', 'fine', CASE i WHEN 1 THEN 'Admin' WHEN 2 THEN 'Reader' END FROM generate_series(1, 3) i`;
      await db`INSERT INTO harness.editor_decisions (user_id, member, kind, item_id, word)
        SELECT gen_random_uuid(), 'Reader', 'doubt', id::text, 'yes' FROM harness.doubt_checks WHERE decided_by = 'Reader' AND game = 'moon'`;
      expect((await people()).find((p) => p.kind === 'doubt')).toMatchObject({ pressed: 2 });
    });
  });

  it('logs a failure and goes on: the inbox, and one table of the page', async () => {
    const { inbox, proofTables } = await evidence();
    const real = root;
    db = new Proxy(real, { apply: (target, self, args: [TemplateStringsArray]) => {
      if (/proof_days/.test(args[0]?.join?.('') ?? '')) return Promise.reject(new Error('away'));
      return Reflect.apply(target, self, args) as unknown;
    } }) as typeof root;
    await expect(inbox()).resolves.toBeUndefined();
    const tables = await proofTables();
    expect(tables.Alarms).toEqual([{ not_read: 'Could not be read just now' }]);
    expect(tables['Scripted days']).toBeInstanceOf(Array);
  });
});

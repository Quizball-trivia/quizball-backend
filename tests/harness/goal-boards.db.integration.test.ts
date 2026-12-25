import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { DRAWN, goal as invented } from './goal-boards.fixtures.js';
import type { Goal } from '../../src/modules/harness/harness.goal-boards.rules.js';

/**
 * The Goal maker on real Postgres: a day's goals are drawn, compared and looked up, answered through the function the
 * worker calls; a person puts them in the game and takes them out. Invented goals only.
 *   GOAL_BOARDS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_goals
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.GOAL_BOARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { goalBoards } = await import('../../src/modules/harness/harness.goal-boards.js');
const { agentWork } = await import('../../src/modules/harness/harness.agent-work.js');
const { madeToday } = await import('../../src/modules/harness/harness.made.js');

type J = Record<string, any>;
type Say = (step: string, input: J) => J | null | undefined;
const late = (days = 0) => new Date(`${new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' })}T19:30:00Z`);
const NEW_STEPS = DRAWN.steps.map((s) => ({ ...s, duration: s.duration + 0.1 }));

describe.skipIf(!url)('the Goal maker on real Postgres', () => {
  let perDay = 4;
  const s = () => db.sql;
  const set = (key: string, value: unknown) => s()`UPDATE harness.policies SET value = ${s().json(value as never)} WHERE key = ${key}`;
  let n = 0;
  async function add(over: Partial<Goal> & { source?: string } = {}): Promise<string> {
    n += 1;
    const g = invented(over);
    const [r] = await s()<Array<{ id: string }>>`
      INSERT INTO goal_choreographies (slug, status, difficulty, title, options, fun_fact, bonus, players, steps, scorer, match_label, year, mirrored_url, source)
      VALUES (${`moon-goal-${n}`}, ${g.status}, ${g.difficulty}, ${s().json(g.title as never)}, ${s().json(g.options as never)}, ${s().json(g.fun_fact as never)}, ${s().json(g.bonus as never)}, ${s().json(g.players as never)}, ${s().json(g.steps as never)}, ${g.scorer}, ${`${g.match_label}, round ${n}`}, ${g.year}, ${g.mirrored_url}, ${over.source ?? 'agent'}) RETURNING id`;
    return r!.id;
  }
  const goalNow = async (id: string) => (await s()<J[]>`SELECT * FROM goal_choreographies WHERE id = ${id}`)[0]!;
  /** A person's word on the drawing as it stands now; `at` for one who has an older page open. */
  const decide = async (id: string, what: { action: 'publish' | 'again' | 'refuse'; note?: string; at?: string }, by: string) => {
    const [r] = await s()<J[]>`SELECT updated_at FROM harness.goal_boards WHERE id = ${id}`;
    return goalBoards.decide(id, { at: r!.updated_at.toISOString(), ...what }, by);
  };
  const undo = async (id: string, at?: string) => goalBoards.undo(id, at ?? (await s()<J[]>`SELECT updated_at FROM harness.goal_boards WHERE id = ${id}`)[0]!.updated_at.toISOString(), 'Moon editor');
  const callBad = (id: string) => s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('guess-the-goal', 'goals', ${id}, 'bad', 'Moon editor', 'm1')`;
  const line = async (id: string) => (await s()<J[]>`SELECT * FROM harness.goal_boards WHERE goal_id = ${id} ORDER BY created_at DESC LIMIT 1`)[0]!;
  const right = (step: string, input: J): J => step === 'draw' ? { board: { measured: true }, game: { ...DRAWN, steps: NEW_STEPS }, faults: [], why: 'Seen from the main camera', close: 8 } : step === 'check' ? { pass: true, fixes: [], why: 'The same', close: 9 }
    : { items: [{ id: input.board, claims: input.items[0].claims.map((_: unknown, i: number) => ({ c: i + 1, verdict: 'true', is: '', url: 'https://records.moonleague.org/cup', seen: true })) }] };
  /** Every waiting job is done as the worker does it; `say` changes an answer, or leaves it out with null. */
  async function work(say: Say = () => undefined): Promise<string[]> {
    const jobs = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE starts_with(kind, 'goal_') AND status = 'queued' RETURNING id, kind, input, lease_token, agent_slug`;
    for (const job of jobs) {
      const step = job.kind.slice(5) as string;
      const said = say(step, job.input);
      const [run] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${job.id}, ${job.agent_slug}, 'test', ${`model-${step}`}, 't', 't', 'succeeded', clock_timestamp()) RETURNING id`;
      if (said !== null) {
        const [{ ok }] = await s()<[{ ok: boolean }]>`SELECT harness.goal_done(${job.id}, ${job.lease_token}, ${run!.id}, ${s().json({ ...right(step, job.input), ...said } as never)}) AS ok`;
        expect(ok).toBe(true);
      }
      await s()`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_token = NULL, result = '{"saved": true, "done": 1}' WHERE id = ${job.id}`;
    }
    return jobs.map((j) => j.kind.slice(5) as string);
  }
  async function through(say?: Say, now = late()): Promise<string[]> {
    const steps: string[] = [];
    for (let i = 0; i < 14; i += 1) { await goalBoards.runDue(now); const done = await work(say); if (!done.length) break; steps.push(...done); }
    return steps;
  }

  beforeAll(async () => { for (const [slug, provider] of [['fact-checker', 'codex']] as const) await s().begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await tx`INSERT INTO harness.agents (slug, name, team, description, provider, model, primary_account, fallback_accounts) VALUES (${slug}, ${slug}, 'foundation', 'test', ${provider}, 'test-model', 'none', '{}') ON CONFLICT (slug) DO NOTHING`; }); });
  afterAll(async () => {
    // Another suite on this database would find these goals among the day's work.
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'goal_')`; await s()`DELETE FROM harness.goal_boards`; await s()`DELETE FROM goal_choreographies WHERE slug LIKE 'moon-goal-%'`;
    await db.sql?.end();
  });
  beforeEach(async () => {
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'goal_')`; await s()`DELETE FROM harness.goal_boards`; await s()`DELETE FROM harness.content_marks WHERE game = 'guess-the-goal'`; await s()`DELETE FROM harness.events WHERE type = 'goal_boards'`;
    await s()`DELETE FROM goal_choreographies WHERE slug LIKE 'moon-goal-%'`; await s()`UPDATE goal_choreographies SET status = 'archived'`;
    // Another number each time: a server looks for a day's goals once.
    perDay += 1;
    await set('goals.on', true); await set('goals.per_day', perDay);
    agentWork.clearCache();
  });

  it('does nothing while its switch is off', async () => {
    const id = await add();
    await set('goals.on', false);
    expect(await goalBoards.runDue(late())).toBeNull();
    expect(await line(id)).toBeUndefined();
  });

  it('takes a goal through its three steps to a person, who puts it in the game and can take it out again', async () => {
    const id = await add();
    expect(await through()).toEqual(['draw', 'check', 'facts']);
    const waiting = await line(id);
    expect(waiting).toMatchObject({ state: 'waiting', rounds: 1 });
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: [...DRAWN.steps] });
    const [card] = (await goalBoards.view()).cards;
    expect(card).toMatchObject({ state: 'waiting', scorer: 'Vexo Lunardi', close: { drawn: 8, checked: 9 }, board: { start: 2, goal: 4.5 }, leftOut: [], sources: ['https://records.moonleague.org/cup'] });
    expect(await decide(waiting.id, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
    expect(await goalNow(id)).toMatchObject({ status: 'published', steps: NEW_STEPS });
    await expect(decide(waiting.id, { action: 'refuse' }, 'Another')).rejects.toThrow('decided on this goal already');
    await undo(waiting.id);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: DRAWN.steps, fun_fact: invented().fun_fact });
    // It was in the game and somebody took it out: the line does not offer it again by itself.
    expect(await through(undefined, late(1))).toEqual([]);
  });

  it('goes on to its next step between two rounds, but no new goal is taken then', async () => {
    const id = await add();
    expect(await goalBoards.moveOn()).toBe(0);
    await goalBoards.runDue(late());
    const later = await add();
    for (const step of ['draw', 'check', 'facts']) { expect(await work()).toEqual([step]); await goalBoards.moveOn(); }
    expect((await line(id)).state).toBe('waiting');
    expect(await line(later)).toBeUndefined();
    await decide((await line(id)).id, { action: 'again', note: 'The keeper dives the other way' }, 'Moon editor');
    await set('goals.on', false);
    expect(await goalBoards.moveOn()).toBe(0);
    await set('goals.on', true);
    expect(await goalBoards.moveOn()).toBe(1);
    expect(await work()).toEqual(['draw']);
  });

  it('is drawn again with the note of the one who looked at it', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await expect(decide(row, { action: 'again' }, 'Moon editor')).rejects.toThrow('Say what is not right');
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Moon editor');
    let asked: J | undefined;
    expect(await through((step, input) => { if (step === 'draw') asked = input; return undefined; })).toEqual(['draw', 'check', 'facts']);
    expect(asked).toMatchObject({ before: { measured: true }, fixes: ['Moon editor looked at it next to the clip: The keeper dives the other way'], clip: 'https://media.example.org/moon.mp4' });
    expect((await line(id)).state).toBe('waiting');
  });

  it('leaves out a line nobody could prove, and puts it back with the old board', async () => {
    const id = await add();
    await through((step, input) => step === 'facts' ? { items: [{ claims: input.items[0].claims.map((_: unknown, i: number) => ({ c: i + 1, verdict: i === 1 ? 'unsure' : 'true', is: '', url: 'https://records.moonleague.org/cup', seen: true })) }] } : undefined);
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    expect((await goalNow(id)).fun_fact).toBeNull();
    expect((await goalNow(id)).bonus).not.toBeNull();
    await undo(row);
    expect((await goalNow(id)).fun_fact).toEqual(invented().fun_fact);
  });

  it('takes only goals with a clip and all languages, new ones before those in the game, and not too many', async () => {
    const live = await add({ status: 'published' });
    const drafts = [await add(), await add({ source: 'seed' } as never), await add(), await add(), await add()];
    const noClip = await add({ mirrored_url: null }); const noWords = await add({ fun_fact: { en: 'Only in English, sadly.' } }); const bad = await add();
    await callBad(bad);
    await set('goals.per_day', 3);
    await goalBoards.runDue(late());
    const taken = (await s()<J[]>`SELECT goal_id FROM harness.goal_boards`).map((r) => r.goal_id);
    expect(taken).toHaveLength(3);
    expect(taken).toContain(drafts[1]);
    for (const id of [live, noClip, noWords, bad]) expect(taken).not.toContain(id);
    expect((await goalBoards.view()).stock).toMatchObject({ live: 1, next: 3, notReady: 1, noClip: 1 });
  });

  it('tries a clip that does not show the goal only once, and another clip again', async () => {
    const id = await add();
    await through((step) => (step === 'draw' ? { no_footage: 'Only the celebration' } : undefined));
    expect(await line(id)).toMatchObject({ state: 'no_clip', reason: 'Only the celebration' });
    expect(await through(undefined, late(1))).toEqual([]);
    let asked: J | undefined;
    await decide((await line(id)).id, { action: 'again', note: 'The goal is there, after 12 seconds' }, 'Moon editor');
    await through((step, input) => { if (step === 'draw') asked = input; return step === 'draw' ? { no_footage: 'Still only the celebration' } : undefined; });
    expect(asked).toMatchObject({ fixes: ['Moon editor looked at it next to the clip: The goal is there, after 12 seconds'] });
    expect(asked).not.toHaveProperty('before');
    await s()`UPDATE goal_choreographies SET mirrored_url = 'https://media.example.org/better.mp4' WHERE id = ${id}`;
    expect(await through(undefined, late(2))).toEqual(['draw', 'check', 'facts']);
  });

  it('asks again when a job brings nothing, and lets go after three', async () => {
    const id = await add();
    expect(await through(() => null)).toEqual(['draw', 'draw', 'draw']);
    expect(await line(id)).toMatchObject({ state: 'dropped', said: { silent: true } });
  });

  it('does not put a goal in the game that changed under it', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await s()`UPDATE goal_choreographies SET mirrored_url = 'https://media.example.org/other.mp4' WHERE id = ${id}`;
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('another clip');
    await s()`UPDATE goal_choreographies SET mirrored_url = 'https://media.example.org/moon.mp4', title = '{"en": "Only English"}' WHERE id = ${id}`;
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('Its texts are missing in');
    expect((await goalNow(id)).status).toBe('draft');
  });

  it('takes one out that somebody calls bad after it went in, as it was before', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    expect(await goalBoards.tidy()).toBe(0);
    await callBad(id);
    expect(await goalBoards.tidy()).toBe(1);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: [...DRAWN.steps] });
    expect(await line(id)).toMatchObject({ state: 'undone', decided_by: 'Moon editor called it bad' });
  });

  it('does not bring the old board back to players when a goal that was in the game before is taken out', async () => {
    const id = await add({ status: 'published' });
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await s()`UPDATE goal_choreographies SET fun_fact = jsonb_set(fun_fact, '{ka}', '"put right by hand"') WHERE id = ${id}`;
    await undo(row);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: [...DRAWN.steps], fun_fact: { ka: 'put right by hand', en: 'He played the match with a broken helmet.' } });
  });

  it('takes a decision only on the drawing the person looked at', async () => {
    const id = await add();
    await through();
    const { id: row, updated_at: seen } = await line(id);
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Another editor');
    await through();
    await expect(decide(row, { action: 'publish', at: seen.toISOString() }, 'Moon editor')).rejects.toThrow('Look at it once more');
    expect((await goalNow(id)).status).toBe('draft');
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('takes one out only for somebody who sees the drawing that is in the game', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    const seen = (await line(id)).updated_at.toISOString();
    await undo(row);
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Another editor');
    await through();
    await decide(row, { action: 'publish' }, 'Another editor');
    await expect(undo(row, seen)).rejects.toThrow('Look at it once more');
    expect((await goalNow(id)).status).toBe('published');
  });

  it('checks the words again when they change after the check, and never puts unchecked ones in the game', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    const words = (en: string) => s()`UPDATE goal_choreographies SET fun_fact = fun_fact || ${s().json({ en })} WHERE id = ${id}`;
    await words('The ball is still on the moon.');
    await expect(decide(row, { action: 'publish' }, 'Moon editor')).rejects.toThrow('checks them once more');
    expect((await goalNow(id)).status).toBe('draft');
    expect(await goalBoards.moveOn()).toBe(1);
    expect(await line(id)).toMatchObject({ state: 'facts', lost: 0 });
    // They change while the checker reads them: its answer is about the old ones.
    await words('The ball came back from the moon.');
    expect(await work()).toEqual(['facts']);
    expect(await goalBoards.moveOn()).toBe(1);
    const [job] = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'goal_facts' AND status = 'queued'`;
    expect(JSON.stringify(job!.input)).toContain('came back from the moon');
    await work();
    await goalBoards.moveOn();
    expect((await line(id)).state).toBe('waiting');
    expect(await decide(row, { action: 'publish' }, 'Moon editor')).toEqual({ state: 'live' });
  });

  it('does not put in one that somebody called bad while it waited', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await callBad(id);
    await expect(decide(row, { action: 'publish' }, 'Another editor')).rejects.toThrow('Moon editor called this goal bad');
    await s()`UPDATE harness.content_marks SET settled_at = now() WHERE item_id = ${id}`;
    expect(await decide(row, { action: 'publish' }, 'Another editor')).toEqual({ state: 'live' });
  });

  it('comes back into the game after somebody called it bad, once it is drawn again', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await callBad(id);
    await goalBoards.tidy();
    expect((await goalNow(id)).status).toBe('draft');
    await decide(row, { action: 'again', note: 'The keeper dives the other way' }, 'Another editor');
    await through();
    expect(await decide(row, { action: 'publish' }, 'Another editor')).toEqual({ state: 'live' });
    expect(await goalBoards.tidy()).toBe(0);
  });

  it('forgets why it was turned down when it is drawn again', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'refuse', note: 'The wrong foot' }, 'Moon editor');
    expect((await line(id)).said).toMatchObject({ person: true });
    await decide(row, { action: 'again', note: 'Draw the left foot' }, 'Moon editor');
    const { said } = await line(id);
    expect(said).not.toHaveProperty('person'); expect(said).not.toHaveProperty('ended');
  });

  it('gives a lost job again only at the half-hour round, so a short outage does not use up the tries', async () => {
    const id = await add();
    await goalBoards.runDue(late());
    await work(() => null);
    for (let i = 0; i < 4; i += 1) expect(await goalBoards.moveOn()).toBe(0);
    expect(await line(id)).toMatchObject({ state: 'draw', lost: 1 });
    await goalBoards.runDue(late());
    expect(await work()).toEqual(['draw']);
    expect(await goalBoards.moveOn()).toBe(1);
  });

  it('does not take a goal whose own details the game refuses', async () => {
    const id = await add();
    await s()`UPDATE goal_choreographies SET options = options || jsonb_build_array(options -> 0) WHERE id = ${id}`;
    expect(await through()).toEqual([]);
    expect((await goalBoards.view()).stock).toMatchObject({ next: 0, notReady: 1 });
  });

  it('knows when a person took one out some other way', async () => {
    const id = await add();
    await through();
    await decide((await line(id)).id, { action: 'publish' }, 'Moon editor');
    await s()`UPDATE goal_choreographies SET status = 'archived' WHERE id = ${id}`;
    await goalBoards.tidy();
    expect(await line(id)).toMatchObject({ state: 'undone', decided_by: 'by hand' });
  });

  it('leaves a person’s own changes alone when it takes one out', async () => {
    const id = await add();
    await through();
    const { id: row } = await line(id);
    await decide(row, { action: 'publish' }, 'Moon editor');
    await s()`UPDATE goal_choreographies SET steps = ${s().json(DRAWN.steps.map((x) => ({ ...x, duration: 2 })) as never)} WHERE id = ${id}`;
    await undo(row);
    expect(await goalNow(id)).toMatchObject({ status: 'draft', steps: DRAWN.steps.map((x) => ({ ...x, duration: 2 })) });
  });

  it('shows in HQ what each agent made and what the day brought', async () => {
    const id = await add();
    await through();
    const { outputs } = await agentWork.latest('goal-analyst');
    expect(outputs[0]).toMatchObject({ game: 'guess-the-goal', shelf: 'goals', verdict: 'Drawn', tone: 'good', why: 'Seen from the main camera', item: { id } });
    const day = await madeToday.view({ page: 0, game: 'guess-the-goal' });
    expect(day.counts).toMatchObject({ all: 1, person: 1 });
    expect(day.items[0]!.steps.map((x) => [x.key, x.state])).toEqual([['write', 'done'], ['facts', 'done'], ['quality', 'done'], ['languages', 'none'], ['game', 'waits']]);
  });
});

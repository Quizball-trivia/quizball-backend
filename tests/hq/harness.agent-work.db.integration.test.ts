import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
const member = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: member } }));

const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { agentWork } = await import('../../src/modules/harness/harness.agent-work.js');
const { contentMarks, setMarkBodySchema } = await import('../../src/modules/harness/harness.marks.js');

const TOKEN = '00000000-0000-4000-8000-000000000001';
const payload = (name: string) => ({ prompt: { en: `Which moon is ${name}?` }, options: [{ text: { en: 'Zorb' }, is_correct: true }, { text: { en: 'Blip' }, is_correct: false }] });
/** A job and the run that did it. */
async function ran(agent: string, kind: string, over: { status?: string; result?: object | null; input?: object; item?: string; hours?: number; error?: string; model?: string } = {}): Promise<string> {
  const { status = 'done', result = {}, input = {}, item = null, hours = 1, error = null, model = 'gpt-9-sol' } = over;
  const at = new Date(Date.now() - hours * 3_600_000);
  const running = status === 'running';
  const [{ id }] = await db.sql<Array<{ id: string }>>`
    INSERT INTO harness.jobs (kind, agent_slug, item_id, status, input, result, error, started_at, finished_at, lease_token, lease_until)
    VALUES (${kind}, ${agent}, ${item}, ${status}, ${db.sql.json(input as never)}, ${result ? db.sql.json(result as never) : null}, ${error}, ${at}, ${running ? null : at}, ${TOKEN}, now() + interval '5 minutes') RETURNING id`;
  await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${id!}, ${agent}, ${model.startsWith('claude') ? 'claude' : 'codex'}, ${model}, 'v', 'w', ${running ? 'running' : status === 'failed' ? 'failed' : 'succeeded'}, ${at})`;
  return id!;
}

describe.skipIf(!url)('what the agents made, from the database', () => {
  let item = '';
  const clean = async () => {
    await db.sql`DELETE FROM harness.runs`;
    await db.sql`DELETE FROM harness.jobs`;
    await db.sql`DELETE FROM harness.items`;
    await db.sql`DELETE FROM harness.quality_readings`;
    await db.sql`DELETE FROM harness.content_marks`;
  };
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3 });
    await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-test', 'codex', 'Moon', 'MOON_TEST') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.contracts (mode, version, body) VALUES ('moon', 1, '{}') ON CONFLICT DO NOTHING`;
    for (const [slug, team] of [['fact-checker', 'checking'], ['investor-test', 'foundation'], ['quality-reader', 'foundation']] as const) {
      await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES (${slug}, ${slug}, ${team}, 'codex', 'gpt-9-sol', 'moon-test') ON CONFLICT DO NOTHING`;
    }
  });
  afterAll(async () => {
    await clean();
    await db.sql`DELETE FROM harness.agents WHERE slug IN ('fact-checker', 'investor-test')`;
    await db.sql`DELETE FROM harness.accounts WHERE id = 'moon-test'`;
    await db.sql`DELETE FROM harness.contracts WHERE mode = 'moon'`;
    await db.sql.end();
  });
  beforeEach(async () => {
    await clean();
    agentWork.clearCache();
    member.mockReset().mockResolvedValue({ kind: 'human', status: 'active', id: 'm1', name: 'Tester' });
    [{ id: item }] = await db.sql<[{ id: string }]>`INSERT INTO harness.items (mode, contract_version, difficulty, payload) VALUES ('moon', 1, 'hard', ${db.sql.json(payload('green'))}) RETURNING id`;
  });

  it('counts a job once however often it was tried, and only the last day', async () => {
    const id = await ran('fact-checker', 'fact_check', { item, model: 'claude-opus-9', hours: 0.1 });
    await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${id}, 'fact-checker', 'codex', 'gpt-9-sol', 'v', 'w', 'failed', now() - interval '2 hours')`;
    await ran('fact-checker', 'fact_check', { item, result: { stale: true } });
    await ran('fact-checker', 'fact_check', { item, hours: 30 });
    await ran('fact-checker', 'fact_check', { item, status: 'failed', result: null, error: 'timed out', hours: 3 });
    await ran('fact-checker', 'fact_check', { item, status: 'running', result: null, hours: 0, model: 'claude-opus-9' });
    await ran('quality-reader', 'quality_read', { input: { items: [], name: 'Moons' }, result: { saved: true, read: 20, doubts: 1 } });
    await ran('quality-reader', 'quality_read', { input: { items: [] }, result: { saved: true } });
    const view = await agentWork.view();
    expect(view.agents.find((a) => a.agent === 'fact-checker')).toMatchObject({ made: [{ n: 1, word: 'question checked' }], failed: 1, failing: null, model: 'claude-opus-9', standIn: true, now: [{ doing: 'Checking the facts of a question', game: 'zone-match' }] });
    await ran('fact-checker', 'make', { item, result: { revised: item, issues: 0, duplicate: false } });
    await ran('fact-checker', 'answer_hunt', { input: { hunt: 'h1', step: 'hunt', questions: [{}] }, result: { answers: 7 } });
    await ran('fact-checker', 'answer_hunt', { input: { hunt: 'h1', step: 'check', claims: [{}, {}] }, result: { answers: 2 } });
    agentWork.clearCache();
    expect((await agentWork.view()).agents.find((a) => a.agent === 'fact-checker')!.made).toEqual([{ sort: 'check', n: 7, word: 'answers tried' }, { sort: 'check', n: 2, word: 'refused answers checked' }, { sort: 'check', n: 1, word: 'question checked' }, { sort: 'write', n: 1, word: 'question fixed' }]);
    expect(view.agents.find((a) => a.agent === 'quality-reader')).toMatchObject({ made: [{ n: 20, word: 'questions read' }], now: [] });
    expect(view).toMatchObject({ made: { write: 0, check: 21 }, failed: 1 });
  });

  it('remembers a failure until a job goes well again, however long ago it was', async () => {
    await ran('fact-checker', 'fact_check', { item, hours: 90 });
    await ran('fact-checker', 'fact_check', { item, status: 'failed', result: null, error: 'timed out', hours: 80 });
    const of = async () => { agentWork.clearCache(); return (await agentWork.view()).agents.find((a) => a.agent === 'fact-checker'); };
    expect(await of()).toMatchObject({ made: [], failed: 0, failing: expect.any(String) });
    await ran('fact-checker', 'fact_check', { item, hours: 70 });
    expect(await of()).toMatchObject({ made: [], failing: null });
  });

  it('shows no work about investors', async () => {
    const [{ id }] = await db.sql<[{ id: string }]>`INSERT INTO harness.asks (message) VALUES ('hello there') RETURNING id`;
    const [{ id: job }] = await db.sql<[{ id: string }]>`INSERT INTO harness.jobs (kind, agent_slug, ask_id, status, result, finished_at) VALUES ('outreach_write', 'investor-test', ${id}, 'done', '{"written": 3}', now()) RETURNING id`;
    await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${job}, 'investor-test', 'codex', 'gpt-9-sol', 'v', 'w', 'succeeded')`;
    expect((await agentWork.view()).agents).toEqual([]);
    expect(await agentWork.latest('investor-test')).toEqual({ agent: 'investor-test', outputs: [] });
    await db.sql`DELETE FROM harness.asks WHERE id = ${id}`;
  });

  it('shows the ten latest things with the word on each and the team’s marks', async () => {
    const id = await ran('fact-checker', 'fact_check', { item });
    await db.sql`INSERT INTO harness.verdicts (item_id, job_id, item_version, agent_slug, kind, decision, issues) VALUES (${item}, ${id}, 0, 'fact-checker', 'fact', 'reject', '[{"problem": "Two moons are green"}]')`;
    await db.sql`UPDATE harness.items SET stage = 'rejected' WHERE id = ${item}`;
    await contentMarks.set('ranked', 'refused', setMarkBodySchema.parse({ itemId: item, mark: 'good', title: 'Which moon is green?' }), 'u');
    const { outputs } = await agentWork.latest('fact-checker', 'u');
    expect(outputs).toMatchObject([{ verdict: 'Thrown out', why: 'Two moons are green', shelf: 'refused', item: { id: item, title: 'Which moon is green?', marks: [{ mark: 'good', mine: true }] } }]);
    // The next person gets the same work from the cache, and not the first one's own mark as theirs.
    member.mockResolvedValue({ kind: 'human', status: 'active', id: 'm2', name: 'Second' });
    expect((await agentWork.latest('fact-checker', 'u2')).outputs[0]!.item.marks).toMatchObject([{ by: 'Tester', mine: false }]);

    const ids = Array.from({ length: 14 }, (_, i) => `q${i}`);
    for (const q of ids) await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, verdict, model) VALUES ('duels', 'duel', ${q}, 'Zorb', 'good', 'm')`;
    await ran('quality-reader', 'quality_read', { input: { game: 'duels', shelf: 'duel', items: ids.map((q) => ({ id: q })) }, result: { read: 14 } });
    const read = (await agentWork.latest('quality-reader', 'u')).outputs;
    expect(read).toHaveLength(10);
    expect(read[0]).toMatchObject({ verdict: 'Good', game: 'duels', item: { marks: [] } });
  });
});

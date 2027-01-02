import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** The second half is opt-in, on real PostgreSQL with every migration: ANSWER_TESTER_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_answers */
const member = vi.hoisted(() => ({ now: { id: 'm1', name: 'Tester', kind: 'human', status: 'active' } }));
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: async () => member.now } }));
// Two invented games: one keeps its answers in a question of the bank, the other works them out from facts.
const trial = vi.hoisted(() => ({ games: [] as unknown[] }));
vi.mock('../../src/modules/harness/harness.answer-trial.games.js', () => ({ get TRIAL_GAMES() { return trial.games; } }));
const url = process.env.ANSWER_TESTER_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

/** Who writes an answer's name in every language. */
const writing = vi.hoisted(() => ({ now: null as ((name: string) => Record<string, string> | null) | null, asked: 0 }));
vi.mock('../../src/modules/open-answers/open-answers.names.js', () => ({ writeNames: async (_: unknown, name: string) => { writing.asked += 1; return writing.now?.(name) ?? null; } }));
const names = vi.hoisted(() => ({ now: { holders: () => [], pending: () => false, spelled: () => [] } as object | null }));
vi.mock('../../src/modules/footballers/footballers.names.js', async (original) => { const real = await original<typeof import('../../src/modules/footballers/footballers.names.js')>(); return { ...real, currentFootballerNames: () => names.now }; });
const { answerTester, causeOf, heldBack, nextGames, verdictOf } = await import('../../src/modules/harness/harness.answer-tester.js');
const { answerAdds, bankList, edit } = await import('../../src/modules/harness/harness.answer-adds.js');
type Change = import('../../src/modules/harness/harness.answer-adds.js').Change;
type ToAdd = import('../../src/modules/harness/harness.answer-adds.js').ToAdd;
type Trial = import('../../src/modules/harness/harness.answer-trial.js').Trial;

const NOBODY = names.now;
const yes = (means: string | null = 'Zed Vexor'): Trial => ({ verdict: 'accepted', means, note: '' });
const no = (means: string | null = null): Trial => ({ verdict: 'refused', means, note: '' });
const unclear: Trial = { verdict: 'unclear', means: null, note: '' };

describe('what a refusal means', () => {
  const form = (typed: string, said: Trial) => ({ typed, said });
  it('is nothing when the game takes every way of writing it, or asks for the full name', () => {
    expect(causeOf('many', yes(), [form('Vexor', yes()), form('Zed', unclear)])).toBeNull();
    expect(causeOf('many', unclear, [])).toBeNull();
  });
  it('is a spelling when the game takes the answer another way', () => {
    expect(causeOf('one', yes(), [form('Vexxor', no()), form('Vexor', yes())])).toEqual({ cause: 'spelling', forms: ['Vexxor'], means: 'Zed Vexor' });
  });
  it('is not a spelling when only a part of the name is taken: that part may be another man', () => {
    const marco = [form('Brindle', yes('Teo Brindle')), form('M. Brindle', no()), form('Marko Brindle', no())];
    expect(causeOf('one', no(), marco)).toEqual({ cause: 'other_answer', forms: [], means: null });
    expect(causeOf('closed', no(), [form('Vexor', yes())])?.cause).toBe('not_on_list');
    expect(causeOf('many', unclear, marco)).toBeNull();
  });
  it('is told apart by the kind of question and by whether the game knows the name', () => {
    expect(causeOf('one', no(), [])?.cause).toBe('other_answer');
    expect(causeOf('closed', no('Pell'), [])?.cause).toBe('not_on_list');
    expect(causeOf('many', no('Pell'), [form('Pell', no())])).toEqual({ cause: 'missing', forms: [], means: 'Pell' });
    expect(causeOf('many', no(), [])?.cause).toBe('unknown_name');
    expect(causeOf('many', { ...no(), known: true }, [])?.cause).toBe('missing');
    expect(causeOf('many', { verdict: 'no_data', means: 'Pell', note: '' }, [])?.cause).toBe('no_data');
  });
  it('is a gap when only the live check could still take it', () => {
    const left: Trial = { verdict: 'unclear', means: null, note: '', unlisted: true };
    expect(causeOf('many', left, [])).toEqual({ cause: 'unknown_name', forms: [], means: null });
    expect(causeOf('many', yes('Mossford'), [form('Mossies', left), form('Mossford FC', yes('Mossford'))])).toEqual({ cause: 'spelling', forms: ['Mossies'], means: 'Mossford' });
  });
});

describe('what the checker’s word makes of it', () => {
  const said = (over: object) => ({ n: 1, fits: 'yes' as const, forms: [], proved: true, conditions: 1, page: 'https://moon.example/pell' as string | null, quote: null, why: '', ...over });
  it('takes an answer only with a page our code has read', () => {
    expect(verdictOf({ forms: [], needs: 1 }, said({})).verdict).toBe('right');
    // Asked before the conditions were counted, or proved by a worker that does not count them.
    expect(verdictOf({ forms: [] }, said({})).verdict).toBe('unsure');
    expect(verdictOf({ forms: [], needs: 1 }, said({ conditions: 0 })).verdict).toBe('unsure');
    expect(verdictOf({ forms: [], needs: 1 }, said({ proved: false })).verdict).toBe('unsure');
    expect(verdictOf({ forms: [] }, said({ fits: 'no' })).verdict).toBe('wrong');
    expect(verdictOf({ forms: [] }, undefined).verdict).toBe('unsure');
  });
  it('takes no answer proved for fewer conditions than its question has', () => {
    expect(verdictOf({ forms: [], needs: 2 }, said({})).verdict).toBe('unsure');
    expect(verdictOf({ forms: [], needs: 2 }, said({ conditions: 2 })).verdict).toBe('right');
  });
  it('takes no spelling of an answer the checker is unsure of', () => {
    expect(verdictOf({ forms: ['Vexxor'] }, said({ fits: 'unsure', forms: ['Vexxor'] })).verdict).toBe('unsure');
  });
  it('keeps the spellings it knows, and never one it was not asked about', () => {
    expect(verdictOf({ forms: ['Vexxor', 'Wexor'] }, said({ forms: ['Wexor', 'Pell'], proved: false }))).toEqual({ verdict: 'right', forms: ['Wexor'] });
    expect(verdictOf({ forms: ['Vexxor'] }, said({ forms: [] })).verdict).toBe('wrong');
    expect(verdictOf({ forms: ['Vexxor'] }, said({ fits: 'no', forms: ['Vexxor'] })).verdict).toBe('wrong');
    expect(verdictOf({ forms: [], needs: 1 }, said({ page: null })).verdict).toBe('unsure');
  });
});

it('holds back a spelling that is somebody else’s name, and one nobody can look up yet', () => {
  const holders: Record<string, string[]> = { 'Zed Vexor': ['p1'], Vexxor: ['p1', 'p2'], 'Zed Pell': ['p2'] };
  const find = (...forms: string[]) => ({ answer: 'Zed Vexor', forms });
  try {
    names.now = { holders: (t: string) => holders[t] ?? [], pending: (t: string) => t === 'Wexor', spelled: () => [] };
    expect(heldBack(find('Vexxor', 'Zeddy'), null)).toBeNull();
    expect(heldBack(find('Vexxor', 'Zed Pell'), null)).toMatch(/another footballer/);
    expect(heldBack(find('Wexor'), null)).toMatch(/loading/);
    expect(heldBack(find(), null)).toBeNull();
    // A Russian name says nothing until the Russian names are there.
    names.now = { ...names.now, russian: () => false };
    expect(heldBack(find('Зед Пелл'), null)).toMatch(/loading/);
    expect(heldBack(find('Zeddy'), null)).toBeNull();
    names.now = null;
    expect(heldBack(find('Zeddy'), null)).toMatch(/loading/);
    expect(heldBack(find(), null)).toMatch(/loading/);
    // Nor a Greek one without the Greek names, nor any without the list of spellings.
    names.now = { holders: (t: string) => holders[t] ?? [], pending: () => false, spelled: () => [] };
    expect(heldBack(find('Ζεντ Πελ'), null)).toMatch(/loading/);
    names.now = { ...names.now, greek: true };
    expect(heldBack(find('Ζεντ Πελ'), null)).toBeNull();
    names.now = { ...names.now, spelled: undefined };
    expect(heldBack(find('Zeddy'), null)).toMatch(/loading/);
    // Another man's name without its space, and another man's surname alone.
    names.now = { ...names.now, spelled: () => [], surnamed: (t: string) => (t.endsWith('Pell') ? ['p2'] : t === 'Vexor' ? ['p1', 'p3'] : []) };
    expect(heldBack(find('ZedPell'), null)).toMatch(/another footballer/);
    expect(heldBack(find('Pell'), null)).toMatch(/another footballer/);
    expect(heldBack(find('de Pell'), null)).toMatch(/another footballer/);
    expect(heldBack(find('Vexor'), null)).toBeNull();
    expect(heldBack({ answer: 'Mossford', forms: ['Pell'] }, null)).toBeNull();
    expect(heldBack({ answer: 'Ool Unknown', forms: ['Pell'] }, null, true)).toMatch(/another footballer/);
    expect(heldBack({ answer: 'Mossford', forms: ['Mossies'] }, null)).toBeNull();
    // The game calls two brothers by one word: his whole name says which he is.
    names.now = { holders: (t: string) => ({ Vexor: ['p1', 'p2'], 'Zed Vexor': ['p1'], 'Yad Vexor': ['p2'] } as Record<string, string[]>)[t] ?? [], pending: () => false, spelled: () => [] };
    expect(heldBack(find('Yad Vexor'), 'Vexor')).toMatch(/another footballer/);
    expect(heldBack(find('Zeddy'), 'Vexor')).toBeNull();
    // Another man's name in the list of spellings only.
    names.now = { ...names.now, spelled: (t: string) => (t === 'Zeddy' ? ['p2'] : []) };
    expect(heldBack(find('Zeddy'), null)).toMatch(/another footballer/);
  } finally { names.now = NOBODY; }
});

it('gives each game one turn a day, the longest untouched first', () => {
  const midnight = new Date('2030-01-02T20:00:00Z');
  const last = new Map([['a', new Date('2030-01-02T21:00:00Z')], ['b', new Date('2030-01-02T10:00:00Z')], ['c', new Date('2030-01-01T10:00:00Z')]]);
  expect(nextGames(['a', 'b', 'c', 'd'], last, midnight)).toEqual(['d', 'c', 'b']);
});

it('puts a text in a list once and takes out exactly what it put in', () => {
  const payload = { accepted_answers: ['Zed'], slots: [{ id: 's1', accepted_answers: ['Pell'] }], answer_groups: [{ id: 'g:1', accepted_answers: ['Dru'] }] };
  const items = bankList(payload, 'answer')!;
  expect(edit(items, ['Zed', 'Vexxor'], 'add')).toEqual(['Vexxor']);
  expect(payload.accepted_answers).toEqual(['Zed', 'Vexxor']);
  expect(edit(items, ['Vexxor'], 'remove')).toEqual(['Vexxor']);
  expect(payload.accepted_answers).toEqual(['Zed']);
  expect(bankList(payload, 'slot:s1')).toEqual(['Pell']);
  expect(bankList(payload, 'group:g:1')).toEqual(['Dru']);
  expect([bankList(payload, 'slot:s2'), bankList(payload, 'elsewhere')]).toEqual([null, null]);
});

describe.skipIf(!url)('on real Postgres', { timeout: 30_000 }, () => {
  const Q = '11111111-1111-4111-8111-111111111111';
  // 10:00 in Tbilisi.
  const NOW = new Date(new Date().toISOString().slice(0, 10) + 'T06:00:00Z');
  const rule = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${`answer_tester.${key}`}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const accepted = async () => (await db.sql<Array<{ a: string[] }>>`SELECT payload -> 'accepted_answers' AS a FROM question_payloads WHERE question_id = ${Q}`)[0]!.a;
  const hunts = () => db.sql<Array<{ game: string; step: string; result: object | null; error: string | null }>>`SELECT game, step, result, error FROM harness.answer_hunts ORDER BY number`;
  const finds = () => db.sql<Array<{ id: string; answer: string; forms: string[]; cause: string; verdict: string; state: string; note: string }>>`SELECT id, answer, forms, cause, verdict, state, note FROM harness.answer_finds ORDER BY answer`;
  const waiting = async () => (await db.sql<Array<{ id: string; agent_slug: string; input: Record<string, unknown> }>>`SELECT id, agent_slug, input FROM harness.jobs WHERE kind = 'answer_hunt' AND status = 'queued' ORDER BY created_at`);
  /** The worker takes the job, asks its model and saves the answer. */
  const answer = async (id: string, items: object[], over: { token?: string; status?: string } = {}) => {
    const [job] = await db.sql<Array<{ token: string; agent_slug: string }>>`UPDATE harness.jobs SET status = 'running', started_at = now() - interval '1 minute', lease_owner = 'w', lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes' WHERE id = ${id} RETURNING lease_token AS token, agent_slug`;
    const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, account_id, worker, status, started_at) VALUES (${id}, ${job!.agent_slug}, 'claude', 'invented-model', 'v1', 'a', 'w', ${over.status ?? 'succeeded'}, now()) RETURNING id`;
    const [r] = await db.sql<Array<{ ok: boolean }>>`SELECT harness.answer_hunt_done(${id}, ${over.token ?? job!.token}, ${run!.id}, ${db.sql.json(items as never)}) AS ok`;
    if (r!.ok) await db.sql`UPDATE harness.jobs SET status = 'done', lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${id}`;
    return r!.ok;
  };
  const bankGame = (take = true) => ({
    id: 'career-path', name: 'Pebble Path', about: 'Name the pebble.', people: false,
    list: async () => [{ id: `${Q}:answer`, day: null, title: 'Zed Vexor' }],
    open: async () => ({ id: `${Q}:answer`, day: null, title: 'Zed Vexor', kind: 'one', ask: 'Which pebble rolled from Moon to Mars?', total: 1, answers: await accepted(), judge: async (t: string) => (take && (await accepted()).includes(t) ? yes() : t === 'Zed Vexor' ? yes() : no()) }),
  });
  const BOTH = [{ say: 'He was on the Moon.', names: ['Moon'] }, { say: 'He was on Mars.', names: ['Mars'] }];
  const factGame = { id: 'tic-tac-toe', name: 'Moon Grid', about: 'Two conditions.', people: false, list: async () => [{ id: 'b:1', day: null, title: 'Moon and Mars' }], open: async () => ({ id: 'b:1', day: null, title: 'Moon and Mars', kind: 'many', ask: 'Name who was on both.', conditions: BOTH, total: 1, answers: ['Dru'], judge: (t: string) => (t === 'Dru' ? yes('Dru') : no(t === 'Pell' ? 'Pell' : null)) }) };

  beforeAll(() => { db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }); });
  const clean = async () => {
    await db.sql`DELETE FROM harness.runs WHERE agent_slug IN ('answer-tester', 'answer-tester-check')`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'answer_hunt'`;
    await db.sql`DELETE FROM harness.answer_finds`;
    await db.sql`DELETE FROM harness.answer_hunts`;
    await db.sql`DELETE FROM question_payloads WHERE question_id = ${Q}`;
    await rule('on', false);
    await rule('recheck', false);
    await rule('add', false);
  };
  afterAll(async () => { if (!db.sql) return; await clean(); await db.sql.end(); });
  beforeEach(async () => {
    await clean();
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${Q}, ${db.sql.json({ accepted_answers: ['Zed Vexor'], display_answer: { en: 'Zed Vexor' } })})`;
    await rule('on', true);
    await rule('add', true);
    await rule('add_per_day', 60);
    trial.games = [bankGame()];
  });

  const hunted = [{ n: 1, answer: 'Zed Vexor', forms: ['Vexxor', 'Wexor'], page: 'https://moon.example/zed' }];
  const run = async (check: object[]) => {
    await answerTester.runDue(NOW);
    expect(await answer((await waiting())[0]!.id, hunted)).toBe(true);
    await answerTester.runDue(NOW);
    expect(await answer((await waiting())[0]!.id, check)).toBe(true);
    await answerTester.runDue(NOW);
  };
  /** The writing alone, without a find. */
  const adds = {
    async add(what: ToAdd): Promise<Change | null> {
      const plan = await answerAdds.plan(what);
      const added = plan && (await db.sql.begin((tx) => answerAdds.write(tx as never, plan, 'add')) as string[] | null);
      return added ? { ...plan, added } : null;
    },
    undo: async (change: Change) => (await db.sql.begin((tx) => answerAdds.write(tx as never, change, 'remove'))) !== null,
  };
  const ok = { n: 1, fits: 'yes', forms: ['Vexxor'], proved: false, page: null, quote: null, why: '' };

  it('requires the other maker and every control before adding a spelling, and only exports a fact', async () => {
    await rule('recheck', true);
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'refusals.on'`;
    await db.sql`UPDATE harness.policies SET value = '100' WHERE key = 'refusals.per_day'`;
    await run([ok]);
    expect(await accepted()).toEqual(['Zed Vexor']);
    await db.sql`UPDATE harness.answer_hunts SET checked_by = 'claude-two', answered_by = 'claude-one'`;
    trial.games = [bankGame(), factGame];
    await db.sql`INSERT INTO harness.answer_finds (hunt_id,game,question_id,question,answer,cause,verdict,proved,state)
      SELECT id,'tic-tac-toe','b:1','Moon and Mars','Pell','missing','right',true,'waiting' FROM harness.answer_hunts LIMIT 1`;
    await answerTester.runDue(NOW);
    const [job] = await db.sql`SELECT * FROM harness.jobs WHERE kind = 'refusal_read' AND priority = 9`;
    expect(job!.agent_slug).toBe('refusal-reader-codex');
    const votes = job!.input.items.flatMap((q: { expected?: string; answers: { typed: string; id: string }[] }) =>
      q.answers.map(({ id, typed }) => ({ id, fits: q.expected && typed !== q.expected ? 'no' : 'yes', who: typed === 'Vexxor' ? 'Zed Vexor' : typed, text: 'clear' })));
    expect(votes).toHaveLength(6);
    await db.sql`UPDATE harness.refusal_reads SET answers = ${db.sql.json(votes)}, model = 'gpt-test', answered_at = now() WHERE job_id = ${job!.id}`;
    await answerTester.runDue(NOW);
    expect(await accepted()).toEqual(['Zed Vexor', 'Vexxor']);
    expect(await answerTester.factsForProof()).toMatchObject([{ answer: 'Pell' }]);
    expect(await finds()).toMatchObject([{ state: 'waiting' }, { state: 'added' }]);
    await rule('recheck', false);
    expect(await answerTester.factsForProof()).toEqual([]);
  });

  it('does nothing while it is off, in the evening, or without its two agents', async () => {
    await rule('on', false);
    expect(await answerTester.runDue(NOW)).toBeNull();
    await rule('on', true);
    expect(await answerTester.runDue(new Date(NOW.getTime() + 12 * 3_600_000))).toBeNull();
    await db.sql`UPDATE harness.agents SET status = 'paused' WHERE slug = 'answer-tester-check'`;
    try { expect(await answerTester.runDue(NOW)).toBeNull(); } finally { await db.sql`UPDATE harness.agents SET status = 'active' WHERE slug = 'answer-tester-check'`; }
    expect(await hunts()).toEqual([]);
  });

  it('asks without our answer, checks what was refused, adds it, tries it, and can take it out again', async () => {
    expect(await answerTester.runDue(NOW)).toMatch(/Pebble Path/);
    expect(await answerTester.runDue(NOW)).toBeNull();
    const [first] = await waiting();
    expect(first).toMatchObject({ agent_slug: 'answer-tester', input: { step: 'hunt', game: 'daily-challenges', name: 'Pebble Path', questions: [{ n: 1, kind: 'one' }] } });
    expect(JSON.stringify(first!.input)).not.toContain('Vexor');
    expect(await answer(first!.id, hunted, { token: '00000000-0000-4000-8000-000000000000' })).toBe(false);
    expect(await answer(first!.id, hunted, { status: 'failed' })).toBe(false);
    expect(await answer(first!.id, hunted)).toBe(true);
    await answerTester.runDue(NOW);
    const [second] = await waiting();
    expect(second).toMatchObject({ agent_slug: 'answer-tester-check', input: { step: 'check', claims: [{ n: 1, question: 1, answer: 'Zed Vexor', forms: ['Vexxor', 'Wexor'] }] } });
    expect(JSON.stringify(second!.input)).not.toMatch(/refus|spelling/);
    expect(await answer(second!.id, [ok])).toBe(true);
    await answerTester.runDue(NOW);
    expect(await accepted()).toEqual(['Zed Vexor', 'Vexxor']);
    expect(await hunts()).toMatchObject([{ step: 'done', result: { answers: 1, accepted: 1, refused: 1, right: 1, added: 1 } }]);
    const [find] = await finds();
    expect(find).toMatchObject({ answer: 'Zed Vexor', forms: ['Vexxor'], cause: 'spelling', verdict: 'right', state: 'added' });
    // Nothing HQ's log says may tell an answer.
    expect(JSON.stringify(await db.sql`SELECT message FROM harness.events WHERE type = 'answer_tester'`)).not.toMatch(/Vex/);

    // Somebody else's change in between stays.
    await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{accepted_answers}', payload -> 'accepted_answers' || '["Zeddy"]') WHERE question_id = ${Q}`;
    expect(await answerTester.decide(find!.id, { action: 'undo' }, 'u')).toMatchObject({ state: 'undone' });
    expect(await accepted()).toEqual(['Zed Vexor', 'Zeddy']);
    await expect(answerTester.decide(find!.id, { action: 'undo' }, 'u')).rejects.toThrow(/not in the game/);
    expect(await answerTester.decide(find!.id, { action: 'add' }, 'u')).toMatchObject({ state: 'added' });
    expect(await accepted()).toEqual(['Zed Vexor', 'Zeddy', 'Vexxor']);
    // The game had its turn today.
    expect(await answerTester.runDue(NOW)).toBeNull();
  });

  it('says who works on what, on which account, and what today brought', async () => {
    await answerTester.runDue(NOW);
    expect(await answerTester.overview(NOW)).toMatchObject({ atOnce: 2, agents: [{ slug: 'answer-tester', active: true, workingOn: null, queued: 1, runsToday: 0 }, { slug: 'answer-tester-check', queued: 0 }], today: { games: 1, answers: 0 } });
    const [job] = await waiting();
    await db.sql`UPDATE harness.jobs SET status = 'running', started_at = now(), lease_owner = 'w', lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes' WHERE id = ${job!.id}`;
    const [account] = await db.sql<Array<{ id: string; label: string }>>`SELECT id, label FROM harness.accounts WHERE provider = 'claude' ORDER BY id DESC LIMIT 1`;
    const went = (status: string, ago: string) => db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, account_id, worker, status, started_at) VALUES (${job!.id}, 'answer-tester', 'claude', 'm', 'v1', ${account!.id}, 'w', ${status}, now() - ${ago}::interval)`;
    await went('running', '20 minutes');
    expect((await answerTester.overview(NOW)).agents[0]).toMatchObject({ workingOn: null, since: null });
    await went('failed', '10 minutes');
    await went('running', '1 minute');
    const [hunter] = (await answerTester.overview(new Date())).agents;
    expect(hunter).toMatchObject({ workingOn: 'Pebble Path', account: account!.label, since: expect.any(String), queued: 0 });
    expect(JSON.stringify(hunter)).not.toMatch(/@|TOKEN/);
  });

  describe('Sky Shot, whose every question is played on one day', () => {
    const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000 + 4 * 3_600_000).toISOString().slice(0, 10);
    const sky = (titles: Record<string, string>) => ({
      id: 'sky-shot', name: 'Moon Shot', about: 'Many right answers.', people: false,
      list: async () => Object.entries(titles).map(([id, title]) => ({ id, day: id.slice(0, 10), title })),
      open: async (id: string) => (titles[id] ? { id, day: id.slice(0, 10), title: titles[id], kind: 'many', ask: titles[id], total: 1, answers: ['Dru'], judge: () => yes('Dru') } : null),
    });
    /** One round of the server and one hunt answered: the questions that were asked. */
    const turn = async () => {
      await answerTester.runDue(NOW);
      const [job] = await waiting();
      if (!job) return null;
      const questions = (job.input.questions as Array<{ ask: string }>).map((q) => q.ask);
      expect(await answer(job.id, questions.map((_, i) => ({ n: i + 1, answer: 'Dru', forms: [], page: null })))).toBe(true);
      return questions;
    };
    it('keeps its turn until the coming week is tried, and the other games get theirs', async () => {
      trial.games = [sky({ [`${day(1)}:0`]: 'A', [`${day(1)}:1`]: 'B', [`${day(2)}:0`]: 'C', [`${day(7)}:0`]: 'D', [`${day(8)}:0`]: 'E' }), bankGame()];
      expect(await turn()).toEqual(['A', 'B']);
      expect(await turn()).toEqual(['C', 'D']);
      // The eighth day is not due yet: the next game has its turn.
      expect(await turn()).toEqual(['Which pebble rolled from Moon to Mars?']);
      await answerTester.runDue(NOW);
      expect((await hunts()).map((h) => h.game)).toEqual(['sky-shot', 'sky-shot', 'career-path']);
    });
    it('asks again when another question stands in the place, and stops at six hunts a day', async () => {
      trial.games = [sky({ [`${day(1)}:0`]: 'A' })];
      expect(await turn()).toEqual(['A']);
      expect(await turn()).toBeNull();
      for (const other of ['B', 'C', 'D', 'E', 'F']) { trial.games = [sky({ [`${day(1)}:0`]: other })]; expect(await turn()).toEqual([other]); }
      trial.games = [sky({ [`${day(1)}:0`]: 'G' })];
      expect(await turn()).toBeNull();
    });
    it('is first in the morning, though it was the last the evening before, and takes the day that begins at 07:00', async () => {
      const one = { ...bankGame(), id: 'who-am-i' };
      trial.games = [one, sky({ [`${day(0)}:0`]: 'Begun', [`${day(1)}:0`]: 'A' }), bankGame()];
      const yesterday = new Date(NOW.getTime() - 20 * 3_600_000);
      await db.sql`INSERT INTO harness.answer_hunts (game, step, questions, created_at) VALUES ('sky-shot', 'done', '[{"id":"x","title":"x"}]', ${yesterday}), ('who-am-i', 'done', '[{"id":"x","title":"x"}]', ${new Date(yesterday.getTime() - 3_600_000)})`;
      expect(await turn()).toEqual(['A']);
      // 03:00 in Georgia: the same date's game has not begun.
      await db.sql`DELETE FROM harness.answer_hunts`; await db.sql`DELETE FROM harness.jobs WHERE kind = 'answer_hunt'`;
      await answerTester.runDue(new Date(NOW.getTime() - 7 * 3_600_000));
      expect(((await waiting())[0]!.input.questions as Array<{ ask: string }>).map((q) => q.ask)).toEqual(['Begun', 'A']);
    });
    it('says two days before which questions nobody tried', async () => {
      const { untriedSkyDays } = await import('../../src/modules/harness/harness.sky-untried.js');
      const days = [1, 2, 3].map(day);
      const put = (d: string, ...titles: string[]) => db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES (${d}, ${Number(d.slice(8)) + 900}, 1, ${db.sql.json({ prompts: titles.map((en, i) => ({ id: `q${i}`, question: { en } })) })})`;
      const tried = (step: string, ...qs: string[][]) => db.sql`INSERT INTO harness.answer_hunts (game, step, questions) VALUES ('sky-shot', ${step}, ${db.sql.json(qs.map(([id, title]) => ({ id: id!, title: title!, day: id!.slice(0, 10), kind: 'many' })))})`;
      await db.sql`DELETE FROM sky_shot_days WHERE day = ANY(${days}::date[])`;
      try {
        await put(days[0]!, 'A', 'B'); await put(days[1]!, 'C', 'D'); await put(days[2]!, 'E');
        await tried('done', [`${days[0]}:0`, 'A'], [`${days[0]}:1`, 'B']);
        // One is still being checked, the other place held another question when it was tried.
        await tried('check', [`${days[1]}:0`, 'C']); await tried('done', [`${days[1]}:1`, 'Older']);
        expect(await untriedSkyDays(db.sql as never, NOW)).toEqual([{ day: days[1], untried: 2, of: 2 }]);
        // Still said in the night before it begins.
        await tried('failed', [`${days[0]}:0`, 'A']); await db.sql`UPDATE harness.answer_hunts SET step = 'failed' WHERE step = 'done'`;
        expect((await untriedSkyDays(db.sql as never, new Date(NOW.getTime() + 17 * 3_600_000))).map((d) => d.day)).toContain(days[0]);
      } finally { await db.sql`DELETE FROM sky_shot_days WHERE day = ANY(${days}::date[])`; }
    });
  });

  describe('the Longshot of a Monday show that is still to come', () => {
    const show = '2031-01-06';
    const before = (hours: number) => new Date(Date.parse(`${show}T18:00:00Z`) - hours * 3_600_000);
    const town = (en: string, a: string[] = [], t = 1) => ({ n: { en, ka: `${en}-ka` }, a, t });
    const ask = (en: string, open = true) => ({ prompt: { ka: `${en}-ka`, en }, sky: { people: false, kind: 'other', rule: 'Any pebble town.', open, answers: [town('Mossford', ['Moss']), town('Green Vale'), town('Oolby')] } });
    const pack = (...questions: object[]) => ({ slug: 'orshabatoba', eventDate: show, rounds: [{ kind: 'true_false', questions: [{ prompt: { ka: 'x', en: 'x' }, correct: 'true' }] }, { kind: 'sky_shot', questions }] });
    const store = (...questions: object[]) => db.sql`INSERT INTO wl_show_packs (slug, event_date, pack, updated_at) VALUES ('orshabatoba', ${show}, ${db.sql.json(pack(...questions) as never)}, '2031-01-01') ON CONFLICT (slug, event_date) DO UPDATE SET pack = excluded.pack, updated_at = excluded.updated_at`;
    const event = (over: { started?: boolean; status?: string }) => db.sql`INSERT INTO wl_tournaments (week_key, is_test, status, config, qualifier_starts_at) VALUES (${show}, true, ${over.status ?? 'entry_open'}, ${db.sql.json({ event_slug: 'orshabatoba', event_date: show, host_email: 'host@moon.example' })}, ${over.started ? before(0) : null})`;
    const clear = async () => { await db.sql`DELETE FROM wl_tournaments WHERE config->>'event_date' = ${show}`; await db.sql`DELETE FROM wl_show_packs WHERE event_date = ${show}`; };
    beforeEach(async () => {
      await clear();
      await store(ask('Name a pebble town'), ask('Name all pebble towns', false));
    });
    afterEach(clear);

    it('is offered by the show’s own judge until somebody starts it', async () => {
      const { TRIAL_GAMES: real } = await vi.importActual<typeof import('../../src/modules/harness/harness.answer-trial.games.js')>('../../src/modules/harness/harness.answer-trial.games.js');
      const game = real.find((g) => g.id === 'monday-show')!;
      const coming = async () => (await game.list({ from: show, limit: 60, any: true })).filter((t) => t.day === show).map((t) => [t.id, t.title]);
      expect(await coming()).toEqual([[`${show}:0`, 'Name a pebble town'], [`${show}:1`, 'Name all pebble towns']]);
      const question = (await game.open(`${show}:0`))!;
      expect(question).toMatchObject({ day: show, kind: 'many', total: 3, ask: 'Name a pebble town\nWhat counts: Any pebble town.' });
      expect([(await question.judge('Moss')).verdict, (await question.judge('Wrongford')).verdict]).toEqual(['accepted', 'refused']);
      expect((await game.open(`${show}:1`))!.kind).toBe('closed');
      expect(await game.open(`${show}:2`)).toBeNull();
      await event({ started: true });
      expect(await coming()).toEqual([]);
    });
    it('keeps what it finds on its list: nothing goes into the pack, by itself or from HQ', async () => {
      const { TRIAL_GAMES: real } = await vi.importActual<typeof import('../../src/modules/harness/harness.answer-trial.games.js')>('../../src/modules/harness/harness.answer-trial.games.js');
      trial.games = [real.find((g) => g.id === 'monday-show')!];
      const pack = async () => (await db.sql<Array<{ h: string }>>`SELECT md5(pack::text) AS h FROM wl_show_packs WHERE event_date = ${show}`)[0]!.h;
      const was = await pack();
      const [hunt] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.answer_hunts (game, step, questions, answered_by, checked_by, finished_at) VALUES ('monday-show', 'done', '[]', 'claude-one', 'claude-two', now()) RETURNING id`;
      for (const [cause, answer, forms] of [['spelling', 'Mossford', ['Mossies']], ['missing', 'Tarnby', []]] as const) await db.sql`
        INSERT INTO harness.answer_finds (hunt_id, game, question_id, question, day, answer, forms, cause, verdict, proved, state, note) VALUES (${hunt!.id}, 'monday-show', ${`${show}:0`}, 'Name a pebble town', ${show}, ${answer}, ${forms as unknown as string[]}, ${cause}, 'right', true, 'waiting', ${cause === 'spelling' ? 'The most a day was reached: it is added tomorrow.' : ''})`;
      await answerTester.runDue(NOW);
      expect(await finds()).toMatchObject([{ answer: 'Mossford', state: 'waiting', note: expect.stringContaining('loaded by hand') }, { answer: 'Tarnby', state: 'waiting' }]);
      for (const find of await finds()) await expect(answerTester.decide(find.id, { action: 'add' }, 'm1')).rejects.toThrow(/loaded by hand/);
      expect(await pack()).toBe(was);
    });
    it('comes before the daily one, which waits for it, and both share the hunts of a day', async () => {
      const today = new Date(NOW.getTime() + 4 * 3_600_000).toISOString().slice(0, 10), tomorrow = new Date(NOW.getTime() + 28 * 3_600_000).toISOString().slice(0, 10);
      const game = (id: string, day: string, titles: string[], evening?: true) => ({ id, name: id, about: 'Many right answers.', people: false, ...(evening ? { evening } : {}),
        list: async () => titles.map((title, i) => ({ id: `${day}:${i}`, day, title })), open: async (at: string) => { const title = titles[Number(at.split(':')[1])]!; return { id: at, day, title, kind: 'many', ask: title, total: 1, answers: ['Dru'], judge: () => yes('Dru') }; } });
      trial.games = [game('sky-shot', tomorrow, ['S1', 'S2', 'S3', 'S4', 'S5']), game('monday-show', today, Array.from({ length: 8 }, (_, i) => `M${i}`), true), bankGame()];
      const asked: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        await answerTester.runDue(NOW);
        const [job] = (await waiting()).filter((j) => (j.input.questions as Array<{ ask: string }>).every((q) => /^[MS]\d$/.test(q.ask)));
        if (!job) break;
        asked.push((job.input.questions as Array<{ ask: string }>).map((q) => q.ask).join(' '));
        // While one of the two is open, only another game may start.
        await answerTester.runDue(NOW);
        expect((await hunts()).filter((h) => h.step === 'hunt' && h.game !== 'career-path')).toHaveLength(1);
        await answer(job.id, [{ n: 1, answer: 'Dru', forms: [], page: null }]);
      }
      expect(asked).toEqual(['M0 M1', 'M2 M3', 'M4 M5', 'M6 M7', 'S1 S2', 'S3 S4']);
    });
    it('is said in HQ when nobody tried it, but not in the first hours after it was stored', async () => {
      const { untriedSkyDays } = await import('../../src/modules/harness/harness.sky-untried.js');
      const said = async (now: Date) => (await untriedSkyDays(db.sql as never, now)).filter((d) => d.show);
      expect(await said(before(24 * 4))).toEqual([]);
      expect(await said(before(24))).toEqual([{ day: show, untried: 2, of: 2, show: true }]);
      await db.sql`INSERT INTO harness.answer_hunts (game, step, questions) VALUES ('monday-show', 'done', ${db.sql.json([{ id: `${show}:1`, title: 'Name all pebble towns', day: show, kind: 'closed' }])})`;
      expect(await said(before(1))).toEqual([{ day: show, untried: 1, of: 2, show: true }]);
      // Stored late: its hunts get their time, but from noon of its day on it is said.
      await db.sql`UPDATE wl_show_packs SET updated_at = ${before(21)} WHERE event_date = ${show}`;
      expect(await said(before(12))).toEqual([]);
      await db.sql`UPDATE wl_show_packs SET updated_at = ${before(11)} WHERE event_date = ${show}`;
      expect(await said(before(1))).toHaveLength(1);
      await db.sql`UPDATE wl_show_packs SET updated_at = '2031-01-01' WHERE event_date = ${show}`;
      await event({ started: true });
      expect(await said(before(1))).toEqual([]);
    });
  });

  it('gives a game with nothing new to ask its turn for today, and goes on to the next', async () => {
    trial.games = [{ ...factGame, list: async () => [] }, bankGame()];
    expect(await answerTester.runDue(NOW)).toMatch(/Pebble Path/);
    expect(await hunts()).toMatchObject([{ game: 'tic-tac-toe', step: 'done', result: { answers: 0 } }, { game: 'career-path', step: 'hunt' }]);
    expect((await answerTester.overview(NOW)).today.games).toBe(2);
  });

  it('stops adding at once when it is switched off in the middle of a round', async () => {
    const write = vi.spyOn(answerAdds, 'plan').mockImplementationOnce(async (what) => { await rule('add', false); write.mockRestore(); return answerAdds.plan(what); });
    await run([ok]);
    expect(await accepted()).toEqual(['Zed Vexor']);
    expect((await finds())[0]).toMatchObject({ state: 'waiting', note: expect.stringContaining('switched off') });
  });

  it('takes an answer out again when the game still refuses it', async () => {
    trial.games = [bankGame(false)];
    await run([ok]);
    expect(await accepted()).toEqual(['Zed Vexor']);
    expect((await finds())[0]).toMatchObject({ state: 'waiting', note: expect.stringContaining('still refuses') });
  });

  it('adds nothing by itself while adding is off or the day is full, and a person can', async () => {
    await rule('add', false);
    await run([ok]);
    expect(await accepted()).toEqual(['Zed Vexor']);
    const [find] = await finds();
    expect(find!.state).toBe('waiting');
    expect(await answerTester.decide(find!.id, { action: 'hold' }, 'u')).toMatchObject({ state: 'held' });
    await answerTester.decide(find!.id, { action: 'add' }, 'u');
    expect(await accepted()).toEqual(['Zed Vexor', 'Vexxor']);
    const seen = await answerTester.overview();
    expect(seen).toMatchObject({ on: true, adds: false, counts: { added: 1 } });
    expect(await answerTester.finds({ state: 'added', limit: 30 })).toMatchObject({ total: 1, finds: [{ state: 'added', by: 'Tester' }] });
    expect(await answerTester.finds({ state: 'added', game: 'sky-shot', limit: 30 })).toEqual({ total: 0, finds: [] });
    expect((await answerTester.finds({ state: 'waiting', limit: 30 })).total).toBe(0);
  });

  it('puts a spelling where each game keeps it, and leaves a day that has begun alone', async () => {
    const add = (game: string, questionId: string, over: object = {}) => adds.add({ game, questionId, answer: 'Zed Vexor', forms: ['Vexxor'], means: 'Zed Vexor', source: null, model: 'm', ...over });
    await db.sql`UPDATE question_payloads SET payload = ${db.sql.json({ slots: [{ id: 's1', accepted_answers: ['Vexor'] }], answer_groups: [{ id: 'g1', display: { en: 'Zed Vexor' }, accepted_answers: ['Vexor'] }, { id: 'g2', display: { en: 'Dru Pell' }, accepted_answers: ['Pell'] }] })} WHERE question_id = ${Q}`;
    const slot = await add('missing-xi', `${Q}:s1`);
    expect(slot).toMatchObject({ at: 'slot:s1', added: ['Vexxor'] });
    expect(await add('missing-xi', `${Q}:s1`)).toBeNull();
    expect(await add('countdown', `${Q}:list`)).toMatchObject({ at: 'group:g1' });
    // Another answer than ours, or a new entry of a list, is not for a program.
    expect(await add('countdown', `${Q}:list`, { forms: [] })).toBeNull();
    expect(await add('missing-xi', `${Q}:s1`, { forms: [] })).toBeNull();
    expect(await add('tic-tac-toe', 'b:1')).toBeNull();
    expect(await adds.undo(slot!)).toBe(true);
    const [row] = await db.sql<Array<{ payload: { slots: object[]; answer_groups: object[] } }>>`SELECT payload FROM question_payloads WHERE question_id = ${Q}`;
    expect(row!.payload.slots).toEqual([{ id: 's1', accepted_answers: ['Vexor'] }]);
    expect(row!.payload.answer_groups[0]).toMatchObject({ accepted_answers: ['Vexor', 'Vexxor'] });

    const words = (en: string) => ({ es: en, en, ka: en, tr: en });
    const { CONTENT_START, addDays, dayNumber } = await import('../../src/modules/pistas/pistas.days.js');
    const { contentHash } = await import('../../src/modules/pistas/pistas.seed.js');
    const { CLUES_PER_ROUND, ROUNDS_PER_DAY } = await import('../../src/modules/pistas/pistas.constants.js');
    const day = (n: number) => Array.from({ length: ROUNDS_PER_DAY }, (_, i) => ({ id: `r${n}-${i}`, difficulty: 'easy', clues: Array.from({ length: CLUES_PER_ROUND }, (_x, j) => ({ kind: 'other', icon: null, text: words(`Pebble number ${j}`) })), answer: { display: words(`Moon ${'abcdefghijkl'[i]}`), accepted: [`Moon ${'abcdefghijkl'[i]}`] } }));
    const { CLUE_KINDS } = await import('../../src/modules/pistas/pistas.types.js');
    const rounds = day(1).map((r) => ({ ...r, clues: r.clues.map((c) => ({ ...c, kind: CLUE_KINDS[0] })) }));
    const today = new Date().toISOString().slice(0, 10);
    const [past, coming] = [addDays(today, -2), addDays(today, 5)];
    expect(past > CONTENT_START).toBe(true);
    await db.sql`DELETE FROM pistas_days WHERE day IN (${past}, ${coming})`;
    for (const d of [past, coming]) await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES (${d}, ${dayNumber(d)}, ${contentHash(rounds as never)}, ${db.sql.json(rounds as never)})`;
    expect(await add('who-am-i', `${coming}:0`)).toMatchObject({ table: 'pistas_days', key: coming, at: '0' });
    expect(await add('who-am-i', `${past}:0`)).toBeNull();
    // A clue says this word, so it cannot become an answer.
    await expect(add('who-am-i', `${coming}:1`, { forms: ['Pebble'] })).rejects.toThrow(/names an accepted answer/);
    const stored = await db.sql<Array<{ day: string; v: string; rounds: typeof rounds }>>`SELECT day::text AS day, content_version AS v, rounds FROM pistas_days WHERE day IN (${past}, ${coming}) ORDER BY day`;
    expect(stored.map((r) => r.rounds[0]!.answer.accepted.length)).toEqual([1, 2]);
    expect(Number(stored[1]!.v)).toBe(contentHash(stored[1]!.rounds as never));
    await db.sql`DELETE FROM pistas_days WHERE day IN (${past}, ${coming})`;
  });

  it('gives Sky Shot a verdict on every spelling, changes none that is there, and leaves a day that has begun alone', async () => {
    const { skyShotContent } = await import('../../src/modules/sky-shot/sky-shot.service.js');
    const { buildMatcher } = await import('../../src/modules/sky-shot/sky-shot.match.js');
    const id = 'pebble-clubs';
    const answers = [{ id: 'a1', name: { en: 'Mossford' }, tier: 1 }];
    const day = (open: boolean) => ({ prompts: [{ id, open, answers }], matchers: [buildMatcher(answers, false)] });
    const [past, coming, full] = [-2, 5, 6].map((n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)) as [string, string, string];
    vi.spyOn(skyShotContent, 'get').mockResolvedValue(new Map([[past, day(true)], [coming, day(true)], [full, day(false)]]) as never);
    const clear = async () => { await db.sql`DELETE FROM sky_shot_judgements WHERE question_id = ${id}`; await db.sql`DELETE FROM sky_shot_runs WHERE day IN (${past}, ${coming}, ${full})`; await db.sql`DELETE FROM sky_shot_days WHERE day IN (${past}, ${coming}, ${full})`; };
    const verdicts = async () => (await db.sql<Array<{ typed: string; name: string; fits: boolean; answer_id: string | null }>>`SELECT typed, name, fits, answer_id FROM sky_shot_judgements WHERE question_id = ${id} ORDER BY typed`).map((r) => `${r.typed} ${r.name} ${r.fits} ${r.answer_id}`);
    const add = (d: string, over: object = {}) => adds.add({ game: 'sky-shot', questionId: `${d}:0`, answer: 'Mossford', forms: ['Mossies', 'Green Vale', 'The Moss'], means: 'Mossford', source: null, model: 'm', ...over });
    await clear();
    try {
      for (const [i, d] of [past, coming, full].entries()) await db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES (${d}, ${900 + i}, 1, ${db.sql.json({ prompts: [] })})`;
      await db.sql`INSERT INTO sky_shot_judgements (question_id, key, typed, fits, name, model, unsure) VALUES (${id}, 'themoss', 'The Moss', false, 'The Moss', 'a model', false), (${id}, 'moss', 'Moss', false, 'Mossford', 'a model', false)`;
      const before = ['Moss Mossford false null', 'The Moss The Moss false null'];
      const change = await add(coming);
      expect(change).toMatchObject({ key: id, at: coming, added: ['Mossies', 'Green Vale'] });
      expect(await verdicts()).toEqual(['Green Vale Mossford true a1', before[0], 'Mossies Mossford true a1', before[1]]);
      expect(await add(past)).toBeNull();
      // Somebody plays the day by now: neither in nor out.
      await db.sql`INSERT INTO sky_shot_runs (user_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), ${coming}, 1, '{}', now() + interval '9 days')`;
      expect(await adds.undo(change!)).toBe(false);
      await db.sql`DELETE FROM sky_shot_runs WHERE day = ${coming}`;
      expect(await adds.undo(change!)).toBe(true);
      expect(await verdicts()).toEqual(before);
      // A new answer counts only where the list is open.
      expect(await add(full, { answer: 'Vale', forms: [], means: null })).toBeNull();
      expect(await add(coming, { answer: 'Vale', forms: [], means: null })).toMatchObject({ added: ['Vale'], as: { name: 'Vale', answerId: null } });
      // A person has said no to it.
      await db.sql`DELETE FROM sky_shot_judgements WHERE question_id = ${id}`;
      await db.sql`INSERT INTO sky_shot_judgements (question_id, key, typed, fits, name, model, review) VALUES (${id}, 'valee', 'Valee', false, 'Vale', 'a model', 'confirmed')`;
      expect(await add(coming, { answer: 'Vale', forms: [], means: null })).toBeNull();
    } finally { await clear(); }
  });

  describe('a new answer of a coming Longshot', () => {
    const id = 'pebble-towns';
    const coming = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
    const inEvery = (text: string) => Object.fromEntries(LOCALES.map((l) => [l, text]));
    const content = (en: string, rule = 'Any pebble town.') => ({ kind: 'place', question: inEvery(en), rule, open: true, answers: ['Mossford', 'Varen', 'Ostra'].map((name, tier) => ({ id: name.toLowerCase(), name: inEvery(name), alt: [] as string[], tier })) });
    const ids = [id, ...Array.from({ length: 6 }, (_, n) => `pebble-other-${n}`)];
    const list = async () => (await db.sql<Array<{ a: Array<{ id: string; name: Record<string, string>; alt: string[]; tier: number }> }>>`SELECT prompts #> '{prompts,0,answers}' AS a FROM sky_shot_days WHERE day = ${coming}`)[0]!.a;
    const names = async () => (await list()).map((a) => a.name.en);
    const clear = async () => { await db.sql`DELETE FROM sky_shot_runs WHERE day = ${coming}`; await db.sql`DELETE FROM sky_shot_days WHERE day = ${coming}`; await db.sql`DELETE FROM sky_shot_judgements WHERE question_id = ${id}`; await db.sql`DELETE FROM sky_shot_questions WHERE id = ANY(${ids})`; await db.sql`DELETE FROM harness.refusal_reads`; await db.sql`DELETE FROM harness.jobs WHERE kind = 'refusal_read'`; };
    const game = (rule?: string) => ({ id: 'sky-shot', name: 'Moon Shot', about: 'Towns.', people: false, list: async () => [], open: async () => ({ id: `${coming}:0`, day: coming, title: 'Name a pebble town', kind: 'many', ask: `Name a pebble town\nWhat counts: ${rule ?? 'Any pebble town.'}`, total: 1, answers: ['Mossford'], judge: (t: string) => (t === 'Mossford' ? yes('Mossford') : no()) }) });
    const change = (edit: (c: ReturnType<typeof content>) => object) => db.sql`UPDATE sky_shot_questions SET content = ${db.sql.json(edit(content('Name a pebble town')) as never)} WHERE id = ${id}`;
    beforeEach(async () => {
      await clear();
      writing.asked = 0;
      writing.now = (name) => ({ ...inEvery(name), ka: 'ოდმერე' });
      vi.restoreAllMocks();
      for (const [n, q] of ids.entries()) await db.sql`INSERT INTO sky_shot_questions (id, status, source, content) VALUES (${q}, 'ready', 'owner', ${db.sql.json(content(n ? `Name a thing of pebble ${n}` : 'Name a pebble town') as never)})`;
      await db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES (${coming}, 905, 1, ${db.sql.json({ prompts: ids.map((q, n) => ({ ...content(n ? `Name a thing of pebble ${n}` : 'Name a pebble town'), id: q })) } as never)})`;
      (await import('../../src/modules/sky-shot/sky-shot.service.js')).skyShotContent.invalidate();
      await rule('recheck', true); await rule('facts', true);
      await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'refusals.on'`;
      await db.sql`UPDATE harness.policies SET value = '100' WHERE key = 'refusals.per_day'`;
      trial.games = [game()];
      const [hunt] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.answer_hunts (game, step, questions, answers, answered_by, checked_by, finished_at) VALUES ('sky-shot', 'done', '[]', '[]', 'claude-one', 'claude-two', now()) RETURNING id`;
      await db.sql`INSERT INTO harness.answer_finds (hunt_id, game, question_id, question, day, answer, cause, verdict, proved, source, quote, state)
        VALUES (${hunt!.id}, 'sky-shot', ${`${coming}:0`}, 'Name a pebble town', ${coming}, 'Oddmere', 'unknown_name', 'right', true, 'https://moon.example/oddmere', 'Oddmere is a pebble town.', 'waiting')`;
    });
    afterEach(async () => { await clear(); await rule('facts', false); writing.now = null; });
    /** The other maker reads the packet. `plant`: what it says of the answer that is wrong for ever; null: it leaves it out. */
    const read = async ({ plant = 'no', fits = 'yes', then = true }: { plant?: string | null; fits?: string; then?: boolean } = {}) => {
      const [job] = await db.sql`SELECT id, input FROM harness.jobs WHERE kind = 'refusal_read' AND priority = 9 ORDER BY created_at DESC LIMIT 1`;
      const items = job!.input.items as Array<{ ask: string; expected?: string; answers: Array<{ typed: string; id: string }> }>;
      const votes = items.flatMap((q) => q.answers.map(({ id: at, typed }) => ({ id: at, text: 'clear', who: typed, fits: q.expected ? (typed === q.expected ? 'yes' : 'no') : typed === 'Oddmere' ? fits : plant })).filter((v) => v.fits !== null));
      await db.sql`UPDATE harness.refusal_reads SET answers = ${db.sql.json(votes)}, model = 'gpt-test', answered_at = now() WHERE job_id = ${job!.id}`;
      if (then) await answerTester.runDue(NOW);
      return items;
    };
    const find = async () => (await finds())[0]!;
    /** Its hour of waiting is over. */
    const hourLater = () => db.sql`UPDATE harness.answer_finds SET recheck = recheck - 'again'`;

    it('goes into the list by itself under its one name in every language, its page beside it, and can be taken out', async () => {
      await answerTester.runDue(NOW);
      const items = await read();
      // Only the answer itself is read, and one that is wrong for ever among the rest.
      expect(items.filter((q) => !q.expected).map((q) => q.answers.length)).toEqual([1, 1]);
      expect((await list()).at(-1)).toEqual({ id: 'oddmere', name: { ...inEvery('Oddmere'), ka: 'ოდმერე' }, alt: [], tier: 2 });
      expect(await find()).toMatchObject({ state: 'added', note: '' });
      const [question] = await db.sql<Array<{ origin: { answers: Record<string, { check: string }> } }>>`SELECT origin FROM sky_shot_questions WHERE id = ${id}`;
      expect(question!.origin.answers.oddmere!.check).toContain('https://moon.example/oddmere');
      expect(await db.sql`SELECT 1 FROM sky_shot_judgements WHERE question_id = ${id}`).toHaveLength(0);
      expect(await answerTester.decide((await find()).id, { action: 'undo' }, 'm1')).toMatchObject({ state: 'undone' });
      expect(await names()).toEqual(['Mossford', 'Varen', 'Ostra']);
    });
    it('reads the whole packet again without a clear no to the planted answer, and switches itself off at a yes', async () => {
      for (const plant of ['unsure', null]) {
        await db.sql`UPDATE harness.answer_finds SET recheck = NULL`;
        await answerTester.runDue(NOW);
        await read({ plant });
        expect(await names()).not.toContain('Oddmere');
        // Sent again at once, in a new packet.
        expect((await db.sql`SELECT recheck->>'result' AS r, recheck->>'tries' AS t FROM harness.answer_finds`)[0]).toEqual({ r: 'sent', t: '2' });
      }
      await read({ plant: 'yes' });
      expect(await names()).not.toContain('Oddmere');
      expect(await db.sql`SELECT value FROM harness.policies WHERE key = 'answer_tester.facts'`).toMatchObject([{ value: false }]);
      await rule('facts', true);
      await answerTester.runDue(NOW);
      expect(await names()).not.toContain('Oddmere');
    });
    it('stays out for good when the question, its rule or its day changed after it was judged', async () => {
      await answerTester.runDue(NOW);
      // Only the library knows of the new rule: the server still holds the old day.
      await change((c) => ({ ...c, rule: 'Only towns on the Moon.' }));
      await read();
      expect(await names()).not.toContain('Oddmere');
      expect(await find()).toMatchObject({ state: 'waiting', note: 'Not added: the question is not the one that was judged any more.' });
      await change((c) => c);
      await hourLater();
      await answerTester.runDue(NOW);
      expect(await names()).not.toContain('Oddmere');
    });
    it('stays out where a name of it is on the list, or a person has said no', async () => {
      await change((c) => ({ ...c, answers: c.answers.map((a, i) => (i ? a : { ...a, alt: ['ოდმერე'] })) }));
      await answerTester.runDue(NOW);
      await read();
      expect(await find()).toMatchObject({ note: 'Not added: one of its names is on the list already.' });
      await change((c) => c);
      await db.sql`UPDATE harness.answer_finds SET note = ''`;
      await db.sql`INSERT INTO sky_shot_judgements (question_id, key, typed, fits, name, model, review) VALUES (${id}, 'oddmere', 'Oddmere', false, 'Oddmere', 'a model', 'confirmed')`;
      await hourLater();
      await answerTester.runDue(NOW);
      expect(await find()).toMatchObject({ note: 'Not added: a person has said no to it.' });
      expect(await names()).not.toContain('Oddmere');
    });
    it('goes into no day that somebody plays, and comes out of none', async () => {
      const play = () => db.sql`INSERT INTO sky_shot_runs (user_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), ${coming}, 1, '{}', now() + interval '9 days')`;
      await answerTester.runDue(NOW);
      await play();
      await read();
      expect((await find()).note).toMatch(/^Not added: the day has begun/);
      await db.sql`DELETE FROM sky_shot_runs WHERE day = ${coming}`; await db.sql`UPDATE harness.answer_finds SET note = ''`; await hourLater();
      await answerTester.runDue(NOW);
      expect(await names()).toContain('Oddmere');
      await play();
      await expect(answerTester.decide((await find()).id, { action: 'undo' }, 'm1')).rejects.toThrow(/has begun/);
      // Nor when that day is over.
      await db.sql`DELETE FROM sky_shot_runs WHERE day = ${coming}`;
      const past = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
      await db.sql`UPDATE sky_shot_days SET day = ${past} WHERE day = ${coming}`;
      await expect(answerTester.decide((await find()).id, { action: 'undo' }, 'm1')).rejects.toThrow(/has begun/);
      await db.sql`UPDATE sky_shot_days SET day = ${coming} WHERE day = ${past}`;
      expect(await names()).toContain('Oddmere');
      expect((await find()).state).toBe('added');
    });
    it('is tried again an hour later when its names could not be written, five times and no more', async () => {
      writing.now = () => null;
      await answerTester.runDue(NOW);
      await read();
      expect(writing.asked).toBe(1);
      await answerTester.runDue(NOW);
      expect(writing.asked).toBe(1);
      for (let n = 0; n < 6; n += 1) { await hourLater(); await answerTester.runDue(NOW); }
      expect(writing.asked).toBe(5);
      expect((await find()).note).toMatch(/^Not added: it was tried 5 times/);
    });
    it('waits for a person without the switch, and when the other maker says no', async () => {
      await rule('facts', false);
      await answerTester.runDue(NOW);
      await read();
      expect(await names()).not.toContain('Oddmere');
      await db.sql`UPDATE harness.answer_finds SET recheck = NULL`;
      await rule('facts', true);
      await answerTester.runDue(NOW);
      await read({ fits: 'no' });
      expect(await names()).not.toContain('Oddmere');
      expect((await find()).note).toMatch(/disagrees/);
    });
  });

  it('adds nothing when its own record cannot be written, and keeps a record of what it cannot take out', async () => {
    await rule('add', false);
    await run([ok]);
    const [find] = await finds();
    // Kept out by a person at the very moment it is being added.
    const plan = vi.spyOn(answerAdds, 'plan').mockImplementationOnce(async () => { await db.sql`UPDATE harness.answer_finds SET state = 'held' WHERE id = ${find!.id}`; return { table: 'question_payloads', key: Q, at: 'answer', added: ['Vexxor'] }; });
    await expect(answerTester.decide(find!.id, { action: 'add' }, 'u')).rejects.toThrow(/decided it meanwhile/);
    plan.mockRestore();
    expect(await accepted()).toEqual(['Zed Vexor']);
    await answerTester.decide(find!.id, { action: 'add' }, 'u');
    // The day has begun, say: it stays in, and stays recorded.
    const write = vi.spyOn(answerAdds, 'write').mockResolvedValueOnce(null);
    await expect(answerTester.decide(find!.id, { action: 'undo' }, 'u')).rejects.toThrow(/could not be taken out/);
    write.mockRestore();
    expect((await finds())[0]!.state).toBe('added');
    // A person rewrote the list since: nothing of ours is in it, so it is out.
    await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{accepted_answers}', '["Zed Vexor"]') WHERE question_id = ${Q}`;
    expect(await answerTester.decide(find!.id, { action: 'undo' }, 'u')).toMatchObject({ state: 'undone' });
    expect(await accepted()).toEqual(['Zed Vexor']);
  });

  it('says that an answer is in when it is, also when it could not be tried afterwards', async () => {
    await rule('add', false);
    await run([ok]);
    const [find] = await finds();
    const game = bankGame();
    let opened = 0;
    trial.games = [{ ...game, open: async () => { if ((opened += 1) > 2) throw new Error('no connection'); return game.open(); } }];
    expect(await answerTester.decide(find!.id, { action: 'add' }, 'u')).toMatchObject({ state: 'added', note: expect.stringContaining('could not be tried') });
    expect(await accepted()).toEqual(['Zed Vexor', 'Vexxor']);
    expect((await finds())[0]).toMatchObject({ state: 'added', note: expect.stringContaining('could not be tried') });
  });

  it('leaves somebody else’s name to a person, and adds the rest once the names are there', async () => {
    let loading = true;
    names.now = { holders: (t: string) => (t === 'Vexxor' ? ['p2'] : t === 'Zed Vexor' ? ['p1'] : []), pending: () => loading, spelled: () => [] };
    trial.games = [{ ...bankGame(), people: true }];
    try {
      await rule('add', false);
      await answerTester.runDue(NOW);
      loading = false;
      await answer((await waiting())[0]!.id, hunted);
      await answerTester.runDue(NOW);
      await answer((await waiting())[0]!.id, [ok]);
      await rule('add', true);
      loading = true;
      await answerTester.runDue(NOW);
      expect((await finds())[0]).toMatchObject({ state: 'waiting', note: expect.stringContaining('loading') });
      loading = false;
      await answerTester.runDue(NOW);
      expect((await finds())[0]).toMatchObject({ state: 'waiting', note: expect.stringContaining('another footballer') });
      expect(await accepted()).toEqual(['Zed Vexor']);
      names.now = NOBODY;
      await db.sql`UPDATE harness.answer_finds SET note = 'The names were still loading: it is tried again.'`;
      await answerTester.runDue(NOW);
      expect((await finds())[0]).toMatchObject({ state: 'added' });
      expect(await accepted()).toEqual(['Zed Vexor', 'Vexxor']);
    } finally { names.now = NOBODY; }
  });

  it('stops at the most a day, and lets only active people decide', async () => {
    await rule('add_per_day', 0);
    await run([ok]);
    const [find] = await finds();
    expect(find).toMatchObject({ state: 'waiting', note: expect.stringContaining('added tomorrow') });
    member.now = { ...member.now, status: 'archived' };
    try { await expect(answerTester.decide(find!.id, { action: 'add' }, 'u')).rejects.toThrow(/active team members/); } finally { member.now = { ...member.now, status: 'active' }; }
    await answerTester.runDue(NOW);
    expect(await accepted()).toEqual(['Zed Vexor']);
    // The next day there is room again.
    await rule('add_per_day', 60);
    await answerTester.runDue(NOW);
    expect(await accepted()).toEqual(['Zed Vexor', 'Vexxor']);
    expect((await finds())[0]).toMatchObject({ state: 'added', note: '' });
  });

  it('waits while the names load, gives up when they never do, and leaves a hunt another server holds', async () => {
    const loading = bankGame();
    trial.games = [{ ...loading, open: async () => ({ ...(await loading.open()), judge: () => ({ verdict: 'not_ready', means: null, note: '' }) }) }];
    await answerTester.runDue(NOW);
    await answer((await waiting())[0]!.id, hunted);
    await db.sql`UPDATE harness.answer_hunts SET held_until = now() + interval '5 minutes', created_at = now() - interval '9 hours'`;
    await answerTester.runDue(NOW);
    expect((await hunts())[0]!.step).toBe('hunt');
    await db.sql`UPDATE harness.answer_hunts SET held_until = NULL, created_at = now()`;
    await answerTester.runDue(NOW);
    expect((await hunts())[0]!.step).toBe('hunt');
    await db.sql`UPDATE harness.answer_hunts SET created_at = now() - interval '9 hours'`;
    await answerTester.runDue(NOW);
    // The first one only: before 09:00 in Tbilisi nine hours ago was yesterday, and today's own hunt starts as well.
    expect((await hunts())[0]).toMatchObject({ step: 'failed', error: 'the names did not load' });
  });

  it('leaves a new answer to a person, however well it is proved', async () => {
    const plan = vi.spyOn(answerAdds, 'plan');
    trial.games = [factGame];
    await answerTester.runDue(NOW);
    await answer((await waiting())[0]!.id, [{ n: 1, answer: 'Dru', forms: [], page: null }, { n: 1, answer: 'Pell', forms: ['pell'], page: null }, { n: 1, answer: 'Ool', forms: [], page: null }]);
    await answerTester.runDue(NOW);
    const [check] = await waiting();
    expect((check!.input.claims as unknown[]).length).toBe(2);
    expect(check!.input.questions).toEqual([{ n: 1, ask: 'Name who was on both.', conditions: BOTH }]);
    await answer(check!.id, [{ ...ok, forms: [], proved: true, conditions: 2, page: 'https://moon.example/pell', quote: 'Pell was on both of them once' }, { ...ok, n: 2, fits: 'no', forms: [] }]);
    await answerTester.runDue(NOW);
    expect(await finds()).toMatchObject([{ answer: 'Ool', verdict: 'wrong', state: 'closed', cause: 'unknown_name' }, { answer: 'Pell', verdict: 'right', state: 'waiting', cause: 'missing', note: '' }]);
    // Nor on a later round.
    await db.sql`UPDATE harness.answer_finds SET note = 'The most a day was reached: it is added tomorrow.' WHERE answer = 'Pell'`;
    await answerTester.runDue(NOW);
    expect(plan).not.toHaveBeenCalled();
    plan.mockRestore();
  });

  it('leaves an answer without proof to a person', async () => {
    trial.games = [factGame];
    await answerTester.runDue(NOW);
    await answer((await waiting())[0]!.id, [{ n: 1, answer: 'Pell', forms: [], page: null }]);
    await answerTester.runDue(NOW);
    // Of two conditions one was proved.
    await answer((await waiting())[0]!.id, [{ ...ok, forms: [], proved: true, page: 'https://moon.example/pell', quote: 'Pell was on the Moon once' }]);
    await answerTester.runDue(NOW);
    const [find] = await finds();
    expect(find).toMatchObject({ verdict: 'unsure', state: 'held', note: expect.stringContaining('a person looks') });
    // He says it is right.
    trial.games = [bankGame()];
    await db.sql`UPDATE harness.answer_finds SET game = 'career-path', question_id = ${`${Q}:answer`}, answer = 'Zed Vexor', forms = '{Vexxor}' WHERE id = ${find!.id}`;
    await answerTester.decide(find!.id, { action: 'add' }, 'u');
    expect((await finds())[0]).toMatchObject({ verdict: 'right', state: 'added' });
    await db.sql`UPDATE harness.answer_finds SET state = 'closed' WHERE id = ${find!.id}`;
    await expect(answerTester.decide(find!.id, { action: 'add' }, 'u')).rejects.toThrow(/not found right/);
  });

  it('goes on with the next one when one left over cannot be read', async () => {
    await rule('add', false);
    await run([ok]);
    await db.sql`INSERT INTO harness.answer_finds (game, question_id, question, answer, forms, cause, verdict, state, note, created_at) VALUES ('gone-game', 'x', 'x', 'x', '{x}', 'spelling', 'right', 'waiting', 'The most a day was reached: it is added tomorrow.', now() - interval '3 days'),
      ('broken-game', 'y', 'y', 'y', '{y}', 'spelling', 'right', 'waiting', 'The most a day was reached: it is added tomorrow.', now() - interval '2 days')`;
    trial.games = [bankGame(), { ...bankGame(), id: 'broken-game', open: async () => { throw new Error('cannot be read'); } }];
    await db.sql`UPDATE harness.answer_finds SET note = 'The most a day was reached: it is added tomorrow.'`;
    await rule('add', true);
    await answerTester.runDue(NOW);
    expect(await finds()).toMatchObject([{ answer: 'x', state: 'waiting', note: expect.stringContaining('not in the game') }, { answer: 'y', state: 'waiting' }, { answer: 'Zed Vexor', state: 'added' }]);
  });

  it('adds no spelling to a question that means somebody else by now', async () => {
    await rule('add', false);
    await run([ok]);
    await db.sql`UPDATE harness.answer_finds SET note = 'The most a day was reached: it is added tomorrow.'`;
    await db.sql`UPDATE question_payloads SET payload = ${db.sql.json({ accepted_answers: ['Yad Pell'] })} WHERE question_id = ${Q}`;
    trial.games = [{ ...bankGame(), open: async () => ({ id: `${Q}:answer`, day: null, title: 'Yad Pell', kind: 'one', ask: 'Which pebble?', total: 1, answers: await accepted(), judge: async (t: string) => ((await accepted()).includes(t) ? yes('Yad Pell') : no()) }) }];
    await rule('add', true);
    await answerTester.runDue(NOW);
    expect(await accepted()).toEqual(['Yad Pell']);
    expect(await finds()).toMatchObject([{ state: 'waiting', note: expect.stringContaining('changed since') }]);
  });

  it('keeps for a person the spellings of an answer the checker is unsure of', async () => {
    await run([{ ...ok, fits: 'unsure' }]);
    expect(await finds()).toMatchObject([{ verdict: 'unsure', state: 'held', forms: ['Vexxor'], note: expect.stringContaining('not sure') }]);
    expect(await accepted()).toEqual(['Zed Vexor']);
  });

  it('gives a hunt up when its agent failed, and tries the game again tomorrow', async () => {
    await answerTester.runDue(NOW);
    await db.sql`UPDATE harness.jobs SET status = 'failed' WHERE kind = 'answer_hunt'`;
    expect(await answerTester.runDue(NOW)).toBeNull();
    expect(await hunts()).toMatchObject([{ step: 'failed', error: 'the agent could not finish' }]);
  });
});

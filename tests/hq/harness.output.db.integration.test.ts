import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
// The time limit itself is the database module's: here every read runs in the transaction that is thrown away, and one that fails takes only itself back.
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (fn: (tx: unknown) => Promise<unknown>) => (db.sql as unknown as postgres.TransactionSql).savepoint(fn as never) }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const root = url ? postgres(url, { max: 1 }) : null!;
// Some modules build a fragment while they load.
db.sql = root ?? ((() => ({})) as never);
const { output } = await import('../../src/modules/harness/harness.output.js');
const { noteSince, sinceWhen } = await import('../../src/modules/harness/harness.since.js');
const { noteLists } = await import('../../src/modules/harness/harness.lists.js');

const NOW = new Date('2099-03-10T12:00:00Z');
const set = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, '') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const one = async (key: string) => { output.clearCache(); const board = await output.board(NOW); return { board, line: board.outputs.find((o) => o.key === key)! }; };

/** Everything is written in a transaction that is thrown away. */
describe.skipIf(!url)('what really came out, read from the database', { timeout: 30_000 }, () => {
  beforeAll(async () => { await root`SELECT 1`; });
  afterAll(async () => { await root.end(); });
  let undo: () => void;
  let done: Promise<unknown>;
  beforeEach(async () => {
    let open!: () => void;
    const ready = new Promise<void>((r) => { open = r; });
    done = root.begin(async (tx) => {
      db.sql = tx as never;
      await tx`UPDATE harness.settings SET paused = false`;
      await tx`DELETE FROM harness.jobs`;
      open();
      await new Promise<void>((_, no) => { undo = () => no(new Error('undo')); });
    }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
    await Promise.race([ready, done]);
    return async () => { undo(); await done; };
  });

  it('reads every line without an error and names each once', async () => {
    const { board } = await one('pistas');
    expect(Date.parse(board.countedAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(new Set(board.outputs.map((o) => o.key)).size).toBe(board.outputs.length);
    expect(board.outputs.map((o) => o.key)).toEqual(expect.arrayContaining(['pistas', 'kick-off', 'daily-challenges', 'guess-the-goal', 'sky-shot-questions', 'football-grid', 'duels', 'auction', 'closest-wins', 'monday-show']));
    expect(board.outputs.map((o) => o.key)).not.toContain('ultimo');
  });

  it('Who Am I? stands still: drafts are dropped, and every job says it went well', async () => {
    await set('days.pistas.ahead', 30);
    await set('days.pistas.store', true);
    await db.sql`UPDATE pistas_days SET created_at = ${new Date('2099-03-01T00:00:00Z')}`;
    await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds, created_at) VALUES ('2099-03-10', 9001, 1, '[]', ${new Date('2099-03-01T00:00:00Z')})`;
    await db.sql`INSERT INTO harness.day_rounds (game, status, difficulty, subject, subject_key, updated_at) VALUES ('pistas', 'dropped', 'easy', 'Ollo Brindle', 'outputtest1', ${new Date('2099-03-05T00:00:00Z')})`;
    const { line, board } = await one('pistas');
    expect(line).toMatchObject({ state: 'stopped', want: 30, have: 0, why: '1 was made and turned down, none passed' });
    expect(board.alarms.find((a) => a.key === 'output:pistas')?.level).toBe('red');
    await db.sql`UPDATE harness.day_rounds SET status = 'planned' WHERE subject_key = 'outputtest1'`;
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, status, day_round_id, finished_at) SELECT 'round_write', 'day-builder', 'done', id, ${new Date('2099-03-06T00:00:00Z')} FROM harness.day_rounds WHERE subject_key = 'outputtest1'`;
    expect((await one('pistas')).line.why).toBe('1 job ended well, but nothing came out');
    // More days wanted, or the game switched on, a moment ago: it gets its time first.
    for (const key of ['days.pistas.ahead', 'days.pistas.store']) {
      await db.sql`UPDATE harness.policies SET updated_at = ${new Date('2099-03-10T11:00:00Z')} WHERE key = ${key}`;
      expect((await one('pistas')).line.state).toBe('ok');
      await db.sql`UPDATE harness.policies SET updated_at = '2099-01-01' WHERE key = ${key}`;
    }
    expect((await one('pistas')).line.state).toBe('stopped');
  });

  it('counts the Tic Tac Toe answers that wait, since the night they began to', async () => {
    await db.sql`DELETE FROM football_grid_answer_nights`;
    for (const [night, status, added, waiting] of [['2099-03-01', 'updated', 5, 0], ['2099-03-02', 'nothing_new', 0, 7], ['2099-03-09', 'nothing_new', 0, 9]] as const) {
      await db.sql`INSERT INTO football_grid_answer_nights (night, ran_at, status, facts_added, waiting) VALUES (${night}, ${new Date(`${night}T04:00:00Z`)}, ${status}, ${added}, ${waiting})`;
    }
    expect((await one('football-grid')).line).toMatchObject({ state: 'stopped', waiting: 9, waitingSince: '2099-03-02T04:00:00.000Z', since: '2099-03-02T04:00:00.000Z' });
  });

  it('one quiet kind of the Daily Challenges is seen while another goes on', async () => {
    await set('types.on', true);
    await db.sql`DELETE FROM harness.type_drafts`;
    const draft = async (kind: string, state: string, at: string) => {
      const [q] = await db.sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt) SELECT id, ${kind}, 'easy', 'draft', '{"en":"Name a moon"}' FROM categories LIMIT 1 RETURNING id`;
      await db.sql`INSERT INTO harness.type_drafts (question_id, kind, state, words, before, created_at, updated_at, published_at) VALUES (${q!.id}, ${kind}, ${state}, ${q!.id}, '{}', ${new Date(at)}, ${new Date(at)}, ${state === 'published' ? new Date(at) : null})`;
    };
    await draft('countdown_list', 'published', '2099-03-10T09:00:00Z');
    await draft('career_path', 'published', '2099-03-01T09:00:00Z');
    await draft('career_path', 'refused', '2099-03-02T09:00:00Z');
    await draft('career_path', 'judge', '2099-03-03T09:00:00Z');
    const { board, line } = await one('type:career_path');
    expect(line).toMatchObject({ state: 'stopped', waiting: 1, since: '2099-03-02T09:00:00.000Z', why: '1 was made and turned down, none passed' });
    expect(board.alarms.map((a) => a.key).filter((k) => /type:|daily-chall/.test(k))).toEqual(['output:type:career_path']);
    expect(board.outputs.some((o) => o.key === 'type:true_false')).toBe(false);
  });

  it('Closest Wins stands still when a question it would take waits, and not for those it never takes', async () => {
    await set('closest_wins.kick_off', true);
    await db.sql`DELETE FROM room_pool WHERE game IN ('aproximado', 'zone_match')`;
    const all = (text: string) => Object.fromEntries(['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'].map((l) => [l, text]));
    const put = async (id: string, prompt: string, unit: string, value: number, readAt: string | null) => {
      const payload = { category: { id: (await db.sql<Array<{ id: string }>>`SELECT id::text AS id FROM categories WHERE NOT market_only LIMIT 1`)[0]!.id }, prompt: all(prompt), unit: all(unit), value, precision: 0, source: 'Moon match data', kind: 'bank' };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`zs-${id}`}, 'easy', ${`moon-${id}`}, ${db.sql.json(payload)}, ARRAY['stat'])`;
      if (readAt) await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, model, read_at) VALUES ('zone-match', 'kickoff', ${`zs-${id}`}, ${prompt}, ${db.sql.json([{ text: `${value} ${unit}`.trim(), mark: 'right' }])}, 'good', 'test', ${new Date(readAt)})`;
    };
    for (let i = 1; i <= 25; i += 1) await put(`shirt-${i}`, `Which shirt number did Vexor ${i} wear?`, '', i, '2099-02-01T00:00:00Z');
    await put('unread', 'How tall is Ool Pell?', 'cm', 181, null);
    expect((await one('closest-wins')).line).toMatchObject({ state: 'full', waiting: 0 });
    await put('tall', 'How tall is Vexor Dru?', 'cm', 184, '2099-02-20T00:00:00Z');
    expect((await one('closest-wins')).line).toMatchObject({ state: 'stopped', waiting: 1, since: '2099-02-20T00:00:00.000Z' });
  });

  it('a question of the bank that was written long ago and let out now is something new', async () => {
    await db.sql`UPDATE questions SET created_at = '2099-03-01T00:00:00Z' WHERE created_at > '2099-03-01T00:00:00Z'`;
    const [q] = await db.sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt, created_at) SELECT id, 'mcq_single', 'easy', 'published', '{"en":"Which moon is round?"}', '2099-03-01T00:00:00Z' FROM categories LIMIT 1 RETURNING id`;
    expect((await one('question-bank')).line.lastAt).toBe('2099-03-01T00:00:00.000Z');
    await db.sql`INSERT INTO harness.items (mode, contract_version, difficulty, payload, question_id, released_at) VALUES ('classic', 1, 'easy', '{}', ${q!.id}, '2099-03-10T08:00:00Z')`;
    expect((await one('question-bank')).line.lastAt).toBe('2099-03-10T08:00:00.000Z');
  });

  it('knows the next Monday show and whether a pack is loaded for it', async () => {
    const { board } = await one('monday-show');
    expect(board.show).toMatchObject({ loaded: false });
    expect(Date.parse(board.show!.at)).toBeGreaterThan(NOW.getTime() - 24 * 3_600_000);
    await db.sql`INSERT INTO wl_show_packs (slug, event_date, pack) VALUES ('orshabatoba', ${board.show!.day}::date, '{}')`;
    expect((await one('monday-show')).board.show).toEqual({ ...board.show, loaded: true });
  });

  it('a missing today is red although a later day came in a moment ago', async () => {
    await db.sql`DELETE FROM name_chain_days WHERE day >= '2099-01-01'`;
    await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2099-03-12', 9001, 1, '{"release":"moon","seed":1}')`;
    const { board } = await one('name-chain');
    const mine = () => board.alarms.filter((a) => a.key.endsWith(':name-chain')).map((a) => [a.key, a.level]);
    expect(mine()).toEqual([['today:name-chain', 'red'], ['hole:name-chain', 'red']]);
  });

  it('a new day opens at 07:00 in Georgia, whatever was counted a minute before', async () => {
    await db.sql`DELETE FROM name_chain_days WHERE day >= '2099-01-01'`;
    await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2099-03-10', 9001, 1, '{"release":"moon","seed":1}')`;
    output.clearCache();
    const missing = async (at: string) => (await output.board(new Date(at))).alarms.some((a) => a.key === 'today:name-chain');
    expect(await missing('2099-03-11T02:59:00Z')).toBe(false);
    expect(await missing('2099-03-11T03:01:00Z')).toBe(true);
  });

  it('a shortage begins when it is first seen, and anew when it was over', async () => {
    await db.sql`DELETE FROM sky_shot_questions`;
    await db.sql`INSERT INTO sky_shot_questions (id, status, source, content, created_at) VALUES ('moon-a', 'ready', 'owner', '{"kind":"people","question":{"en":"Name a moon"},"answers":[]}', ${new Date('2099-02-01T00:00:00Z')})`;
    const at = async (iso: string) => { output.clearCache(); return (await output.board(new Date(iso))).outputs.find((o) => o.key === 'sky-shot-questions')!; };
    expect(await at('2099-03-10T12:00:00Z')).toMatchObject({ state: 'ok', lastAt: '2099-02-01T00:00:00.000Z' });
    expect((await at('2099-03-12T11:00:00Z')).state).toBe('ok');
    expect(await at('2099-03-12T13:00:00Z')).toMatchObject({ state: 'stopped', since: '2099-03-10T12:00:00.000Z' });
    await noteSince(db.sql as never, 'short', [], new Date('2099-03-12T13:01:00Z'));
    expect((await at('2099-03-12T13:02:00Z')).state).toBe('ok');
  });

  it('counts a planned job from its time on, and one that was put off since it was made', async () => {
    const [agent] = await db.sql<Array<{ slug: string }>>`SELECT slug FROM harness.agents WHERE status <> 'archived' LIMIT 1`;
    await db.sql`UPDATE harness.agents SET status = 'active' WHERE slug = ${agent!.slug}`;
    await db.sql`DELETE FROM harness.runs`;
    const job = (made: string, from: string, error: string | null) => db.sql`INSERT INTO harness.jobs (kind, agent_slug, status, input, created_at, not_before, error) VALUES ('refusal_read', ${agent!.slug}, 'queued', '{"items":[]}', ${new Date(made)}, ${new Date(from)}, ${error})`;
    await job('2099-03-01T00:00:00Z', '2099-03-11T00:00:00Z', null);
    expect((await one('pistas')).board.queues).toEqual([]);
    await job('2099-03-01T00:00:00Z', '2099-03-10T11:00:00Z', null);
    expect((await one('pistas')).board.queues).toEqual([]);
    await job('2099-03-10T06:00:00Z', '2099-03-10T12:10:00Z', 'waiting for an account: moon-1: limit');
    expect((await one('pistas')).board.queues).toMatchObject([{ agent: 'all', waiting: 2, since: '2099-03-10T06:00:00.000Z' }]);
    // One that failed for another reason waits for its next try, not for an account.
    await job('2099-03-01T00:00:00Z', '2099-03-10T12:10:00Z', 'the page did not open');
    expect((await one('pistas')).board.queues).toMatchObject([{ waiting: 2, since: '2099-03-10T06:00:00.000Z' }]);
  });

  it('a server that looked earlier and writes later changes nothing', async () => {
    const at = (time: string) => new Date(`2099-03-10T${time}:00Z`);
    const note = async (keys: string[], time: string) => Object.fromEntries([...await noteSince(db.sql as never, 'moons', keys, at(time))].map(([k, d]) => [k, d.toISOString().slice(11, 16)]));
    expect(await note(['x', 'y'], '09:00')).toEqual({ x: '09:00', y: '09:00' });
    expect(await note(['x', 'y'], '10:01')).toEqual({ x: '09:00', y: '09:00' });
    expect(await note(['y'], '10:00')).toEqual({ x: '09:00', y: '09:00' });
    // At the same moment nobody knows whose picture is newer: the first one stays.
    expect(await note(['y'], '10:01')).toEqual({ x: '09:00', y: '09:00' });
    expect(await note(['y', 'z'], '10:02')).toEqual({ y: '09:00', z: '10:02' });
    expect(await note(['x', 'y'], '10:03')).toEqual({ x: '10:03', y: '09:00' });
  });

  it('opens also when a shortage cannot be noted, and a held note holds nobody up for long', { timeout: 30_000 }, async () => {
    await db.sql`DELETE FROM sky_shot_questions`;
    const other = postgres(url!, { max: 1 });
    let free!: () => void;
    const held = new Promise<void>((resolve) => { free = resolve; });
    const holding = new Promise<void>((ready) => {
      void other.begin(async (tx) => {
        for (const key of ['since.short', 'since.lists']) await tx`INSERT INTO harness.policies (key, value, note) VALUES (${key}, '{"at":"2099-01-01T00:00:00Z","of":{}}', '') ON CONFLICT (key) DO UPDATE SET note = ''`;
        ready();
        await held;
        throw new Error('undo');
      }).catch(() => undefined);
    });
    await holding;
    const began = performance.now();
    try {
      const { line, board } = await one('sky-shot-questions');
      expect(line.state).toBe('ok');
      expect(board.outputs.length).toBeGreaterThan(5);
      await expect(noteLists()).rejects.toThrow(/lock timeout/);
      expect(performance.now() - began).toBeLessThan(15_000);
    } finally { free(); await other.end(); }
    expect((await sinceWhen(db.sql as never, 'short')).size).toBe(0);
  });

  it('counts only the goals that nobody but a person can take further', async () => {
    await db.sql`DELETE FROM harness.goal_boards`;
    await set('goals.on', true);
    await set('goals.auto', true);
    const goal = async (slug: string, said: object) => {
      const [g] = await db.sql<Array<{ id: string }>>`INSERT INTO goal_choreographies ${db.sql({ slug, title: db.sql.json({ en: slug }), options: db.sql.json([]), players: db.sql.json([]), steps: db.sql.json([]), scorer: `Vexor ${slug}`, match_label: 'Moon v Sun', year: 1999 } as never)} RETURNING id`;
      await db.sql`INSERT INTO harness.goal_boards (goal_id, clip, state, said, updated_at) VALUES (${g!.id}, 'https://moon.example/a.mp4', 'waiting', ${db.sql.json(said as never)}, ${new Date('2099-03-05T00:00:00Z')})`;
    };
    await goal('moon-fresh', {});
    await goal('moon-look', { gate: { ok: false, need: 'look' } });
    await goal('moon-copy', { gate: { ok: false }, no_copy: { next: '2099-03-11T00:00:00Z' } });
    const now = async () => { const l = (await one('guess-the-goal')).line; return [l.state === 'person', l.state === 'person' ? l.why : '']; };
    expect(await now()).toEqual([false, '']);
    await goal('moon-no', { gate: { ok: false, reasons: ['Two drawings differ'] } });
    await goal('moon-hand', { hand: 'Zorb' });
    await goal('moon-spent', { spent: 9 });
    expect(await now()).toEqual([true, '3 goals wait for a person']);
    await set('goals.auto', false);
    expect(await now()).toEqual([true, '5 goals wait for a person']);
  });

  it('an empty account is named with the jobs that wait for it', async () => {
    await db.sql`UPDATE harness.accounts SET state = 'ok', blocked_until = NULL, windows = '{}'`;
    const [agent] = await db.sql<Array<{ slug: string; account: string }>>`SELECT slug, primary_account AS account FROM harness.agents WHERE provider = 'codex' LIMIT 1`;
    await db.sql`UPDATE harness.agents SET status = 'active', alt_provider = NULL, alt_model = NULL, fallback_accounts = '{}' WHERE slug = ${agent!.slug}`;
    await db.sql`UPDATE harness.accounts SET status = 'active', reserved_for_people = false, provider = 'codex', state = 'limit', last_error = 'or try again at Mar 12th, 2099 10:02 PM.' WHERE id = ${agent!.account}`;
    await db.sql`INSERT INTO harness.runs (agent_slug, account_id, provider, model, prompt_version, worker, status, error, started_at) VALUES (${agent!.slug}, ${agent!.account}, 'codex', 'gpt-x', 'v1', 'test', 'failed', 'You’ve hit your usage limit', ${new Date('2099-03-09T12:00:00Z')}),
      (${agent!.slug}, ${agent!.account}, 'codex', 'gpt-x', 'v1', 'test', 'failed', 'the page did not open', ${new Date('2099-03-08T12:00:00Z')})`;
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, status, input, created_at) VALUES ('refusal_read', ${agent!.slug}, 'queued', '{"items":[]}', ${new Date('2099-03-09T10:00:00Z')})`;
    const { board } = await one('pistas');
    expect(board.seats.find((s) => s.id === agent!.account)).toMatchObject({ state: 'empty', since: '2099-03-09T12:00:00.000Z', backAt: '2099-03-12T22:02:00.000Z', waiting: 1 });
    expect(board.alarms.find((a) => a.key.startsWith('seat:') && a.text.includes('Back 13 Mar 02:02'))?.text).toContain('Back 13 Mar 02:02. 1 job waits.');
  });

  it('new questions Claude checked alone while GPT had no login are one alarm, gone when it is back', async () => {
    const [checker] = await db.sql<Array<{ account: string }>>`SELECT primary_account AS account FROM harness.agents WHERE slug = 'fact-checker'`;
    await db.sql`UPDATE harness.agents SET status = 'active', fallback_accounts = (SELECT array_agg(id) FROM harness.accounts WHERE provider = 'claude') WHERE slug = 'fact-checker'`;
    const account = (state: string, windows: object) => db.sql`UPDATE harness.accounts SET provider = 'codex', status = 'active', reserved_for_people = false, blocked_until = NULL, state = ${state}, windows = ${db.sql.json(windows as never)} WHERE id = ${checker!.account}`;
    const job = async (kind: string, status: string, error: string | null, at: string, result: object | null = null) => {
      const [item] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.items (mode, contract_version, difficulty, payload) SELECT mode, version, 'easy', '{}' FROM harness.contracts LIMIT 1 RETURNING id`;
      await db.sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, status, error, created_at, finished_at, result) VALUES (${kind}, 'fact-checker', ${item!.id}, ${status}, ${error}, ${new Date(at)}, ${status === 'done' ? new Date(at) : null}, ${db.sql.json(result as never)})`;
    };
    const put = 'waiting for an account: moon: blocked';
    await job('fact_check', 'queued', put, '2099-03-10T02:00:00Z');
    await job('fact_check', 'queued', put, '2099-03-10T11:00:00Z');
    await job('fact_check', 'queued', null, '2099-03-09T11:00:00Z');
    await job('fact_check', 'done', put, '2099-03-09T11:00:00Z');
    await job('quality_judge', 'queued', put, '2099-03-09T11:00:00Z');
    const alone = { checked: 'x', one_maker: true };
    for (const at of ['2099-03-09T20:00:00Z', '2099-03-10T01:00:00Z', '2099-03-10T03:00:00Z']) await job('fact_check', 'done', null, at, alone);
    await job('fact_check', 'done', null, '2099-03-10T03:30:00Z', { checked: 'x' });
    // GPT's last check: what Claude checked alone before it was another time GPT was away.
    for (const [model, status, at] of [['gpt-x', 'succeeded', '2099-03-09T21:00:00Z'], ['gpt-x', 'failed', '2099-03-10T02:30:00Z'], ['claude-x', 'succeeded', '2099-03-10T02:40:00Z']])
      await db.sql`INSERT INTO harness.runs (agent_slug, account_id, provider, model, prompt_version, worker, status, started_at) VALUES ('fact-checker', ${checker!.account}, ${model!.startsWith('gpt') ? 'codex' : 'claude'}, ${model!}, 'v', 'w', ${status!}, ${new Date(at!)})`;
    const said = async () => (await one('pistas')).board.alarms.filter((a) => a.key === 'gpt-gone').map((a) => a.plain);
    await account('auth', {});
    expect(await said()).toEqual(["GPT's account has lost its login: 2 new questions were checked by Claude alone and 2 new questions wait for the fact check since 10 Mar 05:00. Somebody must log in again on the HQ server"]);
    await account('ok', { seven_day: { seen_at: '2099-03-10T08:00:00Z' } });
    expect((await said())[0]).toContain('does not say how much of it is used');
    await account('ok', { seven_day: { seen_at: '2099-03-10T11:55:00Z' } });
    expect(await said()).toEqual([]);
  });

  it('a text without one of the twelve languages is found, in whatever game it is stored', async () => {
    const all = (text: string, without: string[] = []) => Object.fromEntries(['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'].filter((l) => !without.includes(l)).map((l) => [l, `${text} ${l}`]));
    const name = (text: string, without: string[] = []) => Object.fromEntries(['en', 'ka', 'ru', 'el', 'ar'].filter((l) => !without.includes(l)).map((l) => [l, text]));
    await db.sql`INSERT INTO darts501_days (day, number, content_version, category) VALUES ('2099-03-10', 9001, 1, ${db.sql.json({ title: all('Moon goals') })}), ('2099-03-11', 9002, 1, ${db.sql.json({ title: all('Moon goals'), note: { ...all('Zorb'), de: ' ' } })}), ('2099-03-12', 9003, 1, ${db.sql.json({ title: all('Moon goals', ['en']) })})`;
    await db.sql`INSERT INTO conexiones_days (day, number, content_version, board) VALUES
      ('2099-03-10', 9001, 1, ${db.sql.json({ groups: [{ title: all('Moon clubs') }], tiles: [{ id: 'a', name: name('Ollo Brindle') }] })}),
      ('2099-03-11', 9002, 1, ${db.sql.json({ groups: [{ title: all('Moon clubs', ['fr']) }], tiles: [{ id: 'a', name: name('Ollo Brindle', ['el']) }] })}),
      ('2099-03-12', 9003, 1, ${db.sql.json({ groups: [{ title: name('Moon clubs') }], tiles: [{ id: 'a', name: name('Ollo Brindle') }] })})`;
    await db.sql`INSERT INTO codenames_word_days (day, number, content_version, boards) VALUES ('2099-03-10', 9001, 1, ${db.sql.json(Object.fromEntries(Object.keys(all('x', ['id'])).map((l) => [l, { cards: [] }])))})`;
    const { board } = await one('darts501');
    const lacks = (key: string) => board.languages.find((c) => c.key === key)!.lacks;
    expect(lacks('darts501')).toEqual([{ item: '2099-03-11', languages: ['de'] }, { item: '2099-03-12', languages: ['en'] }]);
    // A name may lack the languages with Latin letters, what a group says may not.
    expect(lacks('conexiones')).toEqual([{ item: '2099-03-11', languages: ['fr', 'el'] }, { item: '2099-03-12', languages: ['es', 'tr', 'pt', 'de', 'fr', 'it', 'id'] }]);
    expect(lacks('codenames')).toEqual([{ item: '2099-03-10', languages: ['id'] }]);
    expect(lacks('dato-falso')).toEqual([]);
    expect(board.alarms.find((a) => a.key === 'language:darts501')?.plain).toBe('Darts 501: 2 coming days without English, German, the first 2099-03-11. Players see English there');
  });
});

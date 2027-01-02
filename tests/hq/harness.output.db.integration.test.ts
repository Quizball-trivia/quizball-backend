import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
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
const { config } = await import('../../src/core/config.js');
const { supplyWarnings } = await import('../../src/modules/harness/harness.game-supply.js');
const { tournament } = await import('./race.fixtures.js');
const { ROOM_LOCALES } = await import('../../src/modules/room/room.types.js');
const { output } = await import('../../src/modules/harness/harness.output.js');
const { kickOffCopies } = await import('../../src/modules/harness/harness.kick-off-copies.js');
const { goalBoards } = await import('../../src/modules/harness/harness.goal-boards.js');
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

  it('says what the weekly reading for repeats found, of the last week that is read to the end', async () => {
    const [agent] = await db.sql<Array<{ slug: string }>>`SELECT slug FROM harness.agents WHERE slug = 'content-planner'`;
    const week = async (monday: string, status: string, results: ReadonlyArray<object | null>) => {
      for (const result of results) await db.sql`INSERT INTO harness.jobs (kind, agent_slug, status, input, result, created_at) VALUES ('repeat_sample', ${agent!.slug}, ${result ? 'done' : status}, ${db.sql.json({ week: monday, items: fresh })}, ${result ? db.sql.json(result as never) : null}, ${new Date(`${monday}T06:00:00Z`)})`;
    };
    const [cat] = await db.sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES ('moon-repeats', '{"en":"Moon"}') RETURNING id`;
    const ask = async (en: string, ranked = true, status = 'published') => (await db.sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, prompt, status, ranked_eligible, visibility) VALUES (${cat!.id}, 'mcq_single', 'easy', ${db.sql.json({ en })}, ${status}, ${ranked}, 'public') RETURNING id`)[0]!.id;
    const [now, older, page, out] = [await ask('Who won the Moon Cup?'), await ask('Which club won the Moon Cup?'), await ask('Who won it?', false), await ask('Gone?', true, 'archived')];
    let fresh: string[] = [];
    const twin = { id: now, twin: older };
    const said = async () => { const { board } = await one('pistas'); return [board.repeatSample ?? null, board.alarms.find((a) => a.key === 'repeats:bank')?.text ?? null]; };
    await week('2099-02-16', 'done', [{ read: 100, repeats: [twin] }]);
    expect(await said()).toEqual([null, null]);
    const nine = Array.from({ length: 9 }, () => twin);
    await week('2099-03-02', 'failed', [{ read: 60, repeats: [...nine] }, { read: 20, repeats: [twin] }, null]);
    expect(await said()).toEqual([{ week: '2099-03-02', read: 80, repeats: 10, pages: { read: 0, repeats: 0 }, pairs: Array.from({ length: 3 }, () => ['Who won the Moon Cup?', 'Which club won the Moon Cup?']) },
      expect.stringMatching(/^Of 80 random new ones .* it calls 10 a repeat of an older one .*What to do: .*“Who won the Moon Cup\?” repeats “Which club won the Moon Cup\?”/)]);
    await week('2099-03-09', 'queued', [{ read: 60, repeats: [] }, null]);
    expect((await said())[0]).toMatchObject({ week: '2099-03-02' });
    await db.sql`UPDATE harness.jobs SET status = 'done', result = '{"read": 20, "repeats": []}' WHERE kind = 'repeat_sample' AND status = 'queued'`;
    expect(await said()).toEqual([{ week: '2099-03-09', read: 80, repeats: 0, pages: { read: 0, repeats: 0 }, pairs: [] }, null]);
    // No alarm, and the page has the number all the same.
    expect((await one('pistas')).board.repeatsSaid).toMatch(/^In the games: Of 80 random new ones .* it calls 0 a repeat/);
    // One of a quiz page, on either side, is apart; one that was taken out since repeats nothing any more.
    fresh = [now, page];
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'repeat_sample'`;
    await week('2099-03-09', 'done', [{ read: 90, repeats: [twin, { id: page, twin: older }, { id: now, twin: page }, { id: out, twin: older }, { id: now, twin: out }] }]);
    expect((await said())[0]).toEqual({ week: '2099-03-09', read: 89, repeats: 1, pages: { read: 1, repeats: 2 }, pairs: [['Who won the Moon Cup?', 'Which club won the Moon Cup?']] });
    await expect(db.sql.savepoint((tx) => tx`INSERT INTO harness.jobs (kind, agent_slug, input) VALUES ('repeat_sample', ${agent!.slug}, '{}')`)).rejects.toThrow(/harness_jobs_target/);
  });

  it('uses full days of stock at the two warning thresholds', () => {
    const alerts = (have: number) => supplyWarnings([{ game: 'moon', name: 'Moon', have, need: 5 }]);
    expect(alerts(69)).toMatchObject([{ level: 'red', text: expect.stringContaining('13 days') }]);
    expect(alerts(70)).toMatchObject([{ level: 'orange', text: expect.stringContaining('14 days') }]);
    expect(alerts(149)).toMatchObject([{ level: 'orange' }]);
    expect(alerts(150)).toEqual([]);
  });

  it('counts gaps in unique race labels and details on stored days', async () => {
    const race = { data: tournament('MOON'), racers: [] };
    const raw = '8–9 vs Moonland · 2098';
    race.data.stats[0]!.details!.extra = { en: raw, es: raw, ka: raw, tr: 'translated' };
    race.data.stats[0]!.details!.local = { en: raw, es: '8–9 vs Lunaria · 2098', ka: 'local', tr: 'local' };
    await db.sql`INSERT INTO football_race_days (day, number, content_version, race)
      VALUES ('2099-03-11', 3101, 1, ${db.sql.json(race)})`;
    const alert = (await one('pistas')).board.alarms.find((a) => a.key === 'languages:Horserace');
    expect(alert?.text).toContain('ka (15)');
    expect(alert?.text).toContain('es (1)');
  });

  it('warns separately about empty active games even with no work queued', async () => {
    await db.sql`DELETE FROM daily_challenge_configs`;
    await db.sql`INSERT INTO daily_challenge_configs (challenge_type, is_active, settings) VALUES
      ('moneyDrop', true, '{"questionCount":5}'), ('careerPath', true, '{"questionCount":3}'),
      ('countdown', true, '{"roundCount":2}'), ('statSniper', false, '{"questionCount":4}')`;
    const { board } = await one('pistas');
    const red = board.alarms.filter((a) => a.level === 'red').map((a) => a.key);
    expect(red).toEqual(expect.arrayContaining(['short:moneyDrop', 'short:countdown', 'short:careerPath', 'short:party-quiz', 'short:aproximado']));
    expect(red).not.toContain('short:statSniper');
  });

  it('finds a missing board and a blank title before fallback, and clears both after repair', async () => {
    const titles = Object.fromEntries(ROOM_LOCALES.map((l) => [l, 'Orbit']));
    const boards = Object.fromEntries(ROOM_LOCALES.map((l) => [l, {}]));
    await db.sql`INSERT INTO codenames_word_days (day, number, content_version, boards)
      VALUES ('2099-03-11', 3101, 1, ${db.sql.json(boards)}::jsonb - 'ar')`;
    await db.sql`INSERT INTO darts501_days (day, number, content_version, category)
      VALUES ('2099-03-11', 3101, 1, ${db.sql.json({ title: { ...titles, fr: ' ' }, note: null })})`;
    const gaps = async () => (await one('pistas')).board.alarms.filter((a) => ['languages:Codenames', 'languages:Darts 501'].includes(a.key)).map((a) => a.text);
    expect(await gaps()).toEqual(['Codenames is missing boards in ar (1).', 'Darts 501 is missing translations in fr (1).']);
    await db.sql`UPDATE codenames_word_days SET boards = ${db.sql.json(boards)} WHERE number = 3101`;
    await db.sql`UPDATE darts501_days SET category = ${db.sql.json({ title: titles })} WHERE number = 3101`;
    expect(await gaps()).toEqual([]);
  });

  it('says first, and in red, that the round of Kick Off copies has switched itself off, until a person switches it on again', async () => {
    const said = async () => (await one('pistas')).board.alarms.findIndex((a) => a.key === 'kick-off-copies' && a.level === 'red' && a.plain.includes('A person has to look at the list'));
    expect(await said()).toBe(-1);
    await set('copies.state', { stopped: { at: 'x', off: 25, more: 7 } });
    await set('copies.mode', 'off');
    expect(await said()).toBe(0);
    await set('copies.mode', 'on');
    expect(await said()).toBe(-1);
  });

  it('says that refused right answers have nobody to work on them, after a day', async () => {
    const row = (n: number, owner: string, action: string, at: string, verdict = 'right', state = 'found') => db.sql`
      INSERT INTO harness.refused_answers (id, day, game, question, answer, players, verdict, action, owner, state, state_at)
      VALUES (${String(n).padStart(16, '0')}, '2099-03-01', 'moon-quiz', 'q', ${`a${n}`}, 1, ${verdict}, ${action}, ${owner}, ${state}, ${new Date(at)})`;
    const said = async () => (await one('pistas')).board.alarms.find((a) => a.key === 'no-step:refused-answers');
    await row(1, 'Spelling list', 'goes in tonight', '2099-03-01T00:00:00Z');
    for (const [i, who] of ['person', 'Human', 'owner', ' '].entries()) await row(20 + i, who, 'whose name is it', '2099-03-01T00:00:00Z');
    await row(3, 'Answer hunter', 'find a source', '2099-03-10T00:00:00Z');
    await row(4, 'Answer hunter', '', '2099-03-01T00:00:00Z', 'right', 'rejected');
    await row(5, 'Answer hunter', '', '2099-03-01T00:00:00Z', 'wrong', 'rejected');
    await row(9, 'Answer hunter', 'find a source', '2026-12-30T00:00:00Z');
    expect(await said()).toBeUndefined();
    await row(6, 'Answer hunter', 'find a source', '2099-03-08T00:00:00Z');
    // The page for a person leaves this one out: he cannot do anything about it.
    await row(8, 'person', "X is not in the games' own list of footballers", '2099-03-09T00:00:00Z');
    await row(7, 'Spelling list', '', '2099-03-07T08:00:00Z');
    expect(await said()).toMatchObject({ level: 'orange', text: 'Answers players typed: 3 new right answers are still refused and nobody works on them, the oldest since 7 Mar 12:00. Besides, 1 old one from before 1 January 2027 is left' });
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

  it('Football Treble without a list of footballers is an alarm only while the game can be played', async () => {
    const flags = config as unknown as { ROOM_GAMES_DISABLED: string[] };
    const before = flags.ROOM_GAMES_DISABLED;
    await db.sql`DELETE FROM room_pool WHERE game = 'football_treble'`;
    const later = async (hours = 0) => { output.clearCache(); return output.board(new Date(Date.now() + hours * 3_600_000)); };
    const alarms = (board: Awaited<ReturnType<typeof later>>) => board.alarms.filter((a) => a.key.endsWith(':football-treble')).map((a) => a.level);
    try {
      flags.ROOM_GAMES_DISABLED = ['football_treble'];
      const off = await later();
      expect(off.outputs.find((o) => o.key === 'football-treble')!.state).toBe('off');
      expect(alarms(off)).toEqual([]);
      flags.ROOM_GAMES_DISABLED = [];
      await later(); // the first look notes since when it is missing
      expect(alarms(await later(1))).toEqual(['red']);
    } finally { flags.ROOM_GAMES_DISABLED = before; }
  });

  it('counts the Tic Tac Toe answers that wait, since the night they began to', async () => {
    await db.sql`DELETE FROM football_grid_answer_nights`;
    for (const [night, status, added, waiting] of [['2099-03-01', 'updated', 5, 0], ['2099-03-02', 'nothing_new', 0, 7], ['2099-03-09', 'nothing_new', 0, 9]] as const) {
      await db.sql`INSERT INTO football_grid_answer_nights (night, ran_at, status, facts_added, waiting) VALUES (${night}, ${new Date(`${night}T04:00:00Z`)}, ${status}, ${added}, ${waiting})`;
    }
    expect((await one('football-grid')).line).toMatchObject({ state: 'stopped', waiting: 9, waitingSince: '2099-03-02T04:00:00.000Z', since: '2099-03-02T04:00:00.000Z' });
  });

  it('a day that a good spare one left is said a day later, a near one at once', async () => {
    await db.sql`DELETE FROM name_chain_days WHERE day >= '2099-01-01'`;
    await set('days.name-chain.store', true);
    for (const [i, day] of ['2099-03-10', '2099-03-11', '2099-03-20', '2099-03-22'].entries()) await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES (${day}, ${9001 + i}, 1, '{"release":"moon","seed":1}')`;
    const holes = async () => (await one('name-chain')).line.gaps!.holes;
    expect(await holes()).toEqual(['2099-03-12', '2099-03-13', '2099-03-14', '2099-03-15', '2099-03-16']);
    // Nobody ever set its switch, so it is on: the same.
    await db.sql`DELETE FROM harness.policies WHERE key = 'days.name-chain.store'`;
    expect(await holes()).toEqual(['2099-03-12', '2099-03-13', '2099-03-14', '2099-03-15', '2099-03-16']);
    await db.sql`UPDATE harness.policies SET value = jsonb_set(value, '{of,name-chain 2099-03-21}', '"2099-03-09T10:00:00Z"') || '{"at": "2099-03-10T11:00:00Z"}' WHERE key = 'since.holes'`;
    expect(await holes()).toEqual(['2099-03-12', '2099-03-13', '2099-03-14', '2099-03-15', '2099-03-16', '2099-03-21']);
  });

  it('Card Detective without a stored day today is no alarm: the game deals one itself', async () => {
    await set('days.card-detective.store', true);
    await db.sql`DELETE FROM card_detective_days WHERE day >= '2099-01-01'`;
    expect((await one('card-detective')).board.alarms.filter((a) => /^(today|hole):card-detective/.test(a.key))).toEqual([]);
  });

  it('a stored day with a weak puzzle is said, until it is over', async () => {
    await db.sql`DELETE FROM shared_player_days WHERE day >= '2099-01-01'`;
    await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES ('2099-03-11', 9001, 77, '{}')`;
    await db.sql`INSERT INTO harness.day_readings (game, status, made, seen, result, finished_at) VALUES ('shared-player', 'done', '[{"day":"2099-03-11","version":"77","items":[]}]', '', ${db.sql.json({ stored: ['2099-03-11'], again: [], kept: [{ day: '2099-03-11', key: 'k', text: 'Zorquib', reasons: ['dull'], doubt: '', why: '' }] })}, now())`;
    const said = async () => (await one('pistas')).board.alarms.filter((a) => a.key.startsWith('weak-day:'));
    expect(await said()).toMatchObject([{ key: 'weak-day:shared-player', level: 'orange', text: expect.stringMatching(/^Played for Both: 11 Mar has one weak puzzle\./) }]);
    // Somebody gave the day another puzzle.
    await db.sql`UPDATE shared_player_days SET content_version = 78 WHERE day = '2099-03-11'`;
    expect(await said()).toEqual([]);
    await db.sql`DELETE FROM shared_player_days WHERE day >= '2099-01-01'`;
    await db.sql`DELETE FROM harness.day_readings`;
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
    expect((await at('2099-03-11T12:30:00Z')).state).toBe('ok');
    expect(await at('2099-03-11T13:30:00Z')).toMatchObject({ state: 'stopped', since: '2099-03-10T12:00:00.000Z' });
    await noteSince(db.sql as never, 'short', [], new Date('2099-03-11T13:31:00Z'));
    expect((await at('2099-03-11T13:32:00Z')).state).toBe('ok');
  });

  const claude = async () => (await db.sql<Array<{ id: string }>>`SELECT id FROM harness.accounts WHERE provider = 'claude' AND status = 'active' AND NOT reserved_for_people ORDER BY id`).map((r) => r.id);
  /** The worker is there, and an agent has just run. */
  const atWork = async (last = '2099-03-10T11:50:00Z', seen = '2099-03-10T11:55:00Z') => {
    await db.sql`DELETE FROM harness.runs`;
    await db.sql`UPDATE harness.agents SET status = 'active'`;
    await db.sql`INSERT INTO harness.runs (agent_slug, provider, model, prompt_version, worker, status, started_at, ended_at) SELECT slug, provider, model, '1', 't', 'succeeded', ${new Date(last)}, ${new Date(new Date(last).getTime() + 60_000)} FROM harness.agents WHERE slug = 'content-planner'`;
    await db.sql`DELETE FROM harness.worker_skills`;
    await db.sql`INSERT INTO harness.worker_skills (skill, seen_at) VALUES ('moon', ${new Date(seen)})`;
  };
  const job = async (kind: string, slug: string, made: string, over: { from?: string; error?: string; wrote?: string; status?: string; done?: string } = {}) => {
    const [item] = ITEM_JOBS.includes(kind) ? await db.sql<Array<{ id: string }>>`INSERT INTO harness.items (mode, contract_version, difficulty, payload, version) SELECT mode, version, 'easy', '{}', 1 FROM harness.contracts LIMIT 1 RETURNING id` : [];
    await db.sql`
    INSERT INTO harness.jobs (kind, agent_slug, status, item_id, item_version, input, created_at, not_before, error, error_at, finished_at)
    VALUES (${kind}, ${slug}, ${over.status ?? 'queued'}, ${item?.id ?? null}, ${item ? 1 : null}, '{"items":[],"round":1}', ${new Date(made)}, ${new Date(over.from ?? made)}, ${over.error ?? null}, ${over.wrote ? new Date(over.wrote) : null}, ${over.done ? new Date(over.done) : null})`;
  };
  const ITEM_JOBS = ['quality_judge', 'fact_check', 'localize', 'locale_check'];

  it('counts a planned job from its time on, and one that was put off since it was made', async () => {
    await atWork();
    const queues = async () => (await one('pistas')).board.queues;
    await job('refusal_read', 'refusal-reader-codex', '2099-03-01T00:00:00Z', { from: '2099-03-11T00:00:00Z' });
    await job('refusal_read', 'refusal-reader-codex', '2099-03-01T00:00:00Z', { from: '2099-03-10T11:20:00Z' });
    // One that failed for another reason waits for its next try, not for an account.
    await job('refusal_read', 'refusal-reader-codex', '2099-03-01T00:00:00Z', { from: '2099-03-10T12:10:00Z', error: 'the page did not open' });
    expect(await queues()).toEqual([]);
    await job('refusal_read', 'refusal-reader-codex', '2099-03-10T06:00:00Z', { from: '2099-03-10T12:10:00Z', error: 'waiting for an account: moon-1: blocked until 2099-03-10T13:00:00Z', wrote: '2099-03-10T11:10:00Z' });
    expect(await queues()).toMatchObject([{ agent: 'refused-answers', waiting: 2, since: '2099-03-10T06:00:00.000Z', cause: 'accounts', backAt: '2099-03-10T13:00:00.000Z', kinds: ['refusal_read'] }]);
    // Written more than an hour and a quarter ago, the word says nothing of now.
    await db.sql`UPDATE harness.jobs SET error_at = ${new Date('2099-03-10T10:40:00Z')} WHERE error_at IS NOT NULL`;
    expect(await queues()).toMatchObject([{ agent: 'refused-answers', cause: 'stands' }]);
    await job('refusal_read', 'refusal-reader-claude', '2099-03-10T09:00:00Z', { status: 'done', done: '2099-03-10T11:10:00Z' });
    expect(await queues()).toEqual([]);
  });

  it('an agent is at work only while its hold on the job lives and it began within the hour; what was done or failed since is counted, also by another agent', async () => {
    await atWork();
    await job('refusal_read', 'refusal-reader-codex', '2099-03-10T08:00:00Z');
    const said = async () => (await one('pistas')).board.queues.map((q) => [q.agent, q.cause]);
    expect(await said()).toEqual([['refused-answers', 'stands']]);
    const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, status, input, created_at, started_at, lease_owner, lease_token, lease_until) VALUES ('refusal_read', 'refusal-reader-claude', 'running', '{"items":[],"round":2}', '2099-03-10T08:00:00Z', '2099-03-10T11:50:00Z', 'w', gen_random_uuid(), '2099-03-10T12:05:00Z') RETURNING id`;
    expect(await said()).toEqual([]);
    // Its worker is gone, or it hangs with its hold renewed again and again.
    await db.sql`UPDATE harness.jobs SET lease_until = '2099-03-10T11:58:00Z' WHERE id = ${run!.id}`;
    expect(await said()).toEqual([['refused-answers', 'stands']]);
    await db.sql`UPDATE harness.jobs SET lease_until = '2099-03-10T12:05:00Z', started_at = '2099-03-10T10:30:00Z' WHERE id = ${run!.id}`;
    expect(await said()).toEqual([['refused-answers', 'stands']]);
    const over = (status: string, at: string) => db.sql`UPDATE harness.jobs SET status = ${status}, lease_owner = NULL, lease_token = NULL, lease_until = NULL, finished_at = ${new Date(at)} WHERE id = ${run!.id}`;
    await over('failed', '2099-03-10T11:30:00Z');
    expect(await said()).toEqual([['refused-answers', 'fails']]);
    await over('done', '2099-03-10T10:50:00Z');
    expect(await said()).toEqual([['refused-answers', 'stands']]);
    await over('done', '2099-03-10T11:30:00Z');
    expect(await said()).toEqual([]);
  });

  it('a round of the servers that does not end is red, and one that was never noted is nothing', async () => {
    await db.sql`DELETE FROM harness.policies WHERE key LIKE 'since.rounds.%'`;
    const said = async () => (await one('pistas')).board.alarms.filter((a) => a.key.startsWith('round')).map((a) => [a.key, a.level]);
    expect(await said()).toEqual([]);
    const { noteSince } = await import('../../src/modules/harness/harness.since.js');
    const { ROUNDS } = await import('../../src/modules/harness/harness.rounds.js');
    await noteSince(db.sql as never, ROUNDS.half, ['Quality Reader not started'], new Date('2099-03-10T10:20:00Z'));
    await noteSince(db.sql as never, ROUNDS.half, ['Quality Reader not started'], new Date('2099-03-10T11:50:00Z'));
    expect(await said()).toEqual([['round-steps', 'orange']]);
    await noteSince(db.sql as never, ROUNDS.half, [], new Date('2099-03-10T11:55:00Z'));
    expect(await said()).toEqual([]);
    await db.sql`UPDATE harness.policies SET value = jsonb_set(value, '{at}', '"2099-03-10T10:20:00Z"') WHERE key = 'since.rounds.half'`;
    expect(await said()).toEqual([['rounds', 'red']]);
    // While HQ is paused nothing is started, and only the pause is said.
    await db.sql`UPDATE harness.settings SET paused = true`;
    expect(await said()).toEqual([]);
    await db.sql`UPDATE harness.settings SET paused = false`;
    await db.sql`DELETE FROM harness.policies WHERE key LIKE 'since.rounds.%'`;
  });

  it('leaves out work that nobody would be given: of an agent that is switched off, and of a question that has moved on', async () => {
    await atWork();
    await db.sql`UPDATE harness.agents SET status = 'paused' WHERE slug = 'refusal-reader-codex'`;
    await job('refusal_read', 'refusal-reader-codex', '2099-03-10T06:00:00Z');
    await job('fact_check', 'fact-checker', '2099-03-10T06:00:00Z');
    await db.sql`UPDATE harness.items SET version = 3 WHERE id IN (SELECT item_id FROM harness.jobs)`;
    expect((await one('pistas')).board.queues).toEqual([]);
    await db.sql`UPDATE harness.jobs SET item_version = 3 WHERE kind = 'fact_check'`;
    expect((await one('pistas')).board.queues).toMatchObject([{ agent: 'new-questions', kinds: ['fact_check'] }]);
  });

  it('on a day all accounts are at their share says one thing for all the work that waits, in HQ and to the watch', async () => {
    await atWork();
    const ids = await claude();
    const reset = '2099-03-13T00:00:00Z';
    await db.sql`UPDATE harness.accounts SET state = 'ok', blocked_until = NULL, windows = ${db.sql.json({ seven_day: { status: 'allowed', utilization: 0.61, resets_at: reset, seen_at: '2099-03-10T11:50:00Z' } })}`;
    const error = `waiting for an account: ${ids.map((id) => `${id}: its share of the week is used (61% of 58%)`).join('; ')}`;
    for (const [kind, slug] of [['refusal_read', 'refusal-reader-claude'], ['quality_judge', 'quality-judge'], ['localize', 'localizer'], ['transfer_news', 'transfer-scout']] as const) await job(kind, slug, '2099-03-10T08:00:00Z', { from: '2099-03-10T12:30:00Z', error, wrote: '2099-03-10T11:40:00Z' });
    const { board } = await one('pistas');
    expect(board.queues.map((q) => q.cause)).toEqual(['accounts', 'accounts', 'accounts']);
    const about = board.alarms.filter((a) => /^(accounts|seat:|queue:)/.test(a.key));
    expect(about.map((a) => [a.key, a.level])).toEqual([['accounts', 'orange']]);
    expect(about[0]!.text).toMatch(/^AI accounts are used up, or have used their share of the week\. 3 kinds of work wait: .*New questions \(2 jobs since 10 Mar 12:00\).* The first goes on by itself about 10 Mar 21:52\./);
    const mock = vi.spyOn(output, 'board').mockResolvedValue({ ...board, notRead: [] });
    try {
      const told = (await output.alarms()).alarms.filter((a) => a.key === 'accounts');
      expect(told).toHaveLength(1);
      expect(ids.some((id) => told[0]!.text.includes(id))).toBe(false);
    } finally { mock.mockRestore(); }
    // An account has room again: the same alarm says so for an hour, and does not go and come back.
    await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now()`;
    const later = async (at: string) => { output.clearCache(); return (await output.board(new Date(at))).alarms.filter((a) => a.key === 'accounts').map((a) => a.text); };
    expect(await later('2099-03-10T12:10:00Z')).toEqual([expect.stringContaining('AI accounts have room again since 10 Mar 16:10')]);
    expect(await later('2099-03-10T13:05:00Z')).toHaveLength(1);
    expect(await later('2099-03-10T13:15:00Z')).toEqual([]);
  });

  it('while all agents are at work the lines behind them wait in silence for four hours', async () => {
    await atWork();
    await db.sql`UPDATE harness.settings SET max_concurrent_runs = 4`;
    await db.sql`INSERT INTO harness.runs (agent_slug, provider, model, prompt_version, worker, status, started_at, ended_at) SELECT 'content-planner', 'claude', 'x', '1', 't', 'succeeded', t, t + interval '10 minutes' FROM generate_series(${new Date('2099-03-10T11:00:00Z')}::timestamptz, ${new Date('2099-03-10T11:50:00Z')}::timestamptz, interval '10 minutes') t, generate_series(1, 3)`;
    await job('refusal_read', 'refusal-reader-codex', '2099-03-10T09:00:00Z');
    expect((await one('pistas')).board.queues).toEqual([]);
    const note = async (of: Record<string, string>) => db.sql`INSERT INTO harness.policies AS p (key, value, note) VALUES ('since.queues', ${db.sql.json({ at: '2099-03-10T11:00:00Z', of })}, 'x') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    expect(Object.keys((await db.sql<Array<{ value: { of: object } }>>`SELECT value FROM harness.policies WHERE key = 'since.queues'`)[0]!.value.of)).toEqual(['turn refused-answers']);
    // It has been its turn for a while already.
    await note({ 'turn refused-answers': '2099-03-10T07:55:00Z' });
    expect((await one('pistas')).board.queues).toMatchObject([{ agent: 'refused-answers', cause: 'turn' }]);
  });

  it('says in one line that the worker is gone, or that the runs of the day are used', async () => {
    await atWork('2099-03-10T10:30:00Z', '2099-03-10T10:40:00Z');
    await job('refusal_read', 'refusal-reader-codex', '2099-03-10T11:00:00Z'); await job('localize', 'localizer', '2099-03-10T11:10:00Z');
    const said = async () => (await one('pistas')).board.alarms.filter((a) => a.key.startsWith('queue:'));
    expect(await said()).toMatchObject([{ key: 'queue:all', level: 'red', text: expect.stringContaining('The worker has not been heard of for an hour') }]);
    await atWork();
    await db.sql`UPDATE harness.settings SET daily_run_limit = 7`;
    await db.sql`INSERT INTO harness.daily_claims (day, n) VALUES ('2099-03-10', 7) ON CONFLICT (day) DO UPDATE SET n = 7`;
    expect(await said()).toMatchObject([{ key: 'queue:all', level: 'orange', text: expect.stringContaining('all 7 runs of today') }]);
  });

  describe('nobody finishes anything', () => {
    const red = async () => (await one('pistas')).board.alarms.filter((a) => a.key === 'nothing-done' || a.key === 'queue:all').map((a) => [a.key, a.level, a.text]);
    const waits = async () => { await atWork(); await job('refusal_read', 'refusal-reader-codex', '2099-03-10T10:30:00Z'); await job('quality_read', 'quality-reader', '2099-03-10T11:40:00Z'); };

    it('for an hour, while work that could run waits: red, with how many and since when', async () => {
      await waits();
      await job('localize', 'localizer', '2099-03-10T09:00:00Z', { status: 'done', done: '2099-03-10T10:59:00Z' });
      await job('localize', 'localizer', '2099-03-10T09:00:00Z', { status: 'failed', done: '2099-03-10T11:30:00Z' });
      expect(await red()).toEqual([['nothing-done', 'red', expect.stringMatching(/for an hour, and 2 jobs wait that could run, the oldest since 10 Mar 14:30\./)]]);
    });
    it('one job that went well within the hour, whoever did it: nothing', async () => {
      await waits();
      await job('localize', 'localizer', '2099-03-10T09:00:00Z', { status: 'done', done: '2099-03-10T11:01:00Z' });
      expect(await red()).toEqual([]);
    });
    it('work that waits less than an hour, or is planned for later: nothing', async () => {
      await atWork();
      await job('refusal_read', 'refusal-reader-codex', '2099-03-10T11:01:00Z'); await job('quality_read', 'quality-reader', '2099-03-09T11:00:00Z', { from: '2099-03-10T13:00:00Z' });
      expect(await red()).toEqual([]);
    });
    it('while HQ is paused and in the first hour after: nothing', async () => {
      await waits();
      await db.sql`UPDATE harness.settings SET paused = true`;
      expect(await red()).toEqual([]);
      await db.sql`UPDATE harness.settings SET paused = false, updated_at = '2099-03-10T11:05:00Z'`;
      expect(await red()).toEqual([]);
      await db.sql`UPDATE harness.settings SET updated_at = '2099-03-10T10:55:00Z'`;
      expect(await red()).toHaveLength(1);
    });
    it('the runs of the day are used, now or within the hour: no red', async () => {
      await waits();
      await db.sql`UPDATE harness.settings SET daily_run_limit = 7`;
      await db.sql`INSERT INTO harness.daily_claims (day, n) VALUES ('2099-03-10', 7) ON CONFLICT (day) DO UPDATE SET n = 7`;
      expect((await red()).map(([key, level]) => [key, level])).toEqual([['queue:all', 'orange']]);
      // 00:30 in Georgia: the new day has its runs, and nobody has had an hour yet. At 01:30 somebody has.
      const at = async (now: string) => { output.clearCache(); return (await output.board(new Date(now))).alarms.some((a) => a.key === 'nothing-done'); };
      await atWork('2099-03-10T21:20:00Z', '2099-03-10T21:25:00Z');
      expect([await at('2099-03-10T20:30:00Z'), await at('2099-03-10T21:30:00Z')]).toEqual([false, true]);
    });
    it('an agent whose accounts are at their limit or their share is no reason, one whose accounts are only busy is', async () => {
      await atWork();
      const put = async (error: string) => { await db.sql`DELETE FROM harness.jobs`; await job('refusal_read', 'refusal-reader-codex', '2099-03-10T09:00:00Z'); await job('refusal_read', 'refusal-reader-codex', '2099-03-10T09:00:00Z', { from: '2099-03-10T12:20:00Z', error: `waiting for an account: ${error}`, wrote: '2099-03-10T11:20:00Z' }); return (await red()).map(([key]) => key); };
      expect(await put('moon-1: its share of the week is used (75% of 74%)')).toEqual([]);
      expect(await put('moon-1: five_hour limit reached')).toEqual([]);
      expect(await put('moon-1: busy (1/1)')).toEqual(['nothing-done']);
    });
    it('jobs that go back to the queue again and again wait since they were made, one that is tried again tomorrow does not', async () => {
      await atWork();
      await job('refusal_read', 'refusal-reader-codex', '2099-03-10T09:00:00Z', { from: '2099-03-10T12:05:00Z', error: 'waiting for an account: moon-1: busy (1/1)', wrote: '2099-03-10T11:58:00Z' });
      expect(await red()).toEqual([['nothing-done', 'red', expect.stringContaining('1 job waits that could run, the oldest since 10 Mar 13:00')]]);
      await db.sql`UPDATE harness.jobs SET error = 'The answer was no JSON', attempts = 1`;
      expect(await red()).toHaveLength(1);
      await db.sql`UPDATE harness.jobs SET not_before = '2099-03-11T09:00:00Z'`;
      expect(await red()).toEqual([]);
    });
    it('a worker that is gone is said once', async () => {
      await waits(); await atWork('2099-03-10T09:30:00Z', '2099-03-10T09:40:00Z');
      expect((await red()).map(([key, level]) => [key, level])).toEqual([['queue:all', 'red']]);
    });
  });

  it('says how many finished questions nobody could look at, once they wait for an hour', async () => {
    const item = async (stage: string, failed: string[]) => {
      const [i] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.items (mode, contract_version, difficulty, payload, stage) VALUES ('classic', 1, 'easy', '{}', ${stage}) RETURNING id`;
      for (const at of failed) await db.sql`INSERT INTO harness.events (type, level, message, item_id, created_at) VALUES ('last_look_failed', 'warn', 'limit', ${i!.id}, ${new Date(at)})`;
    };
    await item('localized', []);
    await item('live', ['2099-03-09T00:00:00Z']);
    // Released as a draft: it stays approved, but it waits no more.
    const [draft] = await db.sql<Array<{ id: string }>>`INSERT INTO questions (type, difficulty, status, prompt, category_id) SELECT 'mcq_single', 'easy', 'draft', '{"en":"Which bell?"}', id FROM categories LIMIT 1 RETURNING id`;
    await item('approved', ['2099-03-09T00:00:00Z']);
    await db.sql`UPDATE harness.items SET question_id = ${draft!.id} WHERE stage = 'approved' AND id IN (SELECT item_id FROM harness.events WHERE type = 'last_look_failed' AND created_at = '2099-03-09T00:00:00Z')`;
    await item('localized', ['2099-03-10T11:10:00Z', '2099-03-10T11:20:00Z']);
    expect((await one('pistas')).board.queues).toEqual([]);
    await item('localized', ['2099-03-10T09:00:00Z', '2099-03-10T11:00:00Z']);
    const { board } = await one('pistas');
    expect(board.queues).toMatchObject([{ agent: 'last-look', waiting: 2, since: '2099-03-10T09:00:00.000Z' }]);
    expect(board.alarms.find((a) => a.key === 'queue:last-look')).toMatchObject({ level: 'orange', text: expect.stringContaining('2 jobs wait') });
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

  describe('one part that cannot be read', () => {
    afterEach(() => { vi.restoreAllMocks(); });
    /** A quarter of an hour later the page is read anew, and what was read before is still known. */
    const later = (ms = 15 * 60_000) => { const at = Date.now() + ms; vi.spyOn(Date, 'now').mockReturnValue(at); };
    const told = async (board: Awaited<ReturnType<typeof output.board>>) => { const mock = vi.spyOn(output, 'board').mockResolvedValue(board); try { return (await output.alarms()).at; } finally { mock.mockRestore(); } };
    const gone = (name: string) => db.sql.unsafe(`ALTER TABLE harness.${name} RENAME TO ${name}_away`);

    it('leaves out its own line and says so by name; everything else is there, and only the watch is told nothing', async () => {
      const whole = (await one('kick-off')).board;
      expect([whole.notRead, whole.unknown, whole.alarms.some((a) => a.key === 'not-read')]).toEqual([[], [], false]);
      await db.sql`DROP FUNCTION harness.classic_health CASCADE`;
      const { board, line } = await one('kick-off');
      expect(line).toBeUndefined();
      expect(board.outputs.map((o) => o.key)).toEqual(whole.outputs.map((o) => o.key).filter((k) => k !== 'kick-off'));
      expect(board.notRead).toEqual([{ key: 'kick-off', name: 'what Kick Off is short of', at: null }]);
      expect(board.unknown).toEqual([{ key: 'kick-off', name: 'Kick Off' }]);
      expect(board.alarms.find((a) => a.key === 'not-read')).toMatchObject({ level: 'orange', text: 'Not known just now: what Kick Off is short of. So nobody knows how it stands with Kick Off. HQ reads it again in a few minutes' });
      // A missing alarm would be told as solved.
      await expect(told(board)).rejects.toThrow('Not everything that stands still could be read');
    });

    it('shows the alarms also when their history cannot be written down', async () => {
      await db.sql`DROP TABLE harness.proof_days`;
      const { board } = await one('pistas');
      expect(board.notRead).toEqual([]);
      expect(await told(board)).toBe(board.at);
    });

    it('shows HQ what it knew before, with its time, and tells the watch nothing: it may have changed since', async () => {
      await one('pistas');
      await gone('type_drafts');
      later();
      const board = await output.board(NOW);
      const lines = board.notRead.find((p) => p.key === 'lines')!;
      expect(Date.parse(lines.at!)).toBeLessThan(Date.now() - 14 * 60_000);
      expect([board.unknown, board.outputs.some((o) => o.key === 'daily-challenges'), board.alarms.find((a) => a.key === 'not-read')?.text]).toEqual([[], true, expect.stringMatching(/^Could not be read just now, so this is from before: when something new last came \(\d+ \w+ \d\d:\d\d\)\. HQ reads it again in a few minutes$/)]);
      await expect(told(board)).rejects.toThrow('Not everything that stands still could be read just now');
      // Hours later that says nothing of now.
      later(7 * 3_600_000);
      expect((await output.board(NOW)).unknown.map((g) => g.key)).toContain('daily-challenges');
    });

    it('does not give a wrong reason when only the reason could not be read', async () => {
      await set('days.pistas.ahead', 30); await set('days.pistas.store', true);
      await db.sql`UPDATE harness.policies SET updated_at = ${new Date('2099-03-01T00:00:00Z')} WHERE key IN ('days.pistas.ahead', 'days.pistas.store')`;
      await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds, created_at) VALUES ('2099-03-10', 9001, 1, '[]', ${new Date('2099-03-01T00:00:00Z')})`;
      expect((await one('pistas')).line).toMatchObject({ state: 'stopped', why: 'Nothing works on it' });
      await gone('accounts');
      expect((await one('pistas')).line).toMatchObject({ state: 'stopped', why: 'Why could not be read just now' });
    });

    it.each([
      ['repeated questions', 'repeats', 'ALTER TABLE questions RENAME COLUMN prompt TO prompt_away'],
      ['the stock of the rooms', 'room-pools', 'ALTER TABLE room_pool RENAME COLUMN difficulty TO difficulty_away'],
      ['the stock of Missing XI and Pass Chain', 'daily-pools', 'ALTER TABLE daily_challenge_configs RENAME COLUMN settings TO settings_away'],
      ['that the round of Kick Off copies has stopped itself', 'copies', ''],
    ])('an alarm about %s is never called solved because it was not read', async (_what, key, breaks) => {
      // The copies: all was well when it was read, then the round stops itself, and that cannot be read.
      const spy = key === 'copies' ? vi.spyOn(kickOffCopies, 'alarm') : null;
      const whole = (await one('pistas')).board;
      expect(await told(whole)).toBe(whole.at);
      if (spy) spy.mockRejectedValue(new Error('canceling statement due to statement timeout')); else await db.sql.unsafe(breaks);
      later(3 * 3_600_000);
      const older = await output.board(NOW);
      expect(older.notRead.map((p) => [p.key, p.at !== null])).toContainEqual([key, true]);
      await expect(told(older)).rejects.toThrow('could be read just now');
      output.clearCache();
      const unknown = await output.board(NOW);
      expect(unknown.notRead.map((p) => [p.key, p.at])).toContainEqual([key, null]);
      await expect(told(unknown)).rejects.toThrow('could be read just now');
    });

    it('each shortage has its own time: one that is only known from before does not hold up another', async () => {
      await set('classic.kick_off.on', true);
      await one('kick-off');
      await db.sql.unsafe(`CREATE OR REPLACE FUNCTION harness.classic_health(p_cap integer DEFAULT 100) RETURNS TABLE(category_id uuid, slug text, views_30d bigint, pool bigint, in_pipeline bigint, needed bigint, shortage bigint, pool_easy bigint, pool_medium bigint, pool_hard bigint, pipe_easy bigint, pipe_medium bigint, pipe_hard bigint)
        LANGUAGE sql STABLE AS 'SELECT NULL::uuid, ''moon'', 0::bigint, 0::bigint, 0::bigint, 5::bigint, 5::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint'`);
      vi.spyOn(goalBoards, 'undrawnCount').mockRejectedValue(new Error('too slow'));
      later(3 * 3_600_000);
      const board = await output.board(NOW);
      expect(board.notRead.map((p) => p.key)).toEqual(['goals']);
      const [kick, goals] = [await sinceWhen(db.sql, 'short.kick-off'), board.notRead[0]!.at!];
      expect(kick.get('kick-off')?.getTime()).toBe(Date.now());
      // The page says when the oldest of them was counted.
      expect([board.countedAt, Date.parse(goals) < Date.now() - 2 * 3_600_000]).toEqual([goals, true]);
    });

    it('since when it is short is read too: not known, the watch hears nothing', async () => {
      await db.sql`DELETE FROM sky_shot_questions`;
      const since = await import('../../src/modules/harness/harness.since.js');
      await one('pistas');
      await db.sql.unsafe("CREATE FUNCTION pg_temp.no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'held'; END $$; CREATE TRIGGER no BEFORE INSERT ON harness.policies FOR EACH ROW WHEN (NEW.key LIKE 'since.%') EXECUTE FUNCTION pg_temp.no()");
      // Written it cannot be, but it can be read: then what was noted counts.
      expect((await one('pistas')).board.notRead).toEqual([]);
      expect((await since.sinceWhen(db.sql, 'short')).has('sky-shot-questions')).toBe(true);
    });

    it('does not forget since when a game is short', async () => {
      const since = new Date('2099-03-01T00:00:00Z');
      await noteSince(db.sql, 'short', ['sky-shot-questions', 'duels'], since);
      await db.sql.unsafe('ALTER TABLE sky_shot_questions RENAME COLUMN content TO content_away');
      const { board } = await one('pistas');
      expect(board.unknown.map((g) => g.key)).toEqual(expect.arrayContaining(['sky-shot-questions']));
      const kept = await sinceWhen(db.sql, 'short');
      expect([kept.get('sky-shot-questions')?.toISOString(), kept.has('duels')]).toEqual([since.toISOString(), false]);
    });

    it('says that it knows nothing at all, and not that nothing stands still', async () => {
      await gone('policies'); await gone('day_rounds'); await gone('type_drafts');
      await db.sql.unsafe('ALTER TABLE pistas_days RENAME COLUMN day TO day_away');
      output.clearCache();
      await expect(output.board(NOW)).rejects.toThrow('What stands still could not be read');
    });
  });

  it('what the one old note knew goes on in the three new ones', async () => {
    await db.sql`DELETE FROM harness.policies WHERE key LIKE 'since.short.%'`;
    const move = () => db.sql.unsafe(readFileSync(new URL('../../supabase/migrations/20261231370200_since_short_apart.sql', import.meta.url), 'utf8'));
    await move();
    expect(await db.sql`SELECT 1 FROM harness.policies WHERE key LIKE 'since.short.%'`).toHaveLength(0);
    const since = new Date('2099-03-01T00:00:00Z');
    await noteSince(db.sql, 'short.slow', ['kick-off'], since);
    await noteSince(db.sql, 'short.slow', ['kick-off', 'guess-the-goal'], new Date('2099-03-02T00:00:00Z'));
    await move(); await move();
    const of = async (key: string) => (await sinceWhen(db.sql, `short.${key}`)).get(key)?.toISOString();
    expect([await of('kick-off'), await of('guess-the-goal'), await of('daily-challenges')]).toEqual([since.toISOString(), '2099-03-02T00:00:00.000Z', undefined]);
    // The next look keeps the beginning.
    expect((await noteSince(db.sql, 'short.kick-off', ['kick-off'], NOW)).get('kick-off')).toEqual(since);
  });

  it('notes when the last word about a job was written, also the same word once more', async () => {
    const [{ slug }] = await db.sql<[{ slug: string }]>`SELECT slug FROM harness.agents LIMIT 1`;
    const [{ id }] = await db.sql<[{ id: string }]>`INSERT INTO harness.jobs (kind, agent_slug, status, input) VALUES ('refusal_read', ${slug}, 'queued', '{"items":[]}') RETURNING id`;
    const at = async () => (await db.sql<[{ at: Date | null }]>`SELECT error_at AS at FROM harness.jobs WHERE id = ${id}`)[0].at?.getTime() ?? null;
    expect(await at()).toBeNull();
    const word = () => db.sql`UPDATE harness.jobs SET error = 'waiting for an account: moon-1: limit' WHERE id = ${id}`;
    await word(); const first = await at();
    await db.sql`UPDATE harness.jobs SET priority = 3 WHERE id = ${id}`;
    expect(await at()).toBe(first);
    await db.sql`SELECT pg_sleep(0.02)`; await word();
    expect(await at()).toBeGreaterThan(first!);
    await db.sql`UPDATE harness.jobs SET error = NULL WHERE id = ${id}`;
    expect(await at()).toBeNull();
  });

  it('the way back brings the newest of the three notes into the old one', async () => {
    const undo = async () => { await db.sql.unsafe(readFileSync(new URL('../../supabase/rollbacks/20261231370200_since_short_apart_rollback.sql', import.meta.url), 'utf8').replace(/^BEGIN;$|^COMMIT;$/gm, '')); return db.sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'since.short.%' ORDER BY key`; };
    const day = (n: number) => new Date(`2099-03-0${n}T00:00:00.000Z`);
    await db.sql`DELETE FROM harness.policies WHERE key LIKE 'since.short.%'`;
    expect(await undo()).toHaveLength(0);
    // Until the 3rd all three were short. Since then Kick Off is well again, Guess the Goal is short anew, and nobody looked at the third.
    await noteSince(db.sql, 'short.slow', ['kick-off', 'guess-the-goal', 'daily-challenges'], day(3));
    await noteSince(db.sql, 'short.kick-off', [], day(5));
    await noteSince(db.sql, 'short.guess-the-goal', ['guess-the-goal'], day(4)); await noteSince(db.sql, 'short.guess-the-goal', ['guess-the-goal'], day(6));
    await noteSince(db.sql, 'short.daily-challenges', ['daily-challenges'], day(1));
    expect(await undo()).toEqual([{ key: 'since.short.slow', value: { at: day(6).toISOString(), of: { 'guess-the-goal': day(4).toISOString(), 'daily-challenges': day(3).toISOString() } } }]);
    // A server from before goes on from there.
    expect((await noteSince(db.sql, 'short.slow', ['guess-the-goal'], day(7))).get('guess-the-goal')).toEqual(day(4));
    // Without an old note.
    await db.sql`DELETE FROM harness.policies WHERE key LIKE 'since.short.%'`;
    await noteSince(db.sql, 'short.kick-off', ['kick-off'], day(2));
    expect(await undo()).toEqual([{ key: 'since.short.slow', value: { at: day(2).toISOString(), of: { 'kick-off': day(2).toISOString() } } }]);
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
    // One that fills again by itself is said with the work that waits for it.
    expect(board.alarms.some((a) => a.key.startsWith('seat:'))).toBe(false);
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
});

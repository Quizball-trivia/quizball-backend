import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Labels from players' answers on real Postgres with all migrations applied. Invented questions only.
 *   LABELS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_scout
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.LABELS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { correctKickOff, labels, sayRun, undoLabels, learnDaily } = await import('../../src/modules/harness/harness.labels.js');
const { footballGridDifficultyService } = await import('../../src/modules/football-grid/football-grid-difficulty.service.js');

const poolId = (id: string) => `zq-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
const boardRow = () => ({ board_id: randomUUID(), answers: 60, correct: 40, predicted_rate: 0.6, score: 0.6, weakest_cell_index: 0, weakest_cell_rate: 0.4, basis: 'measured', suggested: 'easy', verdict: 'move', cells: [] as never });
const night = new Date('2027-01-05T01:00:00Z');
const noon = new Date('2027-01-05T09:00:00Z');

describe.skipIf(!url)('labels from answers on real Postgres', () => {
  const s = () => db.sql;
  let category: string;
  /** A question in the bank and in Kick Off, answered `picks` times per option; the first option is right. */
  async function question(difficulty: string, picks: number[], over: { bank?: string; enabled?: boolean } = {}): Promise<{ id: string; item: string }> {
    const id = randomUUID(), item = poolId(id);
    await s()`INSERT INTO questions (id, category_id, type, difficulty, status, visibility, prompt) VALUES (${id}, ${category}, 'mcq_single', ${over.bank ?? difficulty}, 'published', 'public', ${s().json({ en: `Moon ${id}` })})`;
    await s()`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags) VALUES ('zone_match', ${item}, ${difficulty}, ${item}, ${s().json({ prompt: { en: `Moon ${id}` }, correctIndex: 0 })}, ${over.enabled ?? true}, ${['mcq']})`;
    await s()`INSERT INTO room_item_crowd (game, item_id, picks) VALUES ('zone_match', ${item}, ${picks})`;
    return { id, item };
  }
  const labelsOf = async (q: { id: string; item: string }) => (await s()<Array<{ pool: string; bank: string }>>`
    SELECT p.difficulty AS pool, q.difficulty AS bank FROM room_pool p, questions q WHERE p.item_id = ${q.item} AND p.game = 'zone_match' AND q.id = ${q.id}`)[0]!;
  /** Without the rows it hangs on, which these tests do not need. */
  const loose = (put: (tx: ReturnType<typeof postgres>) => Promise<unknown>) => s().begin(async (t) => { await t`SET LOCAL session_replication_role = replica`; await put(t as unknown as ReturnType<typeof postgres>); });
  const maker = async (id: string) => (await s()<Array<{ result: string | null; says: string; on_switch: boolean }>>`SELECT result, says, on_switch FROM harness.makers WHERE id = ${id}`)[0];

  beforeAll(async () => {
    if (!url) return;
    category = (await s()<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`moons-${randomUUID()}`}, ${s().json({ en: 'Moons' })}) RETURNING id`)[0]!.id;
  });
  const clean = async () => {
    await s()`DELETE FROM harness.label_changes`;
    await s()`DELETE FROM football_grid_board_difficulty`;
    await s()`DELETE FROM harness.makers WHERE id = 'kickoff-labels'`;
    await s()`UPDATE harness.makers SET on_switch = false, started_at = NULL, finished_at = NULL, result = NULL, last_ok_at = NULL, says = '' WHERE id = 'ttt-labels'`;
    await s()`DELETE FROM room_item_crowd WHERE game = 'zone_match'`;
    await s()`DELETE FROM room_pool WHERE game = 'zone_match'`;
    await loose((tx) => tx`DELETE FROM campaign_quiz_manual_questions WHERE quiz_slug = 'moons'`);
    await s()`DELETE FROM questions WHERE category_id = ${category}`;
  };
  beforeEach(async () => { vi.restoreAllMocks(); await clean(); });
  afterAll(async () => {
    if (url) { await clean(); await s()`DELETE FROM categories WHERE id = ${category}`; }
    await s().end();
  });

  type Daily = 'statSniper' | 'missingXi' | 'careerPath';
  const typeOf = (game: Daily) => ({ statSniper: 'stat_sniper', missingXi: 'missing_xi', careerPath: 'career_path' })[game];
  it.each(['statSniper', 'missingXi', 'careerPath'] as const)('learns %s once, from distinct members', async (game) => {
    const type = typeOf(game);
    const id = randomUUID(), key = 'labels.' + type;
    const item = { id, slots: [{}, {}, {}, {}] };
    const state = { answered: true, resolved: true, points: 50, claimed: ['a', 'b'], correct: true };
    await s()`INSERT INTO questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
      VALUES (${id}, ${category}, ${type}, 'hard', 'published', 'public', true, '{"en":"Moon league"}')`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, '{}')`;
    await loose(async (tx) => {
      await tx`INSERT INTO daily_challenge_attempts (user_id,challenge_type,challenge_day,locale,header,items,item_states,state)
        SELECT gen_random_uuid(),${game},current_date - 1,'en','{}',${tx.json([item])},${tx.json([state])},'finished' FROM generate_series(1,30)`;
      await tx`INSERT INTO daily_challenge_attempts (user_id,challenge_type,challenge_day,locale,header,items,item_states,state)
        SELECT user_id,${game},current_date - 2,'en','{}',items,item_states,'finished' FROM daily_challenge_attempts WHERE challenge_type = ${game}`;
    });
    expect(await learnDaily(game)).toBeNull();
    await s()`UPDATE harness.policies SET value = 'true' WHERE key = ${key}`;
    try {
      expect(await learnDaily(game)).toMatchObject({ looked: 1, changed: 1 });
      expect(await learnDaily(game)).toBeNull();
      expect(await s()`SELECT answers, right_count, now FROM harness.label_changes WHERE game = ${game}`).toMatchObject([{ answers: 30, right_count: 30, now: 'easy' }]);
      const level = async () => (await s()`SELECT difficulty FROM questions WHERE id=${id}`)[0]?.difficulty;
      expect(await level()).toBe('easy');
      await s()`UPDATE harness.policies SET value = 'false' WHERE key = ${key}`;
      expect(await learnDaily(game)).toBeNull();
      expect(await level()).toBe('easy');
      if (game === 'missingXi') await s()`UPDATE question_payloads SET payload = '{"revision":2}' WHERE question_id=${id}`;
      await s()`SELECT harness.undo_daily_levels(${type})`;
      expect(await level()).toBe(game === 'missingXi' ? 'easy' : 'hard');
      expect(await s()`SELECT * FROM harness.undo_daily_levels(${type})`).toMatchObject([{ restored: 0, skipped: 0 }]);
    } finally {
      await s()`UPDATE harness.policies SET value = 'false' WHERE key = ${key}`;
      await s()`DELETE FROM harness.policies WHERE key = ${key + '.day'}`;
      await s()`DELETE FROM daily_challenge_attempts WHERE challenge_type = ${game}`;
    }
  });

  /** A hard question of a daily game that members answered with these states. */
  async function daily(game: Daily, states: object[]): Promise<string> {
    const id = randomUUID();
    await s()`INSERT INTO questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
      VALUES (${id}, ${category}, ${typeOf(game)}, 'hard', 'published', 'public', true, ${s().json({ en: `Moon ${id}` })})`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, '{}')`;
    await loose((tx) => tx`INSERT INTO daily_challenge_attempts (user_id,challenge_type,challenge_day,locale,header,items,item_states,state)
      SELECT gen_random_uuid(),${game},current_date - 1,'en','{}',${tx.json([{ id, slots: [{}, {}] }])},jsonb_build_array(x),'finished' FROM jsonb_array_elements(${tx.json(states as never)}) x`);
    return id;
  }
  const solved = { answered: true, resolved: true, cause: 'answered', points: 100, claimed: ['a', 'b'] };
  const times = (n: number, state: object) => Array.from({ length: n }, () => state);
  const levelOf = async (id: string) => (await s()`SELECT difficulty FROM questions WHERE id = ${id}`)[0]!.difficulty;
  async function switchedOn(game: Daily, work: () => Promise<void>): Promise<void> {
    const key = `labels.${typeOf(game)}`;
    await s()`UPDATE harness.policies SET value = 'true' WHERE key = ${key}`;
    try { await work(); } finally {
      await s()`UPDATE harness.policies SET value = 'false' WHERE key = ${key}`;
      await s()`DELETE FROM harness.policies WHERE key = ${key + '.day'}`;
      await s()`DELETE FROM daily_challenge_attempts WHERE challenge_type = ${game}`;
    }
  }

  it('a career that was skipped or timed out is not solved, one never opened is no answer, and 29 members are not enough', async () => {
    const named = { answered: true, resolved: true, cause: 'answered', correct: true };
    const gone = (cause: string) => ({ resolved: true, cause, correct: false });
    const hard = await daily('careerPath', [...times(3, named), ...times(15, gone('skipped')), ...times(15, gone('timeout'))]);
    const easy = await daily('careerPath', [...times(28, named), ...times(4, { answered: true, resolved: true, cause: 'answered', correct: false })]);
    const few = await daily('careerPath', [...times(29, named), ...times(20, {})]);
    await switchedOn('careerPath', async () => {
      expect(await learnDaily('careerPath')).toMatchObject({ looked: 2, changed: 1, easier: 1 });
      expect([await levelOf(hard), await levelOf(easy), await levelOf(few)]).toEqual(['hard', 'easy', 'hard']);
    });
  });

  it('leaves quiz page questions out before it chooses the five of the night', async () => {
    const onPage: string[] = [];
    for (let i = 0; i < 5; i += 1) onPage.push(await daily('statSniper', times(40, solved)));
    await loose((tx) => tx`INSERT INTO campaign_quiz_manual_questions (quiz_slug, question_id) SELECT 'moons', unnest(${onPage}::uuid[])`);
    const free = await daily('statSniper', times(30, solved));
    await switchedOn('statSniper', async () => {
      expect(await learnDaily('statSniper')).toMatchObject({ looked: 1, changed: 1, waits: 0 });
      expect(await levelOf(free)).toBe('easy');
      expect(await levelOf(onPage[0]!)).toBe('hard');
    });
  });

  it('counts a Missing XI set that was skipped or ran out of time: solved with half the shirts, not solved with nobody named', async () => {
    const skipped = { resolved: true, cause: 'skipped', claimed: [], misses: 0 };
    const id = await daily('missingXi', [...times(30, solved), ...times(20, skipped), ...times(20, { ...skipped, cause: 'timeout' }), ...times(10, { ...solved, cause: 'skipped', claimed: ['a'] }), ...times(10, { ...solved, cause: 'timeout', claimed: ['a'] })]);
    await switchedOn('missingXi', async () => {
      // 50 of 90: not 30 of 90 (hard), and not 50 of 50 (easy).
      expect(await learnDaily('missingXi')).toMatchObject({ looked: 1, changed: 1 });
      expect(await levelOf(id)).toBe('medium');
    });
  });

  it('switches off and puts back what it can when somebody holds one question, and what was read stays read', async () => {
    const [held, free] = [await daily('statSniper', times(30, solved)), await daily('statSniper', times(30, solved))];
    await switchedOn('statSniper', async () => {
      await learnDaily('statSniper');
      expect([await levelOf(held), await levelOf(free)]).toEqual(['easy', 'easy']);
      await s()`INSERT INTO harness.question_watch (question_id, asked_at, seen_at) VALUES (${free}, clock_timestamp(), clock_timestamp()) ON CONFLICT (question_id) DO UPDATE SET seen_at = excluded.seen_at`;
      await s().begin(async (editor) => {
        await editor`SELECT 1 FROM questions WHERE id = ${held} FOR UPDATE`;
        expect(await s()`SELECT * FROM harness.undo_daily_levels('stat_sniper')`).toMatchObject([{ restored: 1, skipped: 1 }]);
      });
      expect((await s()`SELECT value FROM harness.policies WHERE key = 'labels.stat_sniper'`)[0]!.value).toBe(false);
      expect([await levelOf(held), await levelOf(free)]).toEqual(['easy', 'hard']);
      expect((await s()`SELECT w.seen_at >= q.updated_at AS read FROM harness.question_watch w JOIN questions q ON q.id = w.question_id WHERE q.id = ${free}`)[0]!.read).toBe(true);
      expect(await s()`SELECT * FROM harness.undo_daily_levels('stat_sniper')`).toMatchObject([{ restored: 1, skipped: 0 }]);
      expect(await levelOf(held)).toBe('hard');
    });
  });

  it('says how many labels it left when it changed none', async () => {
    for (let i = 0; i < 41; i += 1) await daily('statSniper', times(30, solved));
    await switchedOn('statSniper', async () => {
      const run = (await learnDaily('statSniper'))!;
      expect(run).toMatchObject({ looked: 41, changed: 0, easier: 41, harder: 0, tooMany: true });
      expect(sayRun(run)).toContain('41 labels of 41 questions');
      expect(sayRun({ looked: 9, changed: 0, easier: 0, harder: 0, waits: 2 })).toBe('Nothing was changed. 2 labels wait for another night. Looked at 9 questions with enough answers.');
    });
  });

  it('corrects the game and its bank question, writes it down, and leaves the rest', async () => {
    const wrong = await question('hard', [90, 4, 3, 3]);
    const fits = await question('easy', [90, 4, 3, 3]);
    const few = await question('hard', [20, 0, 0, 0]);
    const off = await question('hard', [90, 4, 3, 3], { enabled: false });
    expect(await labels.kickOff()).toEqual({ looked: 2, changed: 1, easier: 1, harder: 0 });
    expect(await labelsOf(wrong)).toEqual({ pool: 'easy', bank: 'easy' });
    for (const [q, label] of [[fits, 'easy'], [few, 'hard'], [off, 'hard']] as const) expect(await labelsOf(q)).toEqual({ pool: label, bank: label });
    expect(await s()`SELECT item_id, question_id, question_was, was, now, right_count, answers FROM harness.label_changes`).toEqual([{ item_id: wrong.item, question_id: wrong.id, question_was: 'hard', was: 'hard', now: 'easy', right_count: 90, answers: 100 }]);
    expect(await maker('kickoff-labels')).toMatchObject({ result: 'ok', says: '1 label corrected: 1 easier, 0 harder. Looked at 2 questions with enough answers.' });
  });

  it('runs once a night, in the quiet hours, on one server', async () => {
    await question('hard', [90, 4, 3, 3]);
    await labels.runDue(noon);
    expect(await maker('kickoff-labels')).toBeUndefined();
    const both = await Promise.all([labels.kickOff(), labels.kickOff()]);
    expect(both.filter(Boolean)).toHaveLength(1);
    await question('hard', [90, 4, 3, 3]);
    await labels.runDue(night);
    expect(await s()`SELECT 1 FROM harness.label_changes`).toHaveLength(1);
    expect(await labels.kickOff(true)).toMatchObject({ changed: 1 });
  });

  it('keeps the bank label of a question on a quiz page, and of one with another label nothing is lost on undo', async () => {
    const other = await question('hard', [90, 4, 3, 3], { bank: 'medium' });
    const paged = await question('hard', [90, 4, 3, 3]);
    // Only the row that ties the two is needed here, not a whole quiz page.
    await loose((tx) => tx`INSERT INTO campaign_quiz_manual_questions (question_id, quiz_slug) VALUES (${paged.id}, 'moons')`);
    await labels.kickOff();
    expect(await labelsOf(other)).toEqual({ pool: 'easy', bank: 'easy' });
    expect(await labelsOf(paged)).toEqual({ pool: 'easy', bank: 'hard' });
    expect(await s().begin((t) => undoLabels(t as unknown as ReturnType<typeof postgres>, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)))).toEqual({ questions: 2, boards: 0 });
    expect(await labelsOf(other)).toEqual({ pool: 'hard', bank: 'medium' });
    expect((await labelsOf(paged)).pool).toBe('hard');
  });

  it('takes several nights back at once, to where each label was before the first, and leaves a hidden question alone', async () => {
    const undo = () => s().begin((t) => undoLabels(t as unknown as ReturnType<typeof postgres>, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)));
    const answered = (q: { item: string }, picks: number[]) => s()`UPDATE room_item_crowd SET picks = ${picks} WHERE item_id = ${q.item}`;
    const twice = await question('hard', [55, 15, 15, 15], { bank: 'hard' }), roundabout = await question('hard', [55, 15, 15, 15]), hidden = await question('hard', [90, 4, 3, 3]);
    await labels.kickOff();
    await answered(twice, [90, 4, 3, 3]); await answered(roundabout, [10, 30, 30, 30]);
    expect(await labels.kickOff(true)).toMatchObject({ changed: 2 });
    expect(await labelsOf(twice)).toEqual({ pool: 'easy', bank: 'easy' });
    await s()`UPDATE questions SET status = 'archived' WHERE id = ${hidden.id}`;
    expect(await undo()).toEqual({ questions: 2, boards: 0 });
    for (const q of [twice, roundabout]) expect(await labelsOf(q)).toEqual({ pool: 'hard', bank: 'hard' });
    expect(await labelsOf(hidden)).toEqual({ pool: 'hard', bank: 'easy' });
    expect(await undo()).toEqual({ questions: 0, boards: 0 });
  });

  it('changes nothing when far too much would change', async () => {
    for (let i = 0; i < 41; i++) await question('hard', [90, 4, 3, 3]);
    expect(await labels.kickOff()).toMatchObject({ looked: 41, changed: 0, tooMany: true });
    expect(await s()`SELECT 1 FROM room_pool WHERE game = 'zone_match' AND difficulty <> 'hard'`).toHaveLength(0);
    expect(await maker('kickoff-labels')).toMatchObject({ result: 'failed' });
    // Not again every half an hour; a person who looked at them may let them through.
    expect(await labels.kickOff()).toBeNull();
    expect(await s().begin((t) => correctKickOff(t as unknown as ReturnType<typeof postgres>, 50))).toMatchObject({ changed: 41 });
  });

  it('a question the checkers have read stays read, and one that was changed since stays unread', async () => {
    const seen = await question('hard', [90, 4, 3, 3]), changed = await question('hard', [90, 4, 3, 3]);
    for (const q of [seen, changed]) await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q.id}, ${s().json({})})`;
    await s()`INSERT INTO harness.question_watch (question_id, asked_at, seen_at) VALUES (${seen.id}, now(), now() + interval '1 second'), (${changed.id}, now() - interval '1 day', now() - interval '1 day')`;
    await new Promise((done) => setTimeout(done, 1_100));
    await labels.kickOff();
    expect(await labelsOf(seen)).toEqual({ pool: 'easy', bank: 'easy' });
    const read = await s()<Array<{ id: string; read: boolean }>>`SELECT w.question_id AS id, q.updated_at <= w.seen_at AS read FROM harness.question_watch w JOIN questions q ON q.id = w.question_id WHERE q.id = ANY(${[seen.id, changed.id]}::uuid[])`;
    expect(new Map(read.map((r) => [r.id, r.read]))).toEqual(new Map([[seen.id, true], [changed.id, false]]));
  });

  it('does not wait for a question somebody is changing', async () => {
    const q = await question('hard', [90, 4, 3, 3]);
    await s().begin(async (t) => {
      await t`SELECT 1 FROM questions WHERE id = ${q.id} FOR UPDATE`;
      await expect(labels.kickOff()).rejects.toThrow(/could not obtain lock/);
    });
    expect(await maker('kickoff-labels')).toMatchObject({ result: 'failed' });
    expect(await labelsOf(q)).toEqual({ pool: 'hard', bank: 'hard' });
    expect(await labels.kickOff(true)).toMatchObject({ changed: 1 });
  });

  it('puts the label players gave on a real board, writes it down, and takes it back', async () => {
    const release = randomUUID(), [moved, fits] = [randomUUID(), randomUUID()];
    const three = [randomUUID(), randomUUID(), randomUUID()], sum = 'a'.repeat(40);
    const version = 900_000 + Math.floor(Math.random() * 90_000);
    await loose(async (tx) => {
      await tx`INSERT INTO football_grid_content_releases (id, version, alias_version, resolver_policy_version, manifest_checksum, status, approved_by, approved_at, published_at) VALUES (${release}, ${version}, 1, 1, ${sum + release}, 'published', 'test', now(), now())`;
      for (const [i, id] of [moved, fits].entries()) {
        await tx`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at) VALUES (${id}, ${release}, ${i + 1}, ${three}, ${three}, 'hard', 50, ${sum + id}, 'test', now())`;
        await tx`INSERT INTO football_grid_board_difficulty ${tx({ ...boardRow(), board_id: id, suggested: i === 0 ? 'easy' : 'hard', verdict: i === 0 ? 'move' : 'keep' })}`;
      }
    });
    const applied = async () => (await s()<Array<{ applied: string | null }>>`SELECT applied FROM football_grid_board_difficulty WHERE board_id = ANY(${[moved, fits]}::uuid[]) ORDER BY board_id = ${fits}`).map((r) => r.applied);
    try {
      await s()`UPDATE harness.makers SET on_switch = true WHERE id = 'ttt-labels'`;
      expect(await labels.boards()).toBe(1);
      expect(await applied()).toEqual(['easy', null]);
      expect(await s()`SELECT game, item_id, was, now, right_count, answers FROM harness.label_changes`).toEqual([{ game: 'football_grid', item_id: moved, was: 'hard', now: 'easy', right_count: 40, answers: 60 }]);
      expect(await maker('ttt-labels')).toMatchObject({ result: 'ok', says: '1 board got the label players gave it.' });
      expect(await s().begin((t) => undoLabels(t as unknown as ReturnType<typeof postgres>, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)))).toEqual({ questions: 0, boards: 1 });
      expect(await applied()).toEqual(['hard', null]);
    } finally {
      await loose(async (tx) => { await tx`DELETE FROM football_grid_board_difficulty`; await tx`DELETE FROM football_grid_boards WHERE release_id = ${release}`; await tx`DELETE FROM football_grid_content_releases WHERE id = ${release}`; });
    }
  });

  it('leaves the boards of Tic Tac Toe alone until a person switches it on', async () => {
    const apply = vi.spyOn(footballGridDifficultyService, 'applySuggested').mockResolvedValue({ applied: 3, changes: [] });
    await loose((tx) => tx`INSERT INTO football_grid_board_difficulty ${tx(boardRow())}`);
    expect((await maker('ttt-labels'))?.on_switch).toBe(false);
    expect(await labels.boards()).toBeNull();
    await s()`UPDATE harness.makers SET on_switch = true WHERE id = 'ttt-labels'`;
    expect(await labels.boards()).toBe(3);
    expect(apply).toHaveBeenCalledWith({ actor: 'nightly', basis: 'measured' }, expect.anything());
    // Again only when its own nightly count is newer than the last time.
    expect(await labels.boards()).toBeNull();
    const counted = () => s()`UPDATE football_grid_board_difficulty SET computed_at = now()`;
    const hourLater = () => s()`UPDATE harness.makers SET started_at = now() - interval '2 hours' WHERE id = 'ttt-labels'`;
    await counted(); await hourLater();
    // One of two servers.
    expect((await Promise.all([labels.boards(), labels.boards()])).filter((n) => n !== null)).toEqual([3]);
    // One that fails says so, and is done again.
    await counted(); await hourLater();
    apply.mockRejectedValueOnce(new Error('slow'));
    await expect(labels.boards()).rejects.toThrow('slow');
    expect(await maker('ttt-labels')).toMatchObject({ result: 'failed' });
    await hourLater();
    expect(await labels.boards()).toBe(3);
    expect(await maker('ttt-labels')).toMatchObject({ result: 'ok' });
  });
});

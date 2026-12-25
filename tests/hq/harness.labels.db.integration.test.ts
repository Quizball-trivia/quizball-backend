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
const { labels, undoLabels } = await import('../../src/modules/harness/harness.labels.js');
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
    await s()`DELETE FROM room_item_crowd WHERE game = 'zone_match'`;
    await s()`DELETE FROM room_pool WHERE game = 'zone_match'`;
    await loose((tx) => tx`DELETE FROM campaign_quiz_manual_questions WHERE quiz_slug = 'moons'`);
    await s()`DELETE FROM questions WHERE category_id = ${category}`;
  };
  beforeEach(async () => { vi.restoreAllMocks(); await clean(); });
  afterAll(async () => {
    if (url) { await clean(); await s()`DELETE FROM categories WHERE id = ${category}`; await s()`UPDATE harness.makers SET on_switch = false, finished_at = NULL, result = NULL, last_ok_at = NULL, says = '' WHERE id = 'ttt-labels'`; }
    await s().end();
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
    expect(await s().begin((t) => undoLabels(t as unknown as ReturnType<typeof postgres>, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)))).toBe(2);
    expect(await labelsOf(other)).toEqual({ pool: 'hard', bank: 'medium' });
    expect((await labelsOf(paged)).pool).toBe('hard');
  });

  it('changes nothing when far too much would change', async () => {
    for (let i = 0; i < 41; i++) await question('hard', [90, 4, 3, 3]);
    expect(await labels.kickOff()).toMatchObject({ looked: 41, changed: 0, tooMany: true });
    expect(await s()`SELECT 1 FROM room_pool WHERE game = 'zone_match' AND difficulty <> 'hard'`).toHaveLength(0);
    expect(await maker('kickoff-labels')).toMatchObject({ result: 'failed' });
  });

  it('leaves the boards of Tic Tac Toe alone until a person switches it on', async () => {
    const apply = vi.spyOn(footballGridDifficultyService, 'applySuggested').mockResolvedValue({ applied: 3 });
    await loose((tx) => tx`INSERT INTO football_grid_board_difficulty ${tx(boardRow())}`);
    expect((await maker('ttt-labels'))?.on_switch).toBe(false);
    expect(await labels.boards()).toBeNull();
    await s()`UPDATE harness.makers SET on_switch = true WHERE id = 'ttt-labels'`;
    expect(await labels.boards()).toBe(3);
    expect(apply).toHaveBeenCalledWith({ actor: 'nightly', basis: 'measured' });
    // Again only when its own nightly count is newer than the last time.
    expect(await labels.boards()).toBeNull();
    await s()`UPDATE football_grid_board_difficulty SET computed_at = now()`;
    expect(await labels.boards()).toBe(3);
  });
});

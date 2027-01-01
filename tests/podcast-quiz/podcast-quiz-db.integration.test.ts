import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL: the migration, the loader, the repo and the service on a fresh schema.
 *   PODCAST_QUIZ_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55521/quizball_podcast_quiz_test
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PODCAST_QUIZ_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:\d+\/quizball_podcast_quiz_test$/.test(url)) throw new Error('Isolated local podcast quiz test database required');

const clip = { youtube: 'Vu-N7uoVY6U', start: 10, end: 20 };
const quiz = {
  slug: 'test', title: 'ტესტი', questions: [
    { id: 'q1', kind: 'choice' as const, prompt: 'პირველი', options: ['ა', 'ბ'], right: 1, answer: 'ბ', episode: 300, clip },
    { id: 'q2', kind: 'typed' as const, prompt: 'მეორე', accepted: ['12'], answer: '12', episode: 301 },
  ],
};

describe.skipIf(!url)('podcast quiz on real Postgres', () => {
  let service: Awaited<ReturnType<typeof make>>;
  let store: typeof import('../../src/modules/podcast-quiz/podcast-quiz.load.js')['storePodcastQuiz'];
  const users: string[] = [];
  async function make() {
    const { createPodcastQuizService } = await import('../../src/modules/podcast-quiz/podcast-quiz.service.js');
    const { podcastQuizRepo } = await import('../../src/modules/podcast-quiz/podcast-quiz.repo.js');
    return createPodcastQuizService({ repo: podcastQuizRepo, cachedShares: (_slug, load) => load() });
  }
  const play = async (user: string, answers: Array<number | string | null>) => {
    for (const [i, a] of answers.entries()) { await service.question('test', user, i); await service.answer('test', user, i, a); }
  };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 8, onnotice: () => undefined });
    await db.sql.unsafe(`
      DROP TABLE IF EXISTS podcast_quiz_runs, podcast_quizzes, users CASCADE;
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), nickname text, avatar_url text,
        is_ai boolean NOT NULL DEFAULT false, is_guest boolean NOT NULL DEFAULT false, is_seed boolean NOT NULL DEFAULT false,
        is_deleted boolean NOT NULL DEFAULT false, deleted_at timestamptz, pending_deletion_at timestamptz);
      DO $$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF; END LOOP; END $$;
      CREATE OR REPLACE FUNCTION public.trigger_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
    `);
    const migration = readFileSync(join(__dirname, '../../supabase/migrations/20270103090000_podcast_quiz.sql'), 'utf8');
    await db.sql.begin((tx) => tx.unsafe(migration));
    await db.sql.begin((tx) => tx.unsafe(migration)); // Safe to run again.
    service = await make();
    store = (await import('../../src/modules/podcast-quiz/podcast-quiz.load.js')).storePodcastQuiz;
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE podcast_quizzes, users CASCADE`;
    users.length = 0;
    for (const u of await db.sql<Array<{ id: string }>>`INSERT INTO users (nickname, is_ai) VALUES ('a', false), ('b', false), ('c', false), ('bot', true) RETURNING id`) users.push(u.id);
    await store(db.sql as never, quiz, true);
  });
  afterAll(async () => { await db.sql?.end(); });

  it('deals from the questions stored when the attempt starts, not from an earlier read', async () => {
    const [a] = users as [string];
    const { podcastQuizRepo: repo } = await import('../../src/modules/podcast-quiz/podcast-quiz.repo.js');
    const { createPodcastQuizService } = await import('../../src/modules/podcast-quiz/podcast-quiz.service.js');
    const swapped = { ...quiz, questions: [{ ...quiz.questions[1]!, id: 'q9', prompt: 'ახალი' }] };
    const racing = createPodcastQuizService({
      // The reload lands between the first look at the quiz and the start of the attempt.
      repo: { ...repo, withTx: async (fn) => { await store(db.sql as never, swapped, true); return repo.withTx(fn); } },
      cachedShares: (_slug, load) => load(),
    });
    expect(await racing.question('test', a, 0)).toMatchObject({ prompt: 'ახალი', total: 1 });
  });

  it('is one attempt: each question once, in order, with the result at once', async () => {
    const [a] = users as [string];
    expect((await service.overview('test', a)).you).toBeNull();
    await expect(service.question('test', a, 1)).rejects.toThrow('next question');
    await expect(service.answer('test', a, 0, 1)).rejects.toThrow('open question');
    const q = await service.question('test', a, 0);
    expect(q).toMatchObject({ index: 0, total: 2, kind: 'choice', options: ['ა', 'ბ'] });
    expect(JSON.stringify(q)).not.toContain('Vu-N7');
    // Coming back does not restart the clock.
    await db.sql`UPDATE podcast_quiz_runs SET asked_at = asked_at - interval '10 seconds'`;
    expect((await service.question('test', a, 0)).left_ms).toBeLessThanOrEqual(20_000);
    await expect(service.question('test', a, 1)).rejects.toThrow('next question');
    const first = await service.answer('test', a, 0, 1);
    expect(first).toMatchObject({ correct: true, timed_out: false, solution: { right: 1, episode: 300, clip }, you: { answered: 1, correct: 1, done: false, rank: null } });
    // Sent again with another answer: the first one stands.
    expect(await service.answer('test', a, 0, 0)).toMatchObject({ correct: true, you: { answered: 1, correct: 1 } });
    await service.question('test', a, 1);
    expect(await service.answer('test', a, 1, '13')).toMatchObject({ correct: false, you: { answered: 2, correct: 1, done: true, rank: 1, results: [true, false] } });
    await expect(service.question('test', a, 0)).rejects.toThrow('next question');
    await expect(service.question('test', a, 2)).rejects.toThrow('next question');
    expect((await service.overview('test', a)).you).toMatchObject({ done: true, rank: 1 });
  });

  it('counts two answers sent together once', async () => {
    const [a] = users as [string];
    await service.question('test', a, 0);
    const both = await Promise.all([service.answer('test', a, 0, 1), service.answer('test', a, 0, 0)]);
    expect(both[0]!.correct).toBe(both[1]!.correct);
    expect((await service.overview('test', a)).you!.answered).toBe(1);
  });

  it('takes an answer after the time as none', async () => {
    const [a] = users as [string];
    await service.question('test', a, 0);
    await db.sql`UPDATE podcast_quiz_runs SET asked_at = asked_at - interval '5 minutes'`;
    expect(await service.answer('test', a, 0, 1)).toMatchObject({ correct: false, timed_out: true, you: { time_ms: 30_000 } });
  });

  it('ranks finished real players by right answers, then time', async () => {
    const [a, b, c, bot] = users as [string, string, string, string];
    await play(a, [0, '12']);
    await play(b, [1, '12']);
    await play(c, [1, '13']);
    await play(bot, [1, '12']);
    await db.sql`UPDATE podcast_quiz_runs SET time_ms = CASE user_id WHEN ${a}::uuid THEN 9000 WHEN ${c}::uuid THEN 4000 ELSE 5000 END`;
    const board = await service.leaderboard('test', a);
    expect(board.players).toBe(3);
    expect(board.rows.map((r) => [r.rank, r.nickname, r.correct, r.is_you])).toEqual([[1, 'b', 2, false], [2, 'c', 1, false], [3, 'a', 1, true]]);
    expect(board.me).toMatchObject({ rank: 3, is_you: true });
    expect(JSON.stringify(board)).not.toContain(a);
    expect((await service.overview('test', b)).you!.rank).toBe(1);
    // An account the board does not list has no place on it either.
    expect((await service.leaderboard('test', bot)).me).toBeNull();
  });

  it('a closed quiz does not exist, and played questions stay in their places', async () => {
    const [a] = users as [string];
    await service.question('test', a, 0);
    await expect(store(db.sql as never, { ...quiz, questions: [...quiz.questions].reverse() }, undefined)).rejects.toThrow('can be corrected');
    const [first, second] = quiz.questions as [Extract<(typeof quiz.questions)[number], { kind: 'choice' }>, (typeof quiz.questions)[number]];
    await expect(store(db.sql as never, { ...quiz, questions: [{ ...first, options: [...first.options].reverse() }, second] }, undefined)).rejects.toThrow('can be corrected');
    // The right answer was entered wrong: that is a correction.
    expect(await store(db.sql as never, { ...quiz, questions: [{ ...first, right: 0 }, second] }, undefined)).toEqual({ runs: 1, open: true });
    expect(await store(db.sql as never, { ...quiz, title: 'სხვა' }, undefined)).toEqual({ runs: 1, open: true });
    expect((await service.overview('test', null)).title).toBe('სხვა');
    await store(db.sql as never, quiz, false);
    await expect(service.overview('test', a)).rejects.toThrow('No such quiz');
    await expect(service.question('test', a, 0)).rejects.toThrow('No such quiz');
  });
});

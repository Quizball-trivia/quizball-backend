import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

/** Everything is written in a transaction that is thrown away. */
describe.skipIf(!url)('a finished question goes into the game in one step', () => {
  let root: ReturnType<typeof postgres>;
  let db: postgres.TransactionSql;
  let undo: () => void;
  beforeAll(() => { root = postgres(url!, { max: 1 }); });
  afterAll(async () => { await root.end(); });
  beforeEach(async () => {
    let done!: Promise<unknown>;
    await new Promise<void>((open, fail) => {
      done = root.begin(async (tx) => { db = tx; open(); await new Promise<void>((_, no) => { undo = () => no(new Error('undo')); }); })
        .catch((e: Error) => { if (e.message !== 'undo') fail(e); });
    });
    return async () => { undo(); await done; };
  });

  const prompt = { en: 'Which bell did Tobias Quillfeather ring for Oxley?', ka: 'რომელი ზარი?' };
  const payload = { type: 'mcq_single', options: ['Red bell', 'Kettle', 'Anchor', 'Ladder'].map((en, i) => ({ id: String(i), text: { en }, is_correct: i === 0 })) };
  const item = async (stage = 'approved') => {
    const [c] = await db<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`oxley-${Math.random()}`}, '{"en":"Oxley"}') RETURNING id`;
    const [i] = await db<Array<{ id: string; version: number }>>`INSERT INTO harness.items (mode, contract_version, category_id, difficulty, payload, stage) VALUES ('classic', 1, ${c!.id}, 'easy', '{}', ${stage}) RETURNING id, version`;
    return i!;
  };
  const publish = (i: { id: string; version: number }, status = 'published') => db<Array<{ stage: string; question_id: string }>>`
    SELECT stage, question_id FROM harness.publish_item(${i.id}, ${i.version}, ${status}, ${db.json(prompt)}, NULL, ${db.json(payload)})`;
  const inGame = async (id: string) => (await db`SELECT q.status, q.prompt ->> 'en' AS en, jsonb_array_length(p.payload -> 'options') AS options FROM questions q LEFT JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`)[0];
  const stageOf = async (id: string) => (await db`SELECT stage FROM harness.items WHERE id = ${id}`)[0]!.stage;

  it('writes the question, its answers and the move together', async () => {
    const i = await item();
    expect([...await publish(i)]).toEqual([{ stage: 'live', question_id: i.id }]);
    expect(await inGame(i.id)).toEqual({ status: 'published', en: prompt.en, options: 4 });
    // The answer got lost and the worker asks again: nothing happens twice.
    expect([...await publish(i)]).toEqual([]);
  });

  it('writes nothing when the item was moved on since it was read', async () => {
    const i = await item();
    await db`SELECT * FROM harness.transition(${i.id}, 'approved', ${i.version}, 'rejected')`;
    expect([...await publish(i)]).toEqual([]);
    expect([await inGame(i.id), await stageOf(i.id)]).toEqual([undefined, 'rejected']);
    // Moved and back again: another version, so another look is due.
    const k = await item();
    await db`SELECT * FROM harness.transition(${k.id}, 'approved', ${k.version}, 'approved')`;
    expect([...await publish(k)]).toEqual([]);
    expect(await inGame(k.id)).toBeUndefined();
  });

  it('leaves no question behind when its answers are refused', async () => {
    const i = await item();
    await expect(db.savepoint((tx) => tx`SELECT * FROM harness.publish_item(${i.id}, ${i.version}, 'published', ${tx.json(prompt)}, NULL, NULL)`)).rejects.toThrow('null value');
    expect([await inGame(i.id), await stageOf(i.id)]).toEqual([undefined, 'approved']);
  });

  const left = async (id: string, status: string) => {
    await db`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) SELECT id, category_id, 'mcq_single', 'hard', ${status}, '{"en":"The words of before?"}' FROM harness.items WHERE id = ${id}`;
    await db`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, '{"type":"mcq_single","options":[]}')`;
  };

  it('finishes the draft a cut off release left, with the words that passed the checks', async () => {
    const i = await item();
    await left(i.id, 'draft');
    expect([...await publish(i)]).toEqual([{ stage: 'live', question_id: i.id }]);
    expect(await inGame(i.id)).toEqual({ status: 'published', en: prompt.en, options: 4 });
    expect((await db`SELECT difficulty FROM questions WHERE id = ${i.id}`)[0]).toEqual({ difficulty: 'easy' });
  });

  it('brings nothing back that a person took out, and changes nothing that is in the game', async () => {
    for (const [status, stage] of [['archived', 'retired'], ['published', 'live']] as const) {
      const i = await item();
      await left(i.id, status);
      expect([...await publish(i)]).toEqual([{ stage, question_id: i.id }]);
      expect(await inGame(i.id)).toEqual({ status, en: 'The words of before?', options: 0 });
    }
  });

  it('as a draft it waits in the CMS, and the item knows it', async () => {
    const i = await item();
    expect([...await publish(i, 'draft')]).toEqual([{ stage: 'approved', question_id: i.id }]);
    expect(await inGame(i.id)).toMatchObject({ status: 'draft' });
    await expect(db.savepoint((tx) => tx`SELECT * FROM harness.publish_item(${i.id}, 1, 'archived', '{}', NULL, '{}')`)).rejects.toThrow('draft or published');
  });

  it('only the worker may call it', async () => {
    const [r] = await db`SELECT has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS player, has_function_privilege('service_role', p.oid, 'EXECUTE') AS worker FROM pg_proc p WHERE proname = 'publish_item'`;
    expect(r).toEqual({ anon: false, player: false, worker: true });
  });
});

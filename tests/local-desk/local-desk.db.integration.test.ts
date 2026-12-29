import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in real PostgreSQL integration test: LOCAL_DESK_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_localdesk_t */
const url = process.env.LOCAL_DESK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+_t$/.test(url)) {
  throw new Error('Isolated local test database required (name must start with quizball_room_test_ and end in _t)');
}

const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return {
    sql: connect(process.env.LOCAL_DESK_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', {
      max: 5,
      onnotice: () => undefined,
    }),
  };
});

vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
  withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never),
}));

const { localDesk } = await import('../../src/modules/harness/harness.local-desk.js');
const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
const { seenOf } = await import('../../src/modules/harness/harness.home-checks.rules.js');
const { homeItemsRepo } = await import('../../src/modules/daily-challenges/home-items.repo.js');
const { countryDailySwitches } = await import('../../src/modules/daily/daily.countries.settings.js');

const LETTERS: Record<string, string> = { ka: 'ზორქ', ru: 'Зорк', el: 'Ζορκ', ar: 'زورك' };
const T = (en: string) =>
  Object.fromEntries(['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'].map((l) => [l, LETTERS[l] ?? en]));
const write = (fn: (tx: typeof db.sql) => Promise<unknown>) =>
  db.sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await fn(tx as unknown as typeof db.sql);
  });

const CATEGORY = randomUUID();
const EDITOR_USER_ID = randomUUID();

async function seedCareer(markets: string[], name: string, difficulty = 'easy') {
  const id = randomUUID();
  const payload = {
    type: 'career_path',
    clubs: [T('FC Alazani'), T('Vlemsia')],
    display_answer: T(name),
    accepted_answers: [name],
  };
  await write(async (tx) => {
    await tx`INSERT INTO questions ${tx({
      id,
      category_id: CATEGORY,
      type: 'career_path',
      difficulty,
      status: 'published',
      visibility: 'public',
      ranked_eligible: true,
      prompt: tx.json(T('Guess the footballer')),
    })}`;
    await tx`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${tx.json(payload as never)})`;
    for (const market of markets) {
      await tx`INSERT INTO daily_home_items (challenge_type, market, question_id, why) VALUES ('careerPath', ${market}, ${id}, 'Invented test record')`;
    }
  });
  return { id, difficulty, prompt: T('Guess the footballer'), payload: payload as Record<string, unknown> };
}

describe.skipIf(!url)('Local Desk Steps 1 & 2 (real Postgres)', () => {
  beforeAll(async () => {
    await write(async (tx) => {
      await tx`TRUNCATE harness.content_marks, harness.home_item_checks, daily_home_items, daily_country_days, question_payloads, questions, categories CASCADE`;
      await tx`INSERT INTO categories ${tx({ id: CATEGORY, slug: 'zorq-local', name: tx.json({ en: 'Zorq Local' }), is_active: false })}`;
      await tx`
        INSERT INTO public.users (id, email, nickname, role)
        VALUES (${EDITOR_USER_ID}::uuid, 'tato-test@example.invalid', 'Tato', 'admin')
        ON CONFLICT (id) DO NOTHING`;
    });
  }, 60_000);

  beforeEach(async () => {
    await write((tx) => tx`TRUNCATE harness.content_marks, harness.home_item_checks, daily_home_items, daily_country_days`);
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key IN ('local_desk.on', 'local-content.on') OR key LIKE 'local-content.%on'`;
    await db.sql`UPDATE harness.policies SET value = 'null' WHERE key = 'local_desk.agent_seat'`;
    countryDailySwitches.forget();
  });

  afterAll(async () => {
    await db.sql.end();
  });

  it('stays hidden (404) while local_desk.on is off (default)', async () => {
    await expect(localDesk.read(EDITOR_USER_ID)).rejects.toThrow(/switched off/i);
  });

  it('Step 1: reads true needs, 0 live, built-off Tic Tac Toe days, checks a-g, review queue, and unconnected seat', async () => {
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'local_desk.on'`;
    const item = await seedCareer(['ge'], 'Arlan Moss');
    await homeChecks.save([
      { game: 'careerPath', questionId: item.id, point: 'a', passed: true, by: 'script', note: 'Sample career table', url: 'https://example.invalid/arlan', seen: seenOf('a', item)! },
      { game: 'careerPath', questionId: item.id, point: 'b', passed: true, by: 'gpt-test', note: 'Agreed', seen: seenOf('b', item)! },
      { game: 'careerPath', questionId: item.id, point: 'c', market: 'ge', passed: true, by: 'script', note: 'Georgia', seen: seenOf('c', item)! },
      { game: 'careerPath', questionId: item.id, point: 'd', passed: true, by: 'script', note: 'Unique', seen: seenOf('d', item)! },
    ]);
    await db.sql`
      INSERT INTO daily_country_days (game, market, day, number, content_version, content)
      VALUES ('grid-daily', 'tr', (now() AT TIME ZONE 'Asia/Tbilisi')::date, 1, 1, ${db.sql.json({ boardId: randomUUID(), checksum: randomUUID() })})`;

    const view = await localDesk.read(EDITOR_USER_ID);
    expect(view.madeSummary.liveDays).toBe(0);
    expect(view.madeSummary.builtSwitchedOffDays).toBe(1);
    expect(view.madeSummary.waitingChecks).toBe(1);
    expect(view.agent.seatConnected).toBe(false);
    expect(view.agent.weeklyUsed).toBeNull();
    expect(view.needs[0]!.country).toBe('ge');
    expect(view.reviewQueue).toHaveLength(1);
    expect(view.reviewQueue[0]).toMatchObject({
      id: item.id,
      country: 'ge',
      game: 'careerPath',
      proof: { quote: 'Sample career table', sourceUrl: 'https://example.invalid/arlan' },
    });
  });

  it('Step 2: records Good / Change / Not good in content_marks, refuses Good on failed checks, and stops wrong facts at once with Undo', async () => {
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'local_desk.on'`;
    const clean = await seedCareer(['ge', 'tr'], 'Teo Varga');
    const failed = await seedCareer(['ge'], 'Ivo Pellmar');

    // Pass every check on `clean` so it enters ready stock first.
    await homeChecks.save([
      { game: 'careerPath', questionId: clean.id, point: 'a', passed: true, by: 'script', note: 'Table', seen: seenOf('a', clean)! },
      { game: 'careerPath', questionId: clean.id, point: 'b', passed: true, by: 'gpt-test', note: 'Agreed', seen: seenOf('b', clean)! },
      { game: 'careerPath', questionId: clean.id, point: 'c', market: 'ge', passed: true, by: 'script', note: 'GE', seen: seenOf('c', clean)! },
      { game: 'careerPath', questionId: clean.id, point: 'c', market: 'tr', passed: true, by: 'script', note: 'TR', seen: seenOf('c', clean)! },
      { game: 'careerPath', questionId: clean.id, point: 'd', passed: true, by: 'script', note: 'Unique', seen: seenOf('d', clean)! },
      { game: 'careerPath', questionId: clean.id, point: 'e', passed: true, by: 'gpt-test', guess: true, note: 'Easy', seen: seenOf('e', clean)! },
      // Fail check b on `failed`
      { game: 'careerPath', questionId: failed.id, point: 'b', passed: false, by: 'gpt-test', note: 'Disagreed', seen: seenOf('b', failed)! },
    ]);
    expect(await homeItemsRepo.listStock('careerPath', 'ge', 'career_path')).toHaveLength(1);

    // Hard rule: cannot mark a failed-check item as Good
    await expect(
      localDesk.review(failed.id, { game: 'careerPath', market: 'ge', action: 'good', note: '' }, EDITOR_USER_ID)
    ).rejects.toThrow(/failed an automatic check/i);

    // Change mark on `failed`
    const ch = await localDesk.review(
      failed.id,
      { game: 'careerPath', market: 'ge', action: 'change', note: 'Fix 2018 club spell' },
      EDITOR_USER_ID
    );
    expect(ch).toMatchObject({ mark: 'bad', hardStop: false });

    // Good mark on `clean`
    const ok = await localDesk.review(clean.id, { game: 'careerPath', market: 'ge', action: 'good', note: '' }, EDITOR_USER_ID);
    expect(ok).toMatchObject({ mark: 'good', hardStop: false });
    expect((await localDesk.read(EDITOR_USER_ID)).reviewQueue.some((r) => r.id === clean.id && r.country === 'ge')).toBe(false);

    // Fact wrong on `clean` -> stops immediately across GE & TR, and settle() cannot re-enable it
    const stopped = await localDesk.review(
      clean.id,
      { game: 'careerPath', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: 'Wrong club year' },
      EDITOR_USER_ID
    );
    expect(stopped).toMatchObject({ mark: 'bad', hardStop: true });
    expect(await homeItemsRepo.listStock('careerPath', 'ge', 'career_path')).toEqual([]);
    expect(await homeItemsRepo.listStock('careerPath', 'tr', 'career_path')).toEqual([]);
    await homeChecks.settle([clean.id]);
    expect(await homeItemsRepo.listStock('careerPath', 'ge', 'career_path')).toEqual([]);

    // Undo restores item and re-settles checks
    const undone = await localDesk.undoReview(clean.id, { game: 'careerPath', market: 'ge' }, EDITOR_USER_ID);
    expect(undone).toMatchObject({ undone: true, restored: true });
    expect(await homeItemsRepo.listStock('careerPath', 'ge', 'career_path')).toHaveLength(0); // point b needs re-check after deleting Tato's failed row
    expect(await db.sql`SELECT out_at FROM daily_home_items WHERE question_id = ${clean.id}::uuid AND out_at IS NOT NULL`).toHaveLength(0);
  });
});

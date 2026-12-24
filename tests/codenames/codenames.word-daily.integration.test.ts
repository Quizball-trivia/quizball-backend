import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with every migration applied:
 *   CODENAMES_ROOM_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 * Seeds its own INVENTED words into that isolated database.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (...args: unknown[]) => db.sql.begin((tx) => (args.find((a) => typeof a === 'function') as (tx: unknown) => Promise<unknown>)(tx)) }));
const { today } = vi.hoisted(() => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  process.env.CODENAMES_WORDS_START = today;
  return { today };
});

const url = process.env.CODENAMES_ROOM_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { codenamesWordDaily } = await import('../../src/modules/codenames/codenames.word-daily.js');
const { codenamesService } = await import('../../src/modules/codenames/codenames.service.js');
const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');

describe.skipIf(!url)('the daily word boards on real Postgres', { timeout: 30_000 }, () => {
  const words = async (lang: string) => {
    for (let i = 0; i < 160; i += 1) {
      const id = `test-${lang}-${i}`;
      const payload = { id, lang, word: `Zor${i}x`, football: `pitch ${i}`, other: `home ${i}`, clues: [`Quib${Math.floor(i / 4)}k`, `Vlem${i % 40}k`] };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('codenames', ${id}, 'easy', ${`fp-${id}`}, ${db.sql.json(payload)}, ${[`word-${lang}`]})`;
    }
  };
  const member = async () => {
    const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname, is_guest) VALUES (${randomUUID()}, ${`p-${randomUUID().slice(0, 8)}`}, false) RETURNING id`;
    return { kind: 'member' as const, userId: row.id };
  };
  const clean = async () => { await db.sql`DELETE FROM room_pool WHERE game = 'codenames'`; await db.sql`DELETE FROM codenames_word_days`; await db.sql`DELETE FROM codenames_runs`; };
  beforeAll(async () => { db.sql = postgres(url!, { max: 4, onnotice: () => undefined }); await clean(); await words('en'); await words('ka'); });
  afterAll(async () => { if (db.sql) { await clean(); await db.sql.end(); } });

  it('HQ fills the days, ten a round, and adds a language that comes later only to days nobody can have opened', async () => {
    expect(await drawnDays.build('codenames', 'test')).toHaveLength(10);
    await drawnDays.build('codenames', 'test');
    await drawnDays.build('codenames', 'test');
    await drawnDays.build('codenames', 'test');
    expect(await drawnDays.build('codenames', 'test')).toEqual([]);
    expect(await db.sql`SELECT max(day) - ${today}::date AS ahead, count(*)::int AS n FROM codenames_word_days`).toMatchObject([{ ahead: 30, n: 31 }]);
    const before = await db.sql`SELECT day::text AS day, content_version FROM codenames_word_days ORDER BY day`;
    await words('el');
    for (let round = 0; round < 3; round += 1) await drawnDays.build('codenames', 'test');
    const after = await db.sql`SELECT day::text AS day, content_version, boards ? 'el' AS greek FROM codenames_word_days ORDER BY day`;
    expect(after.map((r) => r.greek)).toEqual(after.map((_, i) => i >= 2));
    expect(after.slice(0, 2).map((r) => r.content_version)).toEqual(before.slice(0, 2).map((r) => r.content_version));
  });

  it('each player plays in their own language on one ranking; the picture daily has no board that day', async () => {
    const [row] = await db.sql<Array<{ boards: Record<string, { cards: Array<{ id: string; kind: string }>; clues: Array<{ cards: Array<{ id: string }> }> }> }>>`SELECT boards FROM codenames_word_days WHERE day = ${today}`;
    const best = await member();
    let run = await codenamesWordDaily.start(today, best, undefined, 'ka');
    expect(run.state).toMatchObject({ lang: 'ka', ranked: true, total: 9 });
    expect(run.state.cards.every((c) => c.kind === null)).toBe(true);
    const ka = row.boards.ka;
    for (const clue of ka.clues) {
      for (const card of clue.cards) run = await codenamesWordDaily.flip(best, run.run.id, run.run.version, ka.cards.findIndex((c) => c.id === card.id));
      if (!run.state.done) run = await codenamesWordDaily.stop(best, run.run.id, run.run.version);
    }
    expect(run.state).toMatchObject({ done: true, end: 'complete', score: 999, rank: 1 });
    // The language of a started run stays, whatever the player switches to.
    expect((await codenamesWordDaily.start(today, best, undefined, 'en')).state.lang).toBe('ka');

    const unlucky = await member();
    const second = await codenamesWordDaily.start(today, unlucky, undefined, 'xx');
    expect(second.state.lang).toBe('en');
    const lost = await codenamesWordDaily.flip(unlucky, second.run.id, second.run.version, row.boards.en.cards.findIndex((c) => c.kind === 'owngoal'));
    expect(lost.state).toMatchObject({ done: true, end: 'owngoal', score: 98, rank: 2 });
    // Another player's run, and a move on an old copy, are refused while the run is still on.
    const careful = await member();
    const third = await codenamesWordDaily.start(today, careful, undefined, 'en');
    const [good, next] = row.boards.en.clues[0].cards.map((x) => row.boards.en.cards.findIndex((c) => c.id === x.id));
    await expect(codenamesWordDaily.flip(best, third.run.id, third.run.version, good)).rejects.toThrow();
    const moved = await codenamesWordDaily.flip(careful, third.run.id, third.run.version, good);
    expect(moved.state.done).toBe(false);
    await expect(codenamesWordDaily.flip(careful, third.run.id, third.run.version, next)).rejects.toThrow('stale_state');
    expect((await codenamesWordDaily.flip(careful, moved.run.id, moved.run.version, next)).run.version).toBeGreaterThan(moved.run.version);
    await expect(codenamesWordDaily.review(today, 'en')).rejects.toThrow();
    await expect(codenamesService.start(today, unlucky)).rejects.toThrow('Day not available');
    const table = await codenamesWordDaily.leaderboard(today, best.userId);
    expect(table).toMatchObject({ players: 2, me: { rank: 1, score: 999 } });
  });

  it('switched off in HQ: no new day is stored', async () => {
    await db.sql`DELETE FROM codenames_word_days WHERE day > ${today}::date + 5`;
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'days.codenames.store'`;
    try { expect(await drawnDays.build('codenames', 'test')).toEqual([]); } finally { await db.sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'days.codenames.store'`; }
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL with the content-gaps and accepted_answer_samples migrations applied, e.g.
 *   CONTENT_GAPS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_content_gaps_test
 * Invented text only: the repository is public.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.CONTENT_GAPS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_content_gaps_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local test database required');

const { contentGaps, __test, OPEN_PER_BOARD, stopContentGapsRecorder } = await import('../../src/modules/content-gaps/content-gaps.recorder.js');
const { GapBuffer } = await import('../../src/modules/content-gaps/content-gaps.buffer.js');
const { contentGapsAdmin, GAP_STATUSES, listGapsQuerySchema } = await import('../../src/modules/content-gaps/content-gaps.admin.js');
const { sweepBacklog, sweepContentGaps } = await import('../../src/modules/content-gaps/content-gaps.sweeper.js');

describe.skipIf(!url)('content gaps recorder (real PostgreSQL)', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 2, prepare: false, onnotice: () => undefined }); });
  afterAll(async () => { await db.sql.end(); });
  beforeEach(async () => {
    __test.reset();
    await db.sql`TRUNCATE content_gaps, content_gap_samples, accepted_answer_samples RESTART IDENTITY CASCADE`;
  });

  const obs = (text: string, over: Record<string, unknown> = {}) => ({
    game: 'darts501', mode: 'daily' as const, boardKey: 'cat-1', context: 'rel|cov|m1|aaa', verdict: 'unknown' as const, text, ...over,
  });

  it('flushes aggregated counts and samples; later flushes add to the same row', async () => {
    contentGaps.record(obs('Aro Bandel', { locale: 'en' }));
    contentGaps.record(obs('aro bandel', { locale: 'es' }));
    contentGaps.record(obs('Udo Varn', { verdict: 'miss', resolvedId: 'p10' }));
    await __test.flush();
    contentGaps.record(obs('ARO BANDEL', { locale: 'en' }));
    await __test.flush();
    const rows = await db.sql`SELECT verdict, norm, count, resolved_id FROM content_gaps ORDER BY norm`;
    expect(rows).toEqual([
      { verdict: 'unknown', norm: 'aro bandel', count: 3, resolved_id: null },
      { verdict: 'miss', norm: 'udo varn', count: 1, resolved_id: 'p10' },
    ]);
    const samples = await db.sql`SELECT locale, typed FROM content_gap_samples`;
    expect(samples.map((s) => `${s.locale}:${s.typed}`).sort()).toEqual(['en:ARO BANDEL', 'en:Aro Bandel', 'es:aro bandel', 'xx:Udo Varn']);
  });

  it('counts every text on the Georgian day it was typed on, also when it came back after midnight', async () => {
    contentGaps.record(obs('Aro Bandel'));
    contentGaps.record(obs('aro bandel'));
    await __test.flush();
    await db.sql`UPDATE content_gap_days SET day = day - 1`;
    contentGaps.record(obs('Aro Bandel'));
    contentGaps.record(obs('Udo Varn'));
    await __test.flush();
    const today = `(now() AT TIME ZONE 'Asia/Tbilisi')::date`;
    const rows = await db.sql.unsafe(`SELECT g.norm, g.count AS total, ${today} - d.day AS ago, d.count FROM content_gap_days d JOIN content_gaps g ON g.id = d.gap_id ORDER BY 1, 3`);
    expect(rows).toEqual([{ norm: 'aro bandel', total: 3, ago: 0, count: 1 }, { norm: 'aro bandel', total: 3, ago: 1, count: 2 }, { norm: 'udo varn', total: 1, ago: 0, count: 1 }]);
    // Typed just before midnight, written after it.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-05-01T19:59:55Z') });
    contentGaps.record(obs('Vik Orden'));
    vi.setSystemTime(Date.parse('2030-05-01T20:00:05Z'));
    contentGaps.record(obs('Vik Orden'));
    contentGaps.record(obs('vik orden'));
    vi.useRealTimers();
    await __test.flush();
    expect(await db.sql`DELETE FROM content_gap_days d USING content_gaps g WHERE g.id = d.gap_id AND g.norm = 'vik orden' RETURNING d.day::text AS day, d.count`).toEqual([{ day: '2030-05-01', count: 1 }, { day: '2030-05-02', count: 2 }]);
    await db.sql`UPDATE content_gap_days SET day = day - 31 WHERE day < (now() AT TIME ZONE 'Asia/Tbilisi')::date`;
    await sweepBacklog(0);
    expect(await db.sql`SELECT count(*)::int AS n FROM content_gap_days`).toEqual([{ n: 2 }]);
  });

  it('keeps at most 5 samples per gap and locale across flushes', async () => {
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 3; i += 1) contentGaps.record(obs(`Aro Bandel${'.'.repeat(round * 3 + i)}`, { locale: 'en' }));
      await __test.flush();
    }
    const [{ n }] = await db.sql`SELECT count(*)::int AS n FROM content_gap_samples`;
    expect(n).toBe(5);
  });

  it('stores candidates for ambiguous text', async () => {
    contentGaps.record(obs('Zorr', { verdict: 'ambiguous', candidateIds: ['p12', 'p13'] }));
    await __test.flush();
    const [row] = await db.sql`SELECT candidate_ids FROM content_gaps`;
    expect(row.candidate_ids).toEqual(['p12', 'p13']);
  });

  it('a board at its quota takes no new texts but existing ones keep counting', async () => {
    await db.sql`
      INSERT INTO content_gaps (game, mode, board_key, context_fp, verdict, norm, count)
      SELECT 'darts501', 'daily', 'cat-1', 'rel|cov|m1|aaa', 'unknown', 'filler ' || g, 1 FROM generate_series(1, ${OPEN_PER_BOARD}) g
    `;
    contentGaps.record(obs('Brand New'));
    contentGaps.record(obs('filler 7'));
    contentGaps.record(obs('Brand New', { boardKey: 'cat-2' }));
    await __test.flush();
    const rows = await db.sql`SELECT board_key, norm, count FROM content_gaps WHERE norm IN ('brand new', 'filler 7') ORDER BY board_key, norm`;
    expect(rows).toEqual([{ board_key: 'cat-1', norm: 'filler 7', count: 2 }, { board_key: 'cat-2', norm: 'brand new', count: 1 }]);
  });

  it('a failed chunk is dropped, not retried (never double counted)', async () => {
    contentGaps.record(obs('Aro Bandel', { game: 'x'.repeat(40), boardKey: 'b'.repeat(160) }));
    await db.sql.unsafe(`ALTER TABLE content_gaps ADD CONSTRAINT tmp_block CHECK (game <> '${'x'.repeat(40)}')`);
    try {
      await __test.flush();
      await __test.flush();
    } finally {
      await db.sql`ALTER TABLE content_gaps DROP CONSTRAINT tmp_block`;
    }
    const [{ n }] = await db.sql`SELECT count(*)::int AS n FROM content_gaps`;
    expect(n).toBe(0);
  });

  it('the sweeper removes idle open gaps and old closed ones only', async () => {
    await db.sql`
      INSERT INTO content_gaps (game, mode, board_key, context_fp, verdict, norm, count, status, last_seen, updated_at) VALUES
        ('g', 'daily', 'b', 'c', 'unknown', 'idle open', 1, 'open', now() - interval '61 days', now()),
        ('g', 'daily', 'b', 'c', 'unknown', 'fresh open', 1, 'open', now() - interval '5 days', now()),
        ('g', 'daily', 'b', 'c', 'unknown', 'old fixed', 1, 'fixed', now() - interval '200 days', now() - interval '181 days'),
        ('g', 'daily', 'b', 'c', 'unknown', 'recent fixed', 1, 'fixed', now() - interval '200 days', now() - interval '10 days')
    `;
    expect(await sweepContentGaps()).toBe(2);
    const left = await db.sql`SELECT norm FROM content_gaps ORDER BY norm`;
    expect(left.map((r) => r.norm)).toEqual(['fresh open', 'recent fixed']);
  });

  it('a text typed once goes after 14 quiet days; one typed again or reported by a player stays until 60, and a reopened one gets its 14 days again', async () => {
    await db.sql`
      INSERT INTO content_gaps (game, mode, board_key, context_fp, verdict, norm, count, status, last_seen, updated_at) VALUES
        ('g', 'daily', 'b', 'c', 'unknown', 'once old', 1, 'open', now() - interval '15 days', now() - interval '15 days'),
        ('g', 'daily', 'b', 'c', 'unknown', 'once fresh', 1, 'open', now() - interval '13 days', now() - interval '13 days'),
        ('g', 'daily', 'b', 'c', 'unknown', 'twice old', 2, 'open', now() - interval '15 days', now() - interval '15 days'),
        ('g', 'daily', 'b', 'c', 'unknown', 'once junk', 1, 'junk', now() - interval '15 days', now() - interval '15 days'),
        ('g', 'daily', 'b', 'c', 'reported', 'once reported', 1, 'open', now() - interval '15 days', now() - interval '15 days'),
        ('g', 'daily', 'b', 'c', 'reported', 'reported long ago', 1, 'open', now() - interval '61 days', now() - interval '61 days'),
        ('g', 'daily', 'b', 'c', 'unknown', 'once reopened', 1, 'open', now() - interval '30 days', now() - interval '1 day')
    `;
    expect(await sweepContentGaps()).toBe(2);
    const left = await db.sql`SELECT norm FROM content_gaps ORDER BY norm`;
    expect(left.map((r) => r.norm)).toEqual(['once fresh', 'once junk', 'once reopened', 'once reported', 'twice old']);
  });

  it('keeps one accepted answer in ten where HQ, its counts and the Content Fixer never meet it, for 14 days', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.05).mockReturnValueOnce(0.5).mockReturnValueOnce(0.05);
    contentGaps.record(obs('Aro Bandel', { verdict: 'accepted', locale: 'en', resolvedId: 'p2' }));
    contentGaps.record(obs('Udo Varn', { verdict: 'accepted' }));
    contentGaps.record(obs('Aro  Bandél', { verdict: 'accepted', locale: 'en' }));
    contentGaps.record(obs('Nobody Atall'));
    random.mockRestore();
    await __test.flush();
    const kept = () => db.sql`SELECT norm, typed, locale, resolved_id, count FROM accepted_answer_samples`;
    expect(await kept()).toEqual([{ norm: 'aro bandel', typed: 'Aro Bandel', locale: 'en', resolved_id: 'p2', count: 2 }]);
    for (const status of GAP_STATUSES) {
      const { items } = await contentGapsAdmin.list(listGapsQuerySchema.parse({ status }));
      expect(items.map((g) => g.norm)).toEqual(status === 'open' ? ['nobody atall'] : []);
    }
    expect((await contentGapsAdmin.summary()).items).toMatchObject([{ game: 'darts501', verdict: 'unknown', status: 'open', gaps: 1, typed: 1 }]);
    expect(await sweepBacklog(0)).toBe(0);
    await db.sql`UPDATE accepted_answer_samples SET last_seen = now() - interval '15 days'`;
    expect(await sweepBacklog(0)).toBe(1);
    expect(await kept()).toEqual([]);
  });

  it('past their own ceiling accepted answers stop, the gaps go on', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.05);
    await db.sql`UPDATE pg_class SET reltuples = 60000 WHERE oid = 'accepted_answer_samples'::regclass`;
    contentGaps.record(obs('Aro Bandel', { verdict: 'accepted' }));
    contentGaps.record(obs('Nobody Atall'));
    random.mockRestore();
    await __test.flush();
    await db.sql`ANALYZE accepted_answer_samples`;
    expect(await db.sql`SELECT count(*)::int AS n FROM accepted_answer_samples`).toEqual([{ n: 0 }]);
    expect(await db.sql`SELECT norm FROM content_gaps`).toEqual([{ norm: 'nobody atall' }]);
  });

  it('a backlog is swept over several batches in one run', async () => {
    await db.sql`
      INSERT INTO content_gaps (game, mode, board_key, context_fp, verdict, norm, count, status, last_seen, updated_at)
      SELECT 'g', 'daily', 'b', 'c', 'unknown', 'junk ' || n, 1, 'open', now() - interval '20 days', now() - interval '20 days' FROM generate_series(1, 4500) n
    `;
    expect(await sweepBacklog(0)).toBe(4500);
  });

  it('concurrent flushes never push a board past its quota', async () => {
    await db.sql`
      INSERT INTO content_gaps (game, mode, board_key, context_fp, verdict, norm, count)
      SELECT 'darts501', 'daily', 'cat-q', 'c', 'unknown', 'filler ' || g, 1 FROM generate_series(1, ${OPEN_PER_BOARD - 1}) g
    `;
    const rowsOf = (texts: string[]) => {
      const b = new GapBuffer();
      for (const t of texts) b.add(obs(t, { boardKey: 'cat-q', context: 'c' }));
      return b.drain();
    };
    const refused = await Promise.all([__test.writeChunk(rowsOf(['New One', 'New Two'])), __test.writeChunk(rowsOf(['New Three', 'New Four']))]);
    const [{ n }] = await db.sql`SELECT count(*)::int AS n FROM content_gaps WHERE board_key = 'cat-q'`;
    expect(n).toBe(OPEN_PER_BOARD);
    expect(refused[0] + refused[1]).toBe(3);
  });

  it('shutdown drains what is buffered and then takes nothing more', async () => {
    contentGaps.record(obs('Late Arrival'));
    await stopContentGapsRecorder();
    contentGaps.record(obs('After Stop'));
    await __test.flush();
    const rows = await db.sql`SELECT norm FROM content_gaps`;
    expect(rows.map((r) => r.norm)).toEqual(['late arrival']);
  });
});

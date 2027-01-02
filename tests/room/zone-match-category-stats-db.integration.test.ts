import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL with the full schema (user_category_stats migration applied), e.g. a schema-only copy of the
 * local DB:
 *   ZONE_STATS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_catstats
 * The match is played in memory up to its last step, stored, and the runtime's own timer path completes it.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ZONE_STATS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { roomService } = await import('../../src/modules/room/room.service.js');
const { recordCategoryStats, getCategoryStats, categoryStatsRepo } = await import('../../src/modules/room/room.category-stats.js');
const engine = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');
const { ZONE_MATCH_PAID_VERSION } = await import('../../src/modules/room/games/zone-match/zone-match.room.js');
type State = import('../../src/modules/room/games/zone-match/zone-match.engine.js').ZoneMatchState;

// Invented content only (the repo is public).
const text = (t: string) => ({ en: t, es: t });
const categories = Array.from({ length: 12 }, (_, i) => ({ id: `inv${i}`, name: text(`Invented ${i}`), imageUrl: null, icon: null }));
const mcqs = categories.flatMap((c) =>
  Array.from({ length: 10 }, (_, n) => ({ id: `${c.id}-q${n}`, categoryId: c.id, prompt: text(`Made-up ${n}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: n % 4 })),
);
const content = engine.zoneMatchPackSchema.parse({
  seed: 4242,
  categories,
  mcqs,
  fallback: mcqs.slice(0, 20).map((q) => q.id),
  numerics: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, prompt: text(`Number ${i}?`), unit: text('u'), value: 10 + i, step: 1, precision: 0 })),
  rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
});

/** Seat 0 always right, seat 1 always wrong, played to the state just before the tick that ends the match. */
function lastStep(): State {
  let s = engine.startMatch(2, content, 0);
  let now = 0;
  for (let i = 0; i < 4000; i += 1) {
    let acted = false;
    for (const seat of [0, 1]) {
      const m = engine.viewOf(s, content, seat, 'en').match;
      let r: ReturnType<typeof engine.applyCommand> | null = null;
      if (m.stage === 'play' && m.battleStep === 'category' && m.possession.attacker === 'player') {
        const open = m.categories.player.find((c) => !m.usedCategories.player.includes(c.id));
        if (open) r = engine.applyCommand(s, content, seat, { type: 'category', round: m.round, categoryId: open.id }, now);
      } else if (m.stage === 'play' && m.battleStep === 'cards' && m.choice.player === undefined) {
        r = engine.applyCommand(s, content, seat, { type: 'card', duel: m.duelNo, card: null }, now);
      } else if ((m.stage === 'play' || m.stage === 'shootout') && m.battleStep === 'mcq' && m.mcq && m.mcq.answers.player === null) {
        const q = content.mcqs.find((x) => x.id === s.match.mcq!.question.id)!;
        r = engine.applyCommand(s, content, seat, { type: 'answer', key: m.mcq.key, index: seat === 0 ? q.correctIndex : (q.correctIndex + 1) % 4 }, m.mcq.startedAt + 200);
      } else if (m.numeric && !m.numeric.result && m.numeric.guesses.player.value === null) {
        r = engine.applyCommand(s, content, seat, { type: 'guess', key: m.numeric.key, value: 12 }, now);
      }
      if (r && !r.error) { s = r.state; acted = true; }
    }
    if (!acted) {
      now = Math.max(now + 1, s.deadline);
      const next = engine.tick(s, content, now);
      if (next.phase === 'over') return s;
      s = next;
    }
  }
  throw new Error('match did not end');
}

describe.skipIf(!url)('zone match category stats on real Postgres', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 4, onnotice: () => undefined }); });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    await db.sql`TRUNCATE user_category_stat_receipts, user_category_stats, zone_item_spends, room_commands, room_seats, room_match_content, room_online_payouts, room_online_tables, room_matches CASCADE`;
  });

  const user = async (flags: { guest?: boolean; ai?: boolean } = {}) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, is_guest, is_ai, ai_kind)
      VALUES (${randomUUID()}, ${`z-${randomUUID().slice(0, 8)}`}, ${flags.guest ?? false}, ${flags.ai ?? false}, ${flags.ai ? 'persistent' : null}) RETURNING id`;
    return row.id;
  };

  /** An active match one tick from its end, already due. */
  async function storedMatch(seat1: { guest?: boolean; ai?: boolean }) {
    const state = lastStep();
    const ids = [await user(), await user(seat1)];
    const nowMs = Date.now();
    // Its clock rebased to now, so the runtime's catch-up sees no outage; the deadline just passed.
    const shift = nowMs - 10 - state.deadline;
    const rebased = { ...state, deadline: state.deadline + shift, lastMoveAt: state.lastMoveAt.map(() => nowMs - 1000), match: { ...state.match, advanceAt: state.match.advanceAt! + shift } };
    const [m] = await db.sql<Array<{ id: string; phase_token: number }>>`
      INSERT INTO room_matches (game, engine_version, status, state, phase_token, phase_deadline_at, started_at)
      VALUES ('zone_match', ${ZONE_MATCH_PAID_VERSION}, 'active', ${db.sql.json(rebased as never)}, 5, clock_timestamp() - interval '10 milliseconds', now())
      RETURNING id, phase_token`;
    await db.sql`INSERT INTO room_match_content (match_id, item_ids, content) VALUES (${m.id}, ${mcqs.map((q) => q.id)}, ${db.sql.json(content as never)})`;
    for (const [slot, id] of ids.entries()) {
      await db.sql`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, is_guest, ready_at) VALUES (${m.id}, ${id}, ${slot}, ${slot}, true, ${slot === 1 && Boolean(seat1.guest)}, now())`;
    }
    return { matchId: m.id, token: m.phase_token, ids, expected: engine.categoryTally(state) };
  }

  const statsOf = (userId: string) => db.sql<Array<{ category_id: string; answered: number; correct: number }>>`
    SELECT category_id, answered, correct FROM user_category_stats WHERE user_id = ${userId} AND game = 'zone_match' ORDER BY category_id`;
  const expectedFor = (expected: Array<{ seat: number; categoryId: string; answered: number; correct: number }>, seat: number) =>
    expected.filter((e) => e.seat === seat).map((e) => ({ category_id: e.categoryId, answered: e.answered, correct: e.correct })).sort((a, b) => a.category_id.localeCompare(b.category_id));

  it('the completing tick records the human seat once; the bot seat never', async () => {
    const r = await storedMatch({ ai: true });
    const done = await roomService.expire(r.matchId, r.token);
    expect(done).toMatchObject({ status: 'completed', finished: true });
    const mine = await statsOf(r.ids[0]);
    expect(mine).toEqual(expectedFor(r.expected, 0));
    expect(mine.reduce((n, x) => n + x.answered, 0)).toBeGreaterThan(0);
    expect(mine.every((x) => x.correct === x.answered)).toBe(true);
    expect(await statsOf(r.ids[1])).toEqual([]);
    // Settling again: the timer path no-ops on a completed match, and a direct second write is refused by the receipt.
    expect(await roomService.expire(r.matchId, null)).toBeNull();
    await db.sql.begin(async (tx) => {
      const seats = [{ user_id: r.ids[0], seat: 0, admitted: true, is_guest: false, is_ai: false }] as never;
      await recordCategoryStats(tx, r.matchId, 'zone_match', seats, r.expected);
    });
    expect(await statsOf(r.ids[0])).toEqual(mine);
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM user_category_stat_receipts WHERE match_id = ${r.matchId}`;
    expect(n).toBe(1);
  });

  it('a completed match whose write failed is recorded by the recovery sweep, once', async () => {
    const r = await storedMatch({ ai: true });
    await roomService.expire(r.matchId, r.token);
    // As if the finishing transaction's savepoint had failed: no receipt, no counts.
    await db.sql`DELETE FROM user_category_stat_receipts WHERE match_id = ${r.matchId}`;
    await db.sql`DELETE FROM user_category_stats WHERE user_id = ${r.ids[0]}`;
    expect(await roomService.retryCategoryStats()).toBe(1);
    expect(await statsOf(r.ids[0])).toEqual(expectedFor(r.expected, 0));
    expect(await roomService.retryCategoryStats()).toBe(0);
    expect(await statsOf(r.ids[0])).toEqual(expectedFor(r.expected, 0));
  });

  it('getCategoryStats reads several players in some categories in one go', async () => {
    const r = await storedMatch({ ai: true });
    await roomService.expire(r.matchId, r.token);
    const mine = expectedFor(r.expected, 0);
    const [first, second] = mine;
    const stranger = randomUUID();
    const got = await getCategoryStats([r.ids[0], r.ids[1], stranger], [first.category_id, second.category_id, 'never-dealt']);
    expect([...got.keys()].sort()).toEqual([r.ids[0], r.ids[1], stranger].sort());
    expect(got.get(r.ids[0])).toEqual({
      [first.category_id]: { answered: first.answered, correct: first.correct },
      [second.category_id]: { answered: second.answered, correct: second.correct },
    });
    expect(got.get(r.ids[1])).toEqual({});
    expect(got.get(stranger)).toEqual({});
    expect((await getCategoryStats([r.ids[0]], [])).get(r.ids[0])).toEqual({});
    // The all-players figure waits for enough players.
    expect((await categoryStatsRepo.globalAccuracy('zone_match')).size).toBe(0);
  });

  it('a guest seat is skipped; a second match adds to the running totals', async () => {
    const a = await storedMatch({ guest: true });
    await roomService.expire(a.matchId, a.token);
    expect(await statsOf(a.ids[1])).toEqual([]);
    const first = await statsOf(a.ids[0]);
    const b = await storedMatch({ ai: true });
    await db.sql`UPDATE room_seats SET user_id = ${a.ids[0]} WHERE match_id = ${b.matchId} AND seat = 0`;
    await roomService.expire(b.matchId, b.token);
    const after = await statsOf(a.ids[0]);
    expect(after).toEqual(first.map((x) => ({ ...x, answered: x.answered * 2, correct: x.correct * 2 })));
  });
});

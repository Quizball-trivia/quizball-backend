import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL with every migration applied:
 *   PARTNER_ROOM_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_kickoff
 * Freecroco's Kick Off matches through the room runtime itself: what a page is told, and that every way a match can end
 * settles its plays in the same step.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PARTNER_ROOM_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { roomService } = await import('../../src/modules/room/room.service.js');
const entries = await import('../../src/modules/partners/games/ranked/ranked-entries.js');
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

/** Seat 0 always right, seat 1 always wrong, played to the state just before the tick that ends the match, or until `until`. */
function lastStep(until: (s: State) => boolean = () => false): State {
  let s = engine.startMatch(2, content, 0);
  let now = 0;
  for (let i = 0; i < 4000; i += 1) {
    if (until(s)) return s;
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

const questionOpen = (s: State) => s.match.stage === 'play' && s.match.battleStep === 'mcq' && s.match.mcq !== null;

describe.skipIf(!url)("Freecroco's Kick Off through the room runtime", () => {
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 4, onnotice: () => undefined });
    await db.sql`UPDATE partner_config_versions SET ranked_engine = 'kick_off' WHERE partner_slug = 'freecroco' AND environment = 'test'`;
  });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => { await db.sql`TRUNCATE room_commands, room_seats, room_match_content, room_matches CASCADE`; });

  async function partnerPlayer(name: string) {
    const userId = randomUUID(); const playerId = randomUUID(); const sessionId = randomUUID();
    await db.sql`INSERT INTO users (id, nickname, partner_slug) VALUES (${userId}, ${`fc_${userId.slice(0, 12)}`}, 'freecroco')`;
    await db.sql`INSERT INTO partner_players (id, partner_slug, environment, external_player_id, user_id, display_name) VALUES (${playerId}, 'freecroco', 'test', ${playerId}, ${userId}, ${name})`;
    await db.sql`INSERT INTO partner_sessions (id, partner_slug, environment, player_id, request_id, request_hash, launch_seq, token_hash, token_expires_at, state, channel, language, redeemed_at, session_expires_at)
      VALUES (${sessionId}, 'freecroco', 'test', ${playerId}, ${randomUUID()}, 'h', 1, ${randomUUID()}, now(), 'redeemed', 'WEB', 'en', now(), now() + interval '1 hour')`;
    return { userId, playerId, sessionId, slug: 'freecroco', environment: 'test' } as never as Parameters<typeof entries.reservePartnerRankedPlay>[0];
  }
  async function bot() {
    const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname, is_ai, ai_kind) VALUES (${randomUUID()}, ${`z-${randomUUID().slice(0, 8)}`}, true, 'persistent') RETURNING id`;
    return row.id;
  }

  /** A match of these seats with its plays on it: at its gate (`state` null), or running and, when `due`, at its next step. */
  async function match(state: State | null, partners: Array<Parameters<typeof entries.reservePartnerRankedPlay>[0]>, opts: { withBot?: boolean; due?: boolean; ready?: boolean[] } = {}) {
    const ids = [...partners.map((p) => p.userId), ...(opts.withBot ? [await bot()] : [])];
    const searchIds = partners.map(() => randomUUID());
    const plays = [];
    for (const [i, p] of partners.entries()) plays.push((await entries.reservePartnerRankedPlay(p, { engine: 'kick_off', searchId: searchIds[i]! })).entry.playId);
    const nowMs = Date.now();
    const shift = state ? nowMs + (opts.due ? -10 : 5_000) - state.deadline : 0;
    const by = (t: number | null) => (t === null ? null : t + shift);
    const stored = state && {
      ...state, deadline: state.deadline + shift, lastMoveAt: state.lastMoveAt.map(() => nowMs - 1000),
      match: { ...state.match, advanceAt: by(state.match.advanceAt), mcq: state.match.mcq && { ...state.match.mcq, startedAt: state.match.mcq.startedAt + shift, deadline: state.match.mcq.deadline + shift } },
    };
    const [m] = await db.sql<Array<{ id: string; phase_token: number }>>`
      INSERT INTO room_matches (game, engine_version, status, state, phase_token, phase_deadline_at, started_at, origin, partner_pool)
      VALUES ('zone_match', ${ZONE_MATCH_PAID_VERSION}, ${state ? 'active' : 'ready'}, ${db.sql.json(stored as never)}, 5,
        clock_timestamp() + make_interval(secs => ${(opts.due ? -10 : 5_000) / 1000}), ${state ? new Date() : null}, 'queue', 'freecroco-test') RETURNING id, phase_token`;
    await db.sql`INSERT INTO room_match_content (match_id, item_ids, content) VALUES (${m.id}, ${mcqs.map((q) => q.id)}, ${db.sql.json(content as never)})`;
    for (const [slot, id] of ids.entries()) {
      const ready = state !== null || (opts.ready?.[slot] ?? slot >= partners.length);
      await db.sql`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, ready_at) VALUES (${m.id}, ${id}, ${slot}, ${state ? slot : null}, ${state !== null}, ${ready ? new Date(nowMs - 1000) : null})`;
    }
    await db.sql.begin((tx) => entries.attachPartnerRankedEntriesInTx(tx, { matchId: m.id, lobbyId: randomUUID(), userIds: partners.map((p) => p.userId), searchIds, engine: 'kick_off' }));
    return { matchId: m.id, token: m.phase_token, ids, plays };
  }
  const outcome = async (playId: string) => {
    const [row] = await db.sql<Array<{ state: string; cause: string; score: number | null; refunded: boolean; events: number }>>`
      SELECT state, terminal_cause AS cause, score, refunded, (SELECT count(*)::int FROM partner_score_events v WHERE v.play_id = e.play_id) AS events FROM partner_ranked_entries e WHERE play_id = ${playId}`;
    return row;
  };

  it('tells a page nothing that gives an open question away, and shows the names players have at Freecroco', async () => {
    const [a, b] = [await partnerPlayer('ana_fc'), await partnerPlayer('beka_fc')];
    const open = lastStep(questionOpen);
    const r = await match(open, [a, b]);
    const right = content.mcqs.find((q) => q.id === open.match.mcq!.question.id)!.correctIndex;
    const answered = await roomService.command(r.matchId, b.userId, randomUUID(), { type: 'answer', key: open.match.mcq!.key, index: right });
    expect(answered).toMatchObject({ result: { ok: true } });
    expect(answered.told).toBeNull();
    const seen = (await roomService.snapshot(r.matchId, a.userId, 'en'))!;
    const view = seen.view as Record<string, unknown> & { match: { mcq: { question: { correctIndex: number } } } };
    expect(view).not.toHaveProperty('tapCheck');
    expect(view.opponentAnswered).toBe(true);
    expect(view.opponentResult).toBeNull();
    expect(view.match.mcq.question.correctIndex).toBe(-1);
    expect(seen.seats.map((s) => s.username)).toEqual(['ana_fc', 'beka_fc']);
    // The same moment of a Quizball match still has both.
    await db.sql`UPDATE room_matches SET partner_pool = NULL WHERE id = ${r.matchId}`;
    const ours = (await roomService.snapshot(r.matchId, a.userId, 'en'))!.view as Record<string, unknown>;
    expect(ours).toHaveProperty('tapCheck');
    expect(ours.opponentResult).toMatchObject({ right: true });
  });

  it('full time settles both plays in the same step, and writes nothing of Quizball\'s', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep(), [a, b], { due: true });
    expect(await roomService.expire(r.matchId, r.token)).toMatchObject({ finished: true, partner: true });
    const [won, lost] = [await outcome(r.plays[0]!), await outcome(r.plays[1]!)];
    expect(won).toMatchObject({ state: 'settled', cause: 'natural', events: 1 });
    expect(lost).toMatchObject({ state: 'settled', cause: 'natural', events: 1 });
    expect(won!.score!).toBeGreaterThan(lost!.score!);
    const [rated] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM rated_outcomes WHERE match_id = ${r.matchId}`;
    expect(rated.n).toBe(0);
    expect(await roomService.expire(r.matchId, null)).toBeNull();
    expect((await outcome(r.plays[0]!))!.events).toBe(1);
  });

  it('leaving a running match is 0 points, and a win for whoever stayed', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep((s) => questionOpen(s) && (s.feats?.windows ?? 0) >= 3), [a, b]);
    await roomService.leave(r.matchId, a.userId);
    expect(await outcome(r.plays[0]!)).toMatchObject({ state: 'settled', cause: 'left', score: 0, events: 1 });
    expect(await outcome(r.plays[1]!)).toMatchObject({ state: 'settled', cause: 'left', score: 100, events: 1 });
  });

  it('blocked while the opponent is away: the score decides at once, and coming back does not win it', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep((s) => questionOpen(s) && s.match.score.player > s.match.score.opponent), [a, b]);
    await roomService.absent(b.userId);
    await db.sql`UPDATE partner_plays SET state = 'cancelled', cancelled_at = now() WHERE id = ${r.plays[0]!}`;
    await roomService.leave(r.matchId, a.userId, { blocked: true });
    const lost = await outcome(r.plays[1]!);
    expect(lost).toMatchObject({ state: 'settled', cause: 'both_dropped', events: 1 });
    expect(lost!.score!).toBeLessThan(100);
    expect(await outcome(r.plays[0]!)).toMatchObject({ state: 'cancelled', cause: 'blocked', score: null, events: 0 });
    await roomService.present(b.userId, ['zone_match', `zone_match@${ZONE_MATCH_PAID_VERSION}`]);
    expect(await outcome(r.plays[1]!)).toEqual(lost);
  });

  it('blocked in the last celebration while the opponent is away: still by the score', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep(), [a, b]);
    await roomService.absent(b.userId);
    await db.sql`UPDATE partner_plays SET state = 'cancelled', cancelled_at = now() WHERE id = ${r.plays[0]!}`;
    await roomService.leave(r.matchId, a.userId, { blocked: true });
    const lost = await outcome(r.plays[1]!);
    expect(lost).toMatchObject({ state: 'settled', cause: 'both_dropped', events: 1 });
    expect(lost!.score!).toBeLessThan(100);
  });

  it('blocked while the opponent is here: the opponent wins', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep((s) => questionOpen(s) && (s.feats?.windows ?? 0) >= 3), [a, b]);
    await db.sql`UPDATE partner_plays SET state = 'cancelled', cancelled_at = now() WHERE id = ${r.plays[0]!}`;
    await roomService.leave(r.matchId, a.userId, { blocked: true });
    expect(await outcome(r.plays[1]!)).toMatchObject({ state: 'settled', cause: 'left', score: 100, events: 1 });
  });

  it('a player who drops out has 20 seconds to come back', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep((s) => questionOpen(s) && (s.feats?.windows ?? 0) >= 3), [a, b]);
    await roomService.absent(a.userId);
    const [away] = await db.sql<Array<{ s: number }>>`SELECT extract(epoch FROM absence_deadline_at - absent_since)::float8 AS s FROM room_seats WHERE match_id = ${r.matchId} AND user_id = ${a.userId}`;
    expect(away.s).toBeGreaterThan(18);
    expect(away.s).toBeLessThan(21);
  });

  it('the fourth time a player drops out of one match, they are out at once', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(lastStep((s) => questionOpen(s) && (s.feats?.windows ?? 0) >= 3), [a, b]);
    for (let i = 0; i < 3; i += 1) {
      await roomService.absent(a.userId);
      await roomService.present(a.userId, ['zone_match', `zone_match@${ZONE_MATCH_PAID_VERSION}`]);
    }
    expect((await outcome(r.plays[0]!))!.state).toBe('playing');
    await roomService.absent(a.userId);
    await roomService.expire(r.matchId, null);
    expect(await outcome(r.plays[0]!)).toMatchObject({ state: 'settled', cause: 'left', score: 0 });
    expect(await outcome(r.plays[1]!)).toMatchObject({ state: 'settled', cause: 'left', score: 100 });
  });

  it('a player who never came to the gate has used the play, the one who did gets it back', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const r = await match(null, [a, b], { ready: [true, false], due: true });
    await roomService.expire(r.matchId, r.token);
    expect(await outcome(r.plays[0]!)).toMatchObject({ state: 'cancelled', refunded: true, events: 0 });
    expect(await outcome(r.plays[1]!)).toMatchObject({ state: 'cancelled', cause: 'early_leave', refunded: false, events: 0 });
  });

  it('a gate against a computer player that the page never reached, and a match our server calls off, give the play back', async () => {
    const [a, b] = [await partnerPlayer('a'), await partnerPlayer('b')];
    const gate = await match(null, [a], { withBot: true, due: true });
    await roomService.expire(gate.matchId, gate.token);
    expect(await outcome(gate.plays[0]!)).toMatchObject({ state: 'cancelled', refunded: true });
    const stale = await match(lastStep(questionOpen), [b], { withBot: true });
    await db.sql`INSERT INTO synthetic_bot_reservations (bot_user_id, lobby_id, match_id, holder, expires_at) VALUES (${stale.ids[1]!}, ${randomUUID()}, ${stale.matchId}, 'room:zone_match:1', now() + interval '4 hours')`;
    await roomService.cancelStale(stale.matchId);
    const [held] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM synthetic_bot_reservations WHERE bot_user_id = ${stale.ids[1]!}`;
    expect(held.n).toBe(0);
    expect(await outcome(stale.plays[0]!)).toMatchObject({ state: 'cancelled', cause: 'server_failure', refunded: true });
  });
});

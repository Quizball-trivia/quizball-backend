import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with the full schema and the Quiz Match catalogue (Quiz Match items active), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 * Seeds INVENTED zone-match questions into that isolated database's room_pool and plays items (version-7) matches: a helpline
 * used from the inventory with its spend recorded, refused when not owned, given back once when the match is
 * cancelled, kept when it completes — except a Shuffle Press that never landed.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { config } = await import('../../src/core/config.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { restoreCancelledSpends } = await import('../../src/modules/room/room.item-spends.js');

type ZoneState = { phase: string; deadline: number; match: { stage: string; battleStep: string; duelNo: number; mcq: { key: number } | null; used: Record<string, string[]>; shuffleNext?: Record<string, boolean> } };
const CMD = { noise: randomUUID(), fans: randomUUID(), shuffle: randomUUID(), n: randomUUID(), b: randomUUID() };
const L = (en: string) => ({ en, es: en, ka: en, tr: en });

describe.skipIf(!url)('Quiz Match items on real Postgres', () => {
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 6, onnotice: () => undefined });
    config.SEASON3_ITEMS_ENABLED = true;
    await db.sql`DELETE FROM room_pool WHERE game = 'zone_match' AND item_id LIKE 'zmtest-%'`;
    const diff = ['easy', 'medium', 'hard'];
    for (let c = 0; c < 14; c += 1) {
      for (let n = 0; n < 12; n += 1) {
        const id = `zmtest-c${c}-q${n}`;
        const payload = { category: { id: `zmtest-cat${c}`, name: L(`Invented category ${c}`), imageUrl: null, icon: null }, prompt: L(`Invented question ${c}.${n}`), options: [L('w'), L('x'), L('y'), L('z')], correctIndex: n % 4 };
        await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${id}, ${diff[n % 3]}, ${`fp-${id}`}, ${db.sql.json(payload)}, ${['mcq']})`;
      }
    }
    for (let n = 0; n < 14 * 6; n += 1) {
      const id = `zmtest-n${n}`;
      const payload = { category: { id: `zmtest-cat${n % 14}` }, kind: 'invented', source: 'Invented data', prompt: L(`Invented number ${n}?`), unit: L('u'), value: n * 3, precision: 0 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${id}, ${diff[Math.floor(n / 14) % 3]}, ${`fp-${id}`}, ${db.sql.json(payload)}, ${['stat']})`;
    }
  });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    if (!db.sql) return;
    await db.sql`DELETE FROM room_pool WHERE game = 'zone_match' AND item_id LIKE 'zmtest-%'`;
    await db.sql.end();
  });
  // Only this suite's matches are touched (other suites may share the database).
  const mine: string[] = [];
  beforeEach(async () => {
    if (mine.length > 0) await db.sql`DELETE FROM zone_item_spends WHERE match_id = ANY(${mine}::uuid[])`;
  });

  const user = async () => (await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname) VALUES (${randomUUID()}, ${`zm-${randomUUID().slice(0, 8)}`}) RETURNING id`)[0].id;
  const give = async (userId: string, helpline: string, n: number) => {
    await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${userId}, id, ${n} FROM store_products WHERE slug = ${`zm_helpline_${helpline}`}
      ON CONFLICT (user_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity`;
  };
  const owned = async (userId: string, helpline: string) => (await db.sql<Array<{ q: number }>>`
    SELECT COALESCE(SUM(ui.quantity), 0)::int AS q FROM user_inventory ui JOIN store_products sp ON sp.id = ui.product_id
    WHERE ui.user_id = ${userId} AND sp.slug = ${`zm_helpline_${helpline}`}`)[0].q;
  const spends = async (matchId: string) => db.sql<Array<{ command_id: string; restored: boolean; slug: string }>>`
    SELECT s.command_id, s.restored_at IS NOT NULL AS restored, sp.slug FROM zone_item_spends s JOIN store_products sp ON sp.id = s.product_id WHERE s.match_id = ${matchId} ORDER BY s.created_at`;
  const row = async (id: string) => (await db.sql<Array<{ status: string; state: ZoneState; engine_version: number }>>`SELECT status, state, engine_version FROM room_matches WHERE id = ${id}`)[0];
  const token = async (id: string) => (await db.sql<Array<{ phase_token: number }>>`SELECT phase_token FROM room_matches WHERE id = ${id}`)[0].phase_token;
  async function runOut(matchId: string) {
    await db.sql`
      UPDATE room_matches SET phase_deadline_at = clock_timestamp() - interval '10 milliseconds',
        state = jsonb_set(state, '{deadline}', to_jsonb((extract(epoch FROM clock_timestamp()) * 1000)::bigint - 10))
      WHERE id = ${matchId}`;
    return roomService.expire(matchId, await token(matchId));
  }
  async function toQuestion(matchId: string, afterKey = -1) {
    for (let i = 0; i < 60; i += 1) {
      const s = (await row(matchId)).state;
      if (s.match.stage === 'play' && s.match.battleStep === 'mcq' && s.match.mcq && s.match.mcq.key !== afterKey) return s;
      await runOut(matchId);
    }
    throw new Error('no question');
  }
  const GAMES = ['zone_match', 'zone_match@2', 'zone_match@6', 'zone_match@7'];

  async function start(picks: string[], gifts: Record<string, number> = {}) {
    const [a, b] = [await user(), await user()];
    for (const [id, n] of Object.entries(gifts)) await give(a, id, n);
    const [lobby] = await db.sql<Array<{ id: string }>>`
      INSERT INTO lobbies (mode, host_user_id, status, invite_code, game_mode, room_game)
      VALUES ('ranked', ${a}, 'waiting', NULL, 'room_game', 'zone_match') RETURNING id`;
    for (const id of [a, b]) await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${lobby.id}, ${id}, true)`;
    const created = await roomService.createFromLobby({
      lobbyId: lobby.id, game: 'zone_match', players: [{ userId: a, isGuest: false }, { userId: b, isGuest: false }], origin: 'queue', maxVersion: 7, helplines: { [a]: picks },
    });
    mine.push(created.matchId);
    for (const id of [a, b]) await roomService.ready(created.matchId, id, 'en', GAMES);
    return { a, b, matchId: created.matchId };
  }
  const live = (s: ZoneState, card: string) => ({ type: 'live', duel: s.match.duelNo, key: s.match.mcq!.key, card });

  it('deals version 7 with the owned picks only (an unowned pick is dropped at creation)', async () => {
    const probe = await user();
    await give(probe, 'noise', 1);
    const [lobby] = await db.sql<Array<{ id: string }>>`
      INSERT INTO lobbies (mode, host_user_id, status, invite_code, game_mode, room_game) VALUES ('ranked', ${probe}, 'waiting', NULL, 'room_game', 'zone_match') RETURNING id`;
    const other = await user();
    for (const id of [probe, other]) await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${lobby.id}, ${id}, true)`;
    const created = await roomService.createFromLobby({
      lobbyId: lobby.id, game: 'zone_match', players: [{ userId: probe, isGuest: false }, { userId: other, isGuest: false }], maxVersion: 7, helplines: { [probe]: ['noise', 'fans'] },
    });
    expect(created.engineVersion).toBe(7);
    const [content] = await db.sql<Array<{ content: { loadouts: Array<{ helplines: string[] }> } }>>`SELECT content FROM room_match_content WHERE match_id = ${created.matchId}`;
    expect(content.content.loadouts.map((l) => l.helplines)).toEqual([['noise'], []]);
    await roomService.cancelStale(created.matchId);
  });

  it('uses a helpline from the inventory with its spend recorded; a replay never takes a second; cancel gives it back once', async () => {
    const r = await start(['noise', 'fans'], { noise: 1, fans: 2 });
    expect((await row(r.matchId)).engine_version).toBe(7);
    const s = await toQuestion(r.matchId);
    const first = await roomService.command(r.matchId, r.a, CMD.noise, live(s, 'crowd-noise'));
    expect(first.result).toEqual({ ok: true });
    expect(await owned(r.a, 'noise')).toBe(0);
    expect(await spends(r.matchId)).toEqual([{ command_id: CMD.noise, restored: false, slug: 'zm_helpline_noise' }]);
    // The same command again (a lost ack): the stored result, nothing taken twice.
    const replay = await roomService.command(r.matchId, r.a, CMD.noise, live(s, 'crowd-noise'));
    expect(replay.result).toEqual({ ok: true });
    expect(await spends(r.matchId)).toHaveLength(1);
    // The other seat (no items) can't use what it doesn't own: the engine refuses (not in its deck).
    expect((await roomService.command(r.matchId, r.b, CMD.b, live(s, 'crowd-noise'))).result).toMatchObject({ ok: false });
    // Cancelled (age cap): every spend comes back, once.
    await roomService.cancelStale(r.matchId);
    expect(await owned(r.a, 'noise')).toBe(1);
    expect(await owned(r.a, 'fans')).toBe(2);
    expect((await spends(r.matchId)).every((x) => x.restored)).toBe(true);
    expect(await db.sql.begin((tx) => restoreCancelledSpends(tx as never, r.matchId))).toBe(0);
    expect(await roomService.cancelStale(r.matchId)).toBeNull();
    expect(await owned(r.a, 'noise')).toBe(1);
  });

  it('a match cancelled without the restore (an older replica) is given back by the sweep, once', async () => {
    const r = await start(['noise'], { noise: 1 });
    const s = await toQuestion(r.matchId);
    expect((await roomService.command(r.matchId, r.a, CMD.b, live(s, 'crowd-noise'))).result).toEqual({ ok: true });
    // What an older build's age cap does: the row cancelled, nothing given back.
    await db.sql`UPDATE room_matches SET status = 'cancelled', result = ${db.sql.json({ reason: 'cancelled', standings: [] })}, ended_at = now() WHERE id = ${r.matchId}`;
    expect(await owned(r.a, 'noise')).toBe(0);
    expect(await roomService.restoreOrphanedSpends()).toBeGreaterThanOrEqual(1);
    expect(await owned(r.a, 'noise')).toBe(1);
    await roomService.restoreOrphanedSpends();
    expect(await owned(r.a, 'noise')).toBe(1);
  });

  it('refuses a helpline the seat no longer owns: helpline_not_owned, state unchanged, nothing written', async () => {
    const r = await start(['fans'], { fans: 1 });
    const s = await toQuestion(r.matchId);
    // Used up elsewhere since the deal (another match, a refund race): nothing left.
    await db.sql`DELETE FROM user_inventory WHERE user_id = ${r.a}`;
    const res = await roomService.command(r.matchId, r.a, CMD.fans, live(s, 'ask-the-fans'));
    expect(res.result).toEqual({ ok: false, code: 'helpline_not_owned' });
    const after = (await row(r.matchId)).state;
    expect(after.match.used.player).toEqual([]);
    expect(await spends(r.matchId)).toEqual([]);
    await roomService.cancelStale(r.matchId);
  });

  it('a completed match (a forfeit) keeps its spends, but a Shuffle Press that never landed comes back', async () => {
    const r = await start(['noise', 'shuffle'], { noise: 1, shuffle: 1 });
    const s = await toQuestion(r.matchId);
    expect((await roomService.command(r.matchId, r.a, CMD.shuffle, live(s, 'shuffle-press'))).result).toEqual({ ok: true });
    expect(await owned(r.a, 'shuffle')).toBe(0);
    // The target leaves before any next question: the match completes (a forfeit).
    await roomService.leave(r.matchId, r.b);
    expect((await row(r.matchId)).status).toBe('completed');
    expect(await owned(r.a, 'shuffle')).toBe(1);
    expect(await spends(r.matchId)).toEqual([{ command_id: CMD.shuffle, restored: true, slug: 'zm_helpline_shuffle' }]);
  });

  it('a completed match keeps a helpline that took effect', async () => {
    const r = await start(['noise'], { noise: 1 });
    const s = await toQuestion(r.matchId);
    expect((await roomService.command(r.matchId, r.a, CMD.n, live(s, 'crowd-noise'))).result).toEqual({ ok: true });
    await roomService.leave(r.matchId, r.b);
    expect((await row(r.matchId)).status).toBe('completed');
    expect(await owned(r.a, 'noise')).toBe(0);
    expect(await spends(r.matchId)).toEqual([{ command_id: CMD.n, restored: false, slug: 'zm_helpline_noise' }]);
  });
});

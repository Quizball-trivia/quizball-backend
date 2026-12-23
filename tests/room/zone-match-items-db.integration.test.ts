import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with the full schema and the Quiz Match catalogue (Quiz Match items active), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { config } = await import('../../src/core/config.js');
const { roomService } = await import('../../src/modules/room/room.service.js');

type ZoneState = { phase: string; deadline: number; match: { stage: string; battleStep: string; duelNo: number; mcq: { key: number } | null; deck: Record<string, string[]> } };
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
  const user = async () => (await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname) VALUES (${randomUUID()}, ${`zm-${randomUUID().slice(0, 8)}`}) RETURNING id`)[0].id;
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

  async function start() {
    const [a, b] = [await user(), await user()];
    const [lobby] = await db.sql<Array<{ id: string }>>`
      INSERT INTO lobbies (mode, host_user_id, status, invite_code, game_mode, room_game)
      VALUES ('ranked', ${a}, 'waiting', NULL, 'room_game', 'zone_match') RETURNING id`;
    for (const id of [a, b]) await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${lobby.id}, ${id}, true)`;
    const created = await roomService.createFromLobby({
      lobbyId: lobby.id, game: 'zone_match', players: [{ userId: a, isGuest: false }, { userId: b, isGuest: false }], origin: 'queue', maxVersion: 7,
    });
    for (const id of [a, b]) await roomService.ready(created.matchId, id, 'en', GAMES);
    return { a, b, matchId: created.matchId };
  }
  const live = (s: ZoneState, card: string) => ({ type: 'live', duel: s.match.duelNo, key: s.match.mcq!.key, card });

  it('deals version 7 with cosmetics only and accepts answers without spending anything', async () => {
    const { matchId, a } = await start();
    expect((await row(matchId)).engine_version).toBe(7);
    const [pack] = await db.sql<Array<{ content: { loadouts: unknown[] } }>>`SELECT content FROM room_match_content WHERE match_id = ${matchId}`;
    expect(pack.content.loadouts).toEqual(Array(2).fill({ celebration: 'classic', tifo: 'matchday-mix' }));
    const s = await toQuestion(matchId);
    expect(s.match.deck).toEqual({ player: [], opponent: [] });
    const denied = await roomService.command(matchId, a, randomUUID(), live(s, 'fifty-fifty'));
    expect(denied.result.ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, s.match.mcq!.startedAt - Date.now() + 50));
    const answer = await roomService.command(matchId, a, randomUUID(), { type: 'answer', key: s.match.mcq!.key, index: 0 });
    expect(answer.result.ok).toBe(true);
    expect(await db.sql`SELECT 1 FROM zone_item_spends WHERE match_id = ${matchId}`).toHaveLength(0);
  });
});

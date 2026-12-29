import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   ROOM_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 * HQ puts a new list of footballers in while people play Football Treble: a game that was dealt keeps its own list to
 * the end, the room's next game has the new one. Invented content only.
 */
const url = process.env.ROOM_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
db.sql = (url ? postgres(url, { max: 4, onnotice: () => undefined }) : (() => ({}))) as never;
const { roomService } = await import('../../src/modules/room/room.service.js');
const { trebleMen } = await import('../../src/modules/harness/harness.treble-men.js');
const { ROOM_LOCALES } = await import('../../src/modules/room/room.types.js');
const { botMove } = await import('../../src/modules/room/games/football-treble/engine/board.bots.js');
const { indexPack } = await import('../../src/modules/room/games/football-treble/engine/board.rules.js');

const SLUG = 'it-treble-new-list';
const LEAGUES = ['ENG', 'ESP', 'ITA', 'GER', 'FRA', 'BRA', 'ARG', 'SAU', 'LEG'];
const every = (s: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, `${s} ${l}`]));
const old = {
  leagues: LEAGUES.map((id) => ({ id, name: every(`League ${id}`), short: id })),
  players: LEAGUES.flatMap((league) => Array.from({ length: 6 }, (_, i) => ({ id: `${league}-${i}`, name: `Vento ${league} ${i}`, club: `Mossford ${league} ${i % 3}`, league, points: 10 - i }))),
};
/** One man of every league but one goes, so any square a player lands on would show it. */
const GONE = LEAGUES.filter((l) => l !== 'LEG').map((l) => `${l}-0`);
const next = { ...old, players: old.players.map((p) => (GONE.includes(p.id) ? { ...p, name: `Quarn ${p.league}`, club: `Grana ${p.league}` } : p)) };
const changes = GONE.map((id) => ({ id, was: old.players.find((p) => p.id === id)!.name, why: 'He joined Velmar' }));

describe.skipIf(!url)('Football Treble gets a new list while a game is on', { timeout: 120_000 }, () => {
  const paused: string[] = [];
  const clean = async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'football_treble'`;
    await db.sql`DELETE FROM questions WHERE category_id IN (SELECT id FROM categories WHERE slug = ${SLUG})`;
    await db.sql`DELETE FROM categories WHERE slug = ${SLUG}`;
  };
  beforeAll(async () => {
    await clean();
    paused.push(...(await db.sql<Array<{ id: string }>>`UPDATE categories SET is_active = false WHERE is_active RETURNING id`).map((r) => r.id));
    const [category] = await db.sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active) VALUES (${SLUG}, ${db.sql.json({ en: 'Invented' })}, true) RETURNING id`;
    const rows = ['easy', 'medium', 'hard'].flatMap((difficulty) => Array.from({ length: 140 }, (_, i) => {
      let id = randomUUID();
      while ('0123'.includes(createHash('md5').update(id).digest('hex')[0]!)) id = randomUUID();
      return { id, difficulty, prompt: every(`Invented ${difficulty} ${i}?`) };
    }));
    await db.sql`INSERT INTO questions ${db.sql(rows.map((r) => ({ id: r.id, category_id: category!.id, type: 'mcq_single', difficulty: r.difficulty, prompt: db.sql.json(r.prompt) as never, status: 'published', visibility: 'public', ranked_eligible: true })))}`;
    const options = Array.from({ length: 4 }, (_, i) => ({ id: `o${i}`, text: every(`Option ${i}`), is_correct: i === 0 }));
    await db.sql`INSERT INTO question_payloads ${db.sql(rows.map((r) => ({ question_id: r.id, payload: db.sql.json({ type: 'mcq_single', options }) as never })))}`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('football_treble', 'roster-2030-01-01', 'easy', 'it-old', ${db.sql.json(old)}, '{roster}')`;
  });
  afterAll(async () => {
    if (!url) return;
    await clean();
    if (paused.length) await db.sql`UPDATE categories SET is_active = true WHERE id = ANY(${paused}::uuid[])`;
    await db.sql.end();
  });

  const user = async () => (await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname, is_guest) VALUES (${randomUUID()}, ${`p-${randomUUID().slice(0, 8)}`}, false) RETURNING id`)[0]!.id;
  const row = async (id: string) => (await db.sql<Array<{ status: string; state: any; phase_token: number }>>`SELECT status, state, phase_token FROM room_matches WHERE id = ${id}`)[0]!;
  const content = async (id: string) => (await db.sql<Array<{ content: { pack: typeof old } }>>`SELECT content FROM room_match_content WHERE match_id = ${id}`)[0]!.content;
  const names = (text: string) => ({ old: /Vento (?!LEG)[A-Z]{3} 0/.test(text), new: /Quarn/.test(text) });
  const room = async () => {
    const ids = [await user(), await user()];
    const [lobby] = await db.sql<Array<{ id: string }>>`INSERT INTO lobbies (mode, host_user_id, status, invite_code, game_mode, room_game) VALUES ('friendly', ${ids[0]!}, 'waiting', ${randomUUID().slice(0, 6).toUpperCase()}, 'room_game', 'football_treble') RETURNING id`;
    for (const id of ids) await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${lobby!.id}, ${id}, true)`;
    return { ids, lobbyId: lobby!.id };
  };
  const start = async (r: { ids: string[]; lobbyId: string }) => (await roomService.createFromLobby({ lobbyId: r.lobbyId, game: 'football_treble', players: r.ids.map((userId) => ({ userId, isGuest: false })) })).matchId;

  /** Plays on as the game's own bot would, through the real commands, and gives back all a player was sent. */
  const play = async (matchId: string, ids: string[], done: (state: any, steps: number) => boolean) => {
    const idx = indexPack((await content(matchId)).pack as never);
    let sent = '';
    for (let step = 0; step < 4_000; step += 1) {
      const { state, status, phase_token: token } = await row(matchId);
      if (status === 'completed' || done(state, step)) return { sent, state, status };
      let moved = false;
      for (let seat = 0; seat < ids.length && !moved; seat += 1) {
        const move = botMove(state.game, idx, seat, 0.9, Math.random, 'smart');
        if (!move) continue;
        const r = await roomService.command(matchId, ids[seat]!, randomUUID(), { ...move, window: state.game.window }).catch(() => null);
        moved = !!r && (await row(matchId)).phase_token !== token;
      }
      if (step % 5 === 0) sent += JSON.stringify(await roomService.snapshot(matchId, ids[0]!));
      if (moved) continue;
      await db.sql`UPDATE room_matches SET phase_deadline_at = clock_timestamp() - interval '10 milliseconds', 
        state = jsonb_set(jsonb_set(state, '{deadline}', to_jsonb(t.ms)), '{game,deadline}', to_jsonb(t.ms))
        FROM (SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint - 10 AS ms) t WHERE id = ${matchId}`;
      await roomService.expire(matchId, token);
    }
    throw new Error('the game never ended');
  };

  it('the game that is on keeps its list to the end, the room’s next one has the new list', async () => {
    const r = await room();
    const first = await start(r);
    for (const id of r.ids) await roomService.ready(first, id, 'en', ['football_treble']);
    await play(first, r.ids, (_, steps) => steps >= 12);
    const waiting = await room();
    const dealt = await start(waiting); // its players still load when the list changes

    const answer = await trebleMen.receive({ day: '2030-01-02', ...next, changes });
    expect(answer.result).toBe('waits');
    await trebleMen.put(answer.list!);
    expect((await trebleMen.forMaker()).now!.players.find((p) => p.id === 'ENG-0')!.name).toBe('Quarn ENG');

    expect((await content(first)).pack.players).toEqual(old.players);
    expect((await content(dealt)).pack.players).toEqual(old.players);
    const end = await play(first, r.ids, () => false);
    expect(end.status).toBe('completed');
    expect(names(end.sent)).toEqual({ old: true, new: false });
    // Men were really bought from it.
    const bought = end.state.game.seats.flatMap((s: { owned: string[] }) => s.owned);
    expect(bought.length).toBeGreaterThan(0);

    await db.sql`UPDATE lobbies SET status = 'waiting' WHERE id = ${r.lobbyId}`;
    await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) SELECT ${r.lobbyId}, u, true FROM unnest(${r.ids}::uuid[]) u ON CONFLICT (lobby_id, user_id) DO UPDATE SET is_ready = true`;
    const second = await start(r);
    expect((await content(second)).pack.players).toEqual(next.players);
    expect((await content(first)).pack.players).toEqual(old.players);
  });
});

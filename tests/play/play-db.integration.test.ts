import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL: a schema clone with the daily run tables and 20261205150000 applied, e.g.
 *   PLAY_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 * Users and runs are invented and removed afterwards.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PLAY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://skipped@127.0.0.1:1/skipped', { max: 6, onnotice: () => undefined });

const { playService } = await import('../../src/modules/play/play.service.js');
const { config } = await import('../../src/core/config.js');
const { PLAY_GAME_SLUGS, MAX_FAVOURITES } = await import('../../src/modules/play/play.games.js');
const { releaseDay, addDays, dayEndsAt } = await import('../../src/modules/daily/daily.calendar.js');

describe.skipIf(!url)('Play favourites and done-today on real Postgres', () => {
  const users: string[] = [];
  afterAll(async () => {
    if (users.length) await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await db.sql?.end();
  });
  const user = async () => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname) VALUES (${randomUUID()}, ${`p7-${randomUUID().slice(0, 8)}`}) RETURNING id`;
    users.push(row.id);
    return row.id;
  };
  const stored = async (id: string) =>
    (await db.sql<Array<{ game: string; position: number }>>`SELECT game, position FROM user_favourite_games WHERE user_id = ${id} ORDER BY position`)
      .map((row) => `${row.position}:${row.game}`);

  describe('favourites', () => {
    it('is empty and never saved before the first save', async () => {
      expect(await playService.favourites(await user())).toEqual({ games: [], updatedAt: null });
    });

    it('a save replaces the whole list, in order; an emptied list keeps its save time', async () => {
      const me = await user();
      const first = await playService.saveFavourites(me, ['minuto', 'pistas', 'match']);
      expect(first.games).toEqual(['minuto', 'pistas', 'match']);
      expect(await stored(me)).toEqual(['0:minuto', '1:pistas', '2:match']);

      const second = await playService.saveFavourites(me, ['match', 'tenable']);
      expect(await stored(me)).toEqual(['0:match', '1:tenable']);
      expect(Date.parse(second.updatedAt!)).toBeGreaterThanOrEqual(Date.parse(first.updatedAt!));
      expect(await playService.favourites(me)).toEqual(second);

      const emptied = await playService.saveFavourites(me, []);
      expect(await playService.favourites(me)).toEqual({ games: [], updatedAt: emptied.updatedAt });
      expect(emptied.updatedAt).not.toBeNull();
    });

    it('a one-time import lands only while the account never saved a list (an emptied list counts as saved)', async () => {
      const fresh = await user();
      expect((await playService.saveFavourites(fresh, ['minuto', 'pistas'], { onlyIfNew: true })).games).toEqual(['minuto', 'pistas']);
      await expect(playService.saveFavourites(fresh, ['tenable'], { onlyIfNew: true })).rejects.toMatchObject({ statusCode: 409 });
      expect((await playService.favourites(fresh)).games).toEqual(['minuto', 'pistas']);

      const emptied = await user();
      await playService.saveFavourites(emptied, []);
      await expect(playService.saveFavourites(emptied, ['tenable'], { onlyIfNew: true })).rejects.toMatchObject({ statusCode: 409 });
      expect(await stored(emptied)).toEqual([]);
    });

    it('every allowed game key round-trips through the database (mixed case included)', async () => {
      const all = [...PLAY_GAME_SLUGS].filter((game) => game !== 'football-chess');
      expect(all).toContain('daily-moneyDrop');
      for (let start = 0; start < all.length; start += MAX_FAVOURITES) {
        const me = await user();
        const chunk = all.slice(start, start + MAX_FAVOURITES);
        await playService.saveFavourites(me, chunk);
        expect((await playService.favourites(me)).games).toEqual(chunk);
      }
    });

    it("never touches another member's list", async () => {
      const me = await user();
      const other = await user();
      await playService.saveFavourites(other, ['buscaminas', 'tenable']);
      await playService.saveFavourites(me, ['minuto']);
      await playService.saveFavourites(me, []);
      expect(await stored(other)).toEqual(['0:buscaminas', '1:tenable']);
    });

    it('a game taken off the page stays stored but is not handed back', async () => {
      const me = await user();
      await playService.saveFavourites(me, ['minuto']);
      await db.sql`INSERT INTO user_favourite_games (user_id, game, position) VALUES (${me}, 'retired-game', 1)`;
      expect((await playService.favourites(me)).games).toEqual(['minuto']);
    });

    it('a hidden game (Football Chess) is not handed back, and saving the list without it keeps the stored pin', async () => {
      const me = await user();
      config.SEASON3_FOOTBALL_CHESS_ENABLED = true;
      try {
        await playService.saveFavourites(me, ['football-chess', 'minuto', 'pistas']);
        config.SEASON3_FOOTBALL_CHESS_ENABLED = false;
        expect((await playService.favourites(me)).games).toEqual(['minuto', 'pistas']);
        expect(await stored(me)).toEqual(['0:football-chess', '1:minuto', '2:pistas']);

        expect((await playService.saveFavourites(me, ['pistas'])).games).toEqual(['pistas']);
        expect((await playService.favourites(me)).games).toEqual(['pistas']);
        expect(await stored(me)).toEqual(['0:pistas', '1:football-chess']);

        config.SEASON3_FOOTBALL_CHESS_ENABLED = true;
        expect((await playService.favourites(me)).games).toEqual(['pistas', 'football-chess']);
        await playService.saveFavourites(me, ['pistas']);
        expect(await stored(me)).toEqual(['0:pistas']);
      } finally {
        config.SEASON3_FOOTBALL_CHESS_ENABLED = false;
      }
    });

    it('the database refuses a 31st position and a malformed slug', async () => {
      const me = await user();
      await playService.saveFavourites(me, []);
      await expect(db.sql`INSERT INTO user_favourite_games (user_id, game, position) VALUES (${me}, 'minuto', 30)`).rejects.toThrow();
      await expect(db.sql`INSERT INTO user_favourite_games (user_id, game, position) VALUES (${me}, 'Bad Slug', 0)`).rejects.toThrow();
    });

    it('concurrent saves queue: the last one wins whole, never a mix or a duplicate', async () => {
      const me = await user();
      const lists = [['minuto', 'pistas'], ['tenable'], ['match', 'auction', 'buscaminas'], [], ['name-chain', 'minuto']];
      const results = await Promise.all(lists.map((games) => playService.saveFavourites(me, games)));
      const now = await playService.favourites(me);
      // Two saves can share a millisecond, so "the last" is whichever save reported the stored timestamp and list.
      const newest = Math.max(...results.map((r) => Date.parse(r.updatedAt!)));
      expect(Date.parse(now.updatedAt!)).toBe(newest);
      expect(results.some((r) => r.updatedAt === now.updatedAt && JSON.stringify(r.games) === JSON.stringify(now.games))).toBe(true);
      expect(new Set(now.games).size).toBe(now.games.length);
    });
  });

  describe('done today', () => {
    async function run(table: 'minuto_runs' | 'pistas_runs' | 'draft_runs_budget', userId: string, day: string, done: boolean) {
      const stat = table === 'minuto_runs' ? 'exact' : table === 'pistas_runs' ? 'solved' : 'record';
      await db.sql`
        INSERT INTO ${db.sql(table)} (user_id, day, content_version, state, closes_at, done, completed_at, score, ${db.sql(stat)})
        VALUES (${userId}, ${day}, 1, ${db.sql.json({})}, ${dayEndsAt(day)}, ${done}, ${done ? new Date() : null}, ${done ? 5 : null}, ${done ? 1 : null})`;
    }

    it("lists only today's finished runs of the caller, by card slug", async () => {
      const now = new Date();
      const today = releaseDay(now);
      const me = await user();
      const other = await user();
      await run('minuto_runs', me, today, true);
      await run('pistas_runs', me, today, false);
      await run('draft_runs_budget', me, addDays(today, -1), true);
      await run('pistas_runs', other, today, true);
      await run('draft_runs_budget', other, today, true);

      expect(await playService.doneToday(me, now)).toEqual({ day: today, games: ['minuto'] });
      expect(await playService.doneToday(other, now)).toEqual({ day: today, games: ['football-draft', 'pistas'] });
    });

    it("follows the Buenos Aires day: a run done just before its midnight is yesterday's once the day turns", async () => {
      const me = await user();
      const day = '2026-11-20';
      await run('minuto_runs', me, day, true);
      const end = dayEndsAt(day);
      expect(await playService.doneToday(me, new Date(end.getTime() - 1_000))).toEqual({ day, games: ['minuto'] });
      expect(await playService.doneToday(me, new Date(end.getTime() + 1_000))).toEqual({ day: addDays(day, 1), games: [] });
    });

    it('is empty for a member with no runs', async () => {
      expect((await playService.doneToday(await user())).games).toEqual([]);
    });
  });
});

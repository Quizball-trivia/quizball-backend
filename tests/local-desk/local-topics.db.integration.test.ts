import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { throwaway } from './desk-line.js';

const TEST_DB = process.env.LOCAL_TOPICS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

(TEST_DB ? describe : describe.skip)('Kick Off categories of one country, on Postgres', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let z: typeof import('../../src/modules/room/games/zone-match/zone-match.categories.js');
  let repo: typeof import('../../src/modules/room/room.repo.js').roomRepo;
  let mix: typeof import('../../src/modules/markets/index.js').marketMixService;
  const everybody = Array.from({ length: 13 }, () => randomUUID());
  const [home, shut] = [randomUUID(), randomUUID()];
  const category = async (id: string, over: Record<string, unknown> = {}) => {
    await sql`INSERT INTO categories ${sql({ id, slug: `tarn-${id.slice(0, 8)}`, name: sql.json({ en: `Tarn ${id.slice(0, 4)}` }), is_active: true, market: null, market_only: false, ...over } as never)}`;
    for (const [tag, n] of [['mcq', 30], ['stat', 12]] as const) {
      await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled)
        SELECT 'zone_match', ${id} || ${tag} || i, (ARRAY['easy', 'medium', 'hard'])[1 + i % 3], ${id} || ${tag} || i, ${tag === 'mcq'
          ? sql`jsonb_build_object('category', jsonb_build_object('id', ${id}::text, 'name', '{"en": "Tarn"}'::jsonb, 'imageUrl', null, 'icon', null), 'prompt', jsonb_build_object('en', ${id}::text || ' made up ' || i), 'options', '[{"en":"a"},{"en":"b"},{"en":"c"},{"en":"d"}]'::jsonb, 'correctIndex', 0)`
          : sql`jsonb_build_object('category', jsonb_build_object('id', ${id}::text), 'prompt', jsonb_build_object('en', ${id}::text || ' how many ' || i), 'value', i, 'kind', 'invented', 'source', 'Invented data', 'unit', '{"en": "units"}'::jsonb, 'precision', 0)`}, ARRAY[${tag}]::text[], true
          FROM generate_series(1, ${n}) i`;
    }
  };
  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    z = await import('../../src/modules/room/games/zone-match/zone-match.categories.js');
    ({ roomRepo: repo } = await import('../../src/modules/room/room.repo.js'));
    ({ marketMixService: mix } = await import('../../src/modules/markets/index.js'));
    for (const id of everybody) await category(id);
    await category(home, { market: 'tr', market_only: true });
    await category(shut, { market: 'tr', market_only: true, is_active: false });
    // A home market that everybody may play is for everybody, as before.
    await sql`UPDATE categories SET market = 'ge' WHERE id = ${everybody[0]!}`;
  }, 60_000);
  afterAll(async () => (await import('../../src/db/index.js')).disconnectDb());

  it('stand apart in the catalog, and the ways without it know none of them', async () => {
    const c = await z.zoneCategoryCatalog.get();
    expect(c.own!.map((x) => [x.id, x.market])).toEqual([[home, 'tr']]);
    expect(new Set(c.dealable)).toEqual(new Set(everybody));
    expect(new Set(c.categories.map((x) => x.id))).toEqual(new Set(everybody));
    expect(new Set(await z.zoneDealableIdsDirect())).toEqual(new Set(everybody));
    const drawn = await repo.pickPool('zone_match', [], { easy: 500, medium: 500, hard: 500 }, 'mcq');
    expect(new Set(drawn.map((r) => (r.payload as { category: { id: string } }).category.id))).toEqual(new Set(everybody));
    expect(await repo.pickPool('zone_match', [], { easy: 500, medium: 500, hard: 500 }, 'mcq', null, [home], 'pool', false, 'tr')).toHaveLength(30);
    // Named, but not for them, or not on: the draw itself gives none.
    for (const [id, market] of [[home, null], [home, 'ge'], [shut, 'tr']] as const) expect(await repo.pickPool('zone_match', [], { easy: 500, medium: 500, hard: 500 }, 'mcq', null, [id!], 'pool', false, market)).toHaveLength(0);
  });

  const player = async (country: string | null, guest = false) => { const id = randomUUID(); await sql`INSERT INTO users (id, email, nickname, role, country, is_guest) VALUES (${id}, ${`${id}@example.invalid`}, ${id.slice(0, 12)}, 'user', ${country}, ${guest})`; return { userId: id, isGuest: guest }; };

  describe('however a match starts, it is dealt in one place (roomService.createFromLobby), anew and for who is in it', () => {
    /** The categories of the match these people get, from a room of friends. */
    const start = async (people: Array<{ userId: string; isGuest: boolean; isBot?: boolean }>) => {
      const { roomService } = await import('../../src/modules/room/room.service.js');
      const humans = people.filter((p) => !p.isBot);
      const [lobby] = await sql<Array<{ id: string }>>`INSERT INTO lobbies (mode, host_user_id, status, invite_code, game_mode, room_game) VALUES ('friendly', ${humans[0]!.userId}, 'waiting', ${randomUUID().slice(0, 6).toUpperCase()}, 'room_game', 'zone_match') RETURNING id`;
      for (const p of humans) await sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${lobby!.id}, ${p.userId}, true)`;
      const { matchId } = await roomService.createFromLobby({ lobbyId: lobby!.id, game: 'zone_match', players: people });
      const [row] = await sql<Array<{ content: { categories: Array<{ id: string }> } }>>`SELECT content FROM room_match_content WHERE match_id = ${matchId}`;
      await sql`UPDATE room_matches SET status = 'cancelled', ended_at = now(), result = '{"reason": "test", "standings": []}' WHERE id = ${matchId}`;
      await sql`UPDATE room_seats SET active = false WHERE match_id = ${matchId}`;
      return { matchId, has: row!.content.categories.some((c) => c.id === home) };
    };
    // Turned up as far as HQ can, so that it comes whenever it may.
    beforeAll(async () => {
      await sql`INSERT INTO market_mix (market, game, scope, key, level, set_by) SELECT 'tr', 'zone_match', 'category', k, CASE WHEN k = ${home} THEN 'most' ELSE 'less' END, 'x' FROM unnest(${sql.array([home!, ...everybody])}::text[]) AS k`;
      mix.forget();
    });
    afterAll(async () => { await sql`DELETE FROM market_mix WHERE set_by = 'x'`; mix.forget(); });

    it('friends of one country have it; when the next match has somebody else in it, that one does not', async () => {
      const [a, b, abroad, guest] = [await player('TR'), await player('TR'), await player('GE'), await player('TR', true)];
      expect((await start([a!, b!])).has).toBe(true);
      for (const other of [abroad!, guest!]) for (let i = 0; i < 3; i += 1) expect((await start([a!, other])).has).toBe(false);
      expect((await start([a!, b!])).has).toBe(true);
    });

    it('HQ makes a public one a country\'s own: from that moment no mixed match has it, whatever a server remembers, and the country\'s own have it', async () => {
      const { harnessService } = await import('../../src/modules/harness/harness.service.js');
      const { onZoneCategoriesChanged } = z;
      const topic = everybody[1]!;
      const [a, b, abroad] = [await player('TR'), await player('TR'), await player('GE')];
      const has = async (people: Array<{ userId: string; isGuest: boolean }>) => (await sql<Array<{ yes: boolean }>>`SELECT content -> 'categories' @> ${sql.json([{ id: topic }])} AS yes FROM room_match_content WHERE match_id = ${(await start(people)).matchId}`)[0]!.yes;
      await sql`UPDATE market_mix SET level = 'most' WHERE set_by = 'x' AND key = ${topic}`; mix.forget();
      await z.zoneCategoryCatalog.get();
      // Straight in the table: no server hears of it.
      await sql`UPDATE categories SET market = 'tr', market_only = true WHERE id = ${topic}`;
      expect((await z.zoneCategoryCatalog.get()).dealable).toContain(topic);
      for (let i = 0; i < 3; i += 1) expect(await has([a!, abroad!])).toBe(false);
      await sql`UPDATE categories SET market = NULL, market_only = false WHERE id = ${topic}`;
      // And as HQ does it.
      let told = 0;
      onZoneCategoriesChanged(() => { told += 1; });
      const [admin] = await sql<Array<{ id: string }>>`INSERT INTO users (id, email, nickname, role) VALUES (${randomUUID()}, 'hq@example.invalid', 'hq-tarn', 'admin') RETURNING id`;
      await harnessService.setSteering(topic, { market: 'tr', marketOnly: true } as never, admin!.id);
      onZoneCategoriesChanged(() => undefined);
      expect(told).toBe(1);
      expect((await z.zoneCategoryCatalog.get()).own!.map((c) => c.id)).toContain(topic);
      expect(await has([a!, b!])).toBe(true);
      expect(await has([a!, abroad!])).toBe(false);
      await sql`UPDATE categories SET market = NULL, market_only = false WHERE id = ${topic}`;
      z.zoneCategoryCatalog.forget();
    });

    it('alone against the computer it goes by the one person, whatever country the computer player has', async () => {
      const [a, abroad, bot] = [await player('TR'), await player('GE'), await player('TR')];
      expect((await start([a!, { ...bot!, isBot: true }])).has).toBe(true);
      for (let i = 0; i < 3; i += 1) expect((await start([abroad!, { ...bot!, isBot: true }])).has).toBe(false);
    });
  });

  it('whose people are all from one country is asked of the players\' own rows', async () => {
    const [a, b, abroad, unknown] = (await Promise.all(['TR', 'TR', 'GE', null].map((c) => player(c)))).map((p) => p.userId);
    const shared = async (ids: string[], asked = true) => (await mix.forMatch('zone_match', ids, { shared: asked })).shared;
    expect(await shared([a!, b!])).toBe('tr');
    expect(await shared([a!])).toBe('tr');
    for (const others of [[a!, abroad!], [a!, unknown!], [a!, randomUUID()], []]) expect(await shared(others)).toBeNull();
    // Not wanted and no level set: nobody is looked up.
    expect(await shared([a!, b!], false)).toBeNull();
  });
});

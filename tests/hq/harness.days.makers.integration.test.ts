import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { askedClaims, COUNTRIES, honoursOf, inventedPlaces, landsOf, linkTexts, managersOf, mateListOf, neverPlayedFor, RELEASE, storeCareers, storeUniverse, text, universe, uuid, word } from './daily-makers.fixtures.js';

/**
 * Opt-in, real PostgreSQL with every migration applied, filled with invented football:
 *   DAILY_MAKERS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { daysBeingRead, daysWithWeak, judgedDay, judgeSays, nextStep, turnedDown } = await import('../../src/modules/harness/harness.days.judge.js');
const { bringSpares } = await import('../../src/modules/harness/harness.days.spare.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { DATO_FALSO } = await import('../../src/modules/harness/harness.days.oddone.js');
const { CONEXIONES } = await import('../../src/modules/harness/harness.days.connections.js');
const { BUSCAMINAS } = await import('../../src/modules/harness/harness.days.mines.js');
const { TOP_TEN } = await import('../../src/modules/harness/harness.days.top10.js');
const { tenableListSchema } = await import('../../src/modules/tenable/tenable.content.js');
const { SHARED_PLAYER } = await import('../../src/modules/harness/harness.days.pairs.js');
const { judgeDays, loadDays, planDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { dayBoardSchema } = await import('../../src/modules/conexiones/conexiones.rules.js');
const { ledgerRows, refuseOverlap } = await import('../../src/modules/conexiones/conexiones.seed.js');
const { dayCardsSchema } = await import('../../src/modules/dato-falso/dato-falso.rules.js');
const { sharedPlayerPackSchema } = await import('../../src/modules/room/games/shared-player/shared-player.engine.js');

const { checkLists, entityList, forgetLists, noteLists, playersList } = await import('../../src/modules/harness/harness.lists.js');

const NOW = new Date('2027-03-01T15:00:00Z');
const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

/** A stored day goes where there is none, and what the game keeps beside it goes along. */
const goesWithItsLedger = async (game: 'conexiones' | 'dato-falso', maker: typeof CONEXIONES, ledger: string) => {
  await switchTo(`days.${game}.judge`, false);
  expect(await drawnDays.build(game, 'test', NOW)).toEqual(['2027-03-01', '2027-03-02', '2027-03-03']);
  const lines = async (day: string) => (await db.sql.unsafe<Array<{ l: string }>>(`SELECT (to_jsonb(x) - 'day')::text AS l FROM ${ledger} x WHERE side = 'daily' AND day = $1::date ORDER BY 1`, [day])).map((x) => x.l);
  for (const t of [maker.table, ledger]) await db.sql.unsafe(`DELETE FROM ${t} WHERE day = '2027-03-02'`);
  for (const t of [maker.table, ledger]) await db.sql.unsafe(`UPDATE ${t} SET day = '2027-03-12' WHERE day = '2027-03-03'`);
  // A footballer of the spare day stands two days beside the empty one: it does not come. Without him it does.
  const col = game === 'conexiones' ? 'conexiones_ledger' : 'dato_falso_ledger';
  const [him] = await db.sql.unsafe<Array<{ id: string; name: string }>>(`SELECT player_id AS id, player_name AS name FROM ${col} WHERE side = 'daily' AND day = '2027-03-12' LIMIT 1`);
  const bring = () => db.sql.begin((tx) => bringSpares(tx as never, game, maker, ['2027-03-02'], '2027-03-01', async () => new Set()));
  const [other] = await db.sql.unsafe<Array<{ id: string; name: string }>>(`SELECT player_id AS id, player_name AS name FROM ${col} WHERE side = 'daily' AND day = '2027-03-01' LIMIT 1`);
  await db.sql.unsafe(`UPDATE ${col} SET player_name = $1 WHERE side = 'daily' AND day = '2027-03-01' AND player_id = $2`, [him!.name, other!.id]);
  expect(await bring()).toEqual([]);
  await db.sql.unsafe(`UPDATE ${col} SET player_name = $1 WHERE side = 'daily' AND day = '2027-03-01' AND player_id = $2`, [other!.name, other!.id]);
  // From 28 March to 14 April is rest enough for a footballer, but not with the same kind of card, or under the same link: nearer than the game's least rest for it is a repeat.
  const bad = async () => (await maker.unfit!(db.sql as never, '2027-03-01'))('2027-03-12', '2027-03-28');
  const good = await bad();
  const put = (day: string) => (game === 'conexiones'
    ? db.sql`INSERT INTO conexiones_ledger (side, board_id, group_id, link_key, player_id, player_name, day) SELECT side, 'zorq', group_id, link_key, player_id, player_name, ${day}::date FROM conexiones_ledger WHERE side = 'daily' AND day = '2027-03-12'`
    : db.sql`INSERT INTO dato_falso_days (day, number, content_version, cards) SELECT ${day}::date, 999, 999, cards FROM dato_falso_days WHERE day = '2027-03-12'`);
  await put('2027-04-14');
  expect([good < 1_000, (await bad()) >= 1_000]).toEqual([true, true]);
  await (game === 'conexiones' ? db.sql`DELETE FROM conexiones_ledger WHERE board_id = 'zorq'` : db.sql`DELETE FROM dato_falso_days WHERE number = 999`);
  const kept = await lines('2027-03-12');
  expect(kept.length).toBeGreaterThan(0);
  expect(await bring()).toEqual([{ day: '2027-03-02', from: '2027-03-12' }]);
  expect([await lines('2027-03-02'), await lines('2027-03-12')]).toEqual([kept, []]);
  expect((await db.sql.unsafe<Array<{ day: string }>>(`SELECT day::text AS day FROM ${maker.table} ORDER BY day`)).map((x) => x.day)).toEqual(['2027-03-01', '2027-03-02']);
};

describe.skipIf(!url)('daily makers on real Postgres', { timeout: 60_000 }, () => {
  const u = universe(40, 900);
  let switches: Array<{ key: string; value: unknown }> = [];
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    switches = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%'`;
    await storeUniverse(db.sql, u);
    await storeCareers(db.sql, u, []);
    // What the judge does is tried on its own below.
    for (const game of ['shared-player', 'dato-falso', 'conexiones', 'buscaminas', 'tenable']) await switchTo(`days.${game}.judge`, false);
  });
  afterAll(async () => {
    if (!db.sql) return;
    for (const s of switches) await switchTo(s.key, s.value);
    await db.sql.end();
  });

  /** What the check of stored days says of these, today's facts being what they are now. */
  const held = (maker: { wrongNow?: unknown }, rows: unknown) => (maker as Required<typeof DATO_FALSO>).wrongNow(db.sql as never, rows as never, '2027-03-01');
  const wrongIn = async (maker: { wrongNow?: unknown }, rows: unknown) => [...(await held(maker, rows)).wrong].map(([day, what]) => [day, [...what]] as const);

  describe('Played for Both', () => {
    // Every club has been shown once, in one stored day and the rooms; a reviewed list knows one footballer the answer set does not.
    const pair = (i: number, extra: string[] = []) => {
      const side = (c: (typeof u.clubs)[number]) => ({ key: c.key, label: text(c.name), crest: `club:${c.name}` });
      const [a, b] = [u.clubs[i * 2]!, u.clubs[i * 2 + 1]!];
      return { id: `invented-${i}`, release: RELEASE, a: side(a), b: side(b), accepted: [...u.players.slice(0, 3).map((p) => p.id), ...extra], examples: 3 };
    };
    beforeEach(async () => {
      await db.sql`DELETE FROM shared_player_days`;
      await db.sql`DELETE FROM room_pool WHERE game = 'shared_player'`;
      await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES ('2027-03-02', 148, 1, ${db.sql.json({ release: RELEASE, pairs: Array.from({ length: 10 }, (_, i) => pair(i)) } as never)})`;
      for (let i = 10; i < 20; i += 1) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', ${`r${i}`}, 'easy', ${`fp-${i}`}, ${db.sql.json(pair(i) as never)})`;
      await switchTo('days.shared-player.ahead', 12);
      await switchTo('days.shared-player.store', true);
    });

    it('stores nothing while its switch is off', async () => {
      await switchTo('days.shared-player.store', false);
      expect(await drawnDays.build('shared-player', 'test', NOW)).toEqual([]);
      expect(await db.sql`SELECT count(*)::int AS n FROM shared_player_days`).toMatchObject([{ n: 1 }]);
    });

    it('fills the missing days, ten a round, and leaves the stored one alone', async () => {
      const first = await drawnDays.build('shared-player', 'test', NOW);
      expect(first).toHaveLength(10);
      expect(first).not.toContain('2027-03-02');
      expect(await drawnDays.build('shared-player', 'test', NOW)).toEqual(['2027-03-12', '2027-03-13']);
      expect(await drawnDays.build('shared-player', 'test', NOW)).toEqual([]);
      const rows = await db.sql<Array<{ day: string; number: number; pairs: unknown; v: string }>>`SELECT day::text AS day, number, pairs, content_version::text AS v FROM shared_player_days ORDER BY day`;
      expect(rows).toHaveLength(13);
      expect(rows[1]).toMatchObject({ day: '2027-03-02', v: '1' });
      expect(rows[2]!.number).toBe(rows[0]!.number + 2);
      const keys = rows.flatMap((r) => sharedPlayerPackSchema.parse(r.pairs).pairs.map((p) => [p.a.key, p.b.key].sort().join('|')));
      expect(new Set(keys).size).toBe(130);
    });

    describe('a newer list of footballers', () => {
      const NEWER = '2025-01-01-invented'; // a lower id: the date it came decides, not its name
      const LANGS3 = ['ru', 'el', 'ar'] as const;
      let named: string[][] = [];
      /** Half an hour after the lists and names were seen as they are now. */
      const settle = async () => { await noteLists(new Date()); vi.setSystemTime(Date.now() + 31 * 60_000); };
      beforeEach(async () => {
        forgetLists();
        await db.sql`DELETE FROM harness.policies WHERE key = 'since.lists'`;
        vi.useFakeTimers({ toFake: ['Date'] });
        named = await Promise.all(LANGS3.map(async (l) => (await db.sql<Array<{ version: string }>>`SELECT version FROM ${db.sql(`wordgame_${l}_versions`)} WHERE active`).map((r) => r.version)));
        for (const l of LANGS3) await db.sql`UPDATE ${db.sql(`wordgame_${l}_versions`)} SET active = false WHERE active`;
        await db.sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players, created_at) VALUES (${NEWER}, 'invented-newer', 1, ${u.players.length}, now() + interval '1 minute')`;
        await db.sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) SELECT ${NEWER}, pid, name, game_name, fame, aliases FROM wordgame_players WHERE release_id = ${RELEASE}`;
      });
      afterEach(async () => {
        vi.useRealTimers();
        forgetLists();
        await db.sql`DELETE FROM wordgame_players WHERE release_id = ${NEWER}`;
        await db.sql`DELETE FROM wordgame_releases WHERE id = ${NEWER}`;
        for (const [i, l] of LANGS3.entries()) {
          await db.sql`DELETE FROM ${db.sql(`wordgame_${l}_names`)} WHERE version = 'invented-names'`;
          await db.sql`DELETE FROM ${db.sql(`wordgame_${l}_versions`)} WHERE version = 'invented-names'`;
          await db.sql`DELETE FROM ${db.sql(`tenable_${l}_releases`)} WHERE release_id = ${NEWER}`;
          if (named[i]!.length) await db.sql`UPDATE ${db.sql(`wordgame_${l}_versions`)} SET active = true WHERE version = ANY(${named[i]!})`;
        }
      });
      const name = async (l: (typeof LANGS3)[number]) => {
        await db.sql`INSERT INTO ${db.sql(`wordgame_${l}_versions`)} (version, fingerprint, players) VALUES ('invented-names', 'invented-names', ${u.players.length})`;
        await db.sql`INSERT INTO ${db.sql(`wordgame_${l}_names`)} ${db.sql(u.players.map((m) => ({ version: 'invented-names', pid: m.id, [`name_${l}`]: m.name, [`game_name_${l}`]: m.name, fame: m.fame })))}`;
        if (l === 'ar') await db.sql`UPDATE wordgame_ar_versions SET sealed = true WHERE version = 'invented-names'`;
        await db.sql`UPDATE ${db.sql(`wordgame_${l}_versions`)} SET active = true WHERE version = 'invented-names'`;
      };
      const lists = async () => (await db.sql<Array<{ day: string; release: string }>>`SELECT day::text AS day, pairs ->> 'release' AS release FROM shared_player_days ORDER BY day`).map((r) => [r.day, r.release]);

      it('makes the new days once its names are there; the stored day stays, and the check sees it', async () => {
        await switchTo('days.shared-player.ahead', 2);
        await name('ru');
        await name('el');
        await settle();
        // Two of three alphabets: not finished.
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
        expect((await checkLists('2027-03-01')).unfinished?.id).toBe(NEWER);
        await name('ar');
        // The number is right and one man has no name: still not.
        await db.sql`UPDATE wordgame_ar_names SET pid = 'somebody-else' WHERE version = 'invented-names' AND pid = ${u.players[0]!.id}`;
        await settle();
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
        await db.sql`UPDATE wordgame_ar_names SET pid = ${u.players[0]!.id} WHERE version = 'invented-names' AND pid = 'somebody-else'`;
        // Counted a moment ago, and the servers need time to read the names: not yet.
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
        await settle();
        expect(await drawnDays.build('shared-player', 'test', NOW)).toEqual(['2027-03-01', '2027-03-03']);
        expect(await lists()).toEqual([['2027-03-01', NEWER], ['2027-03-02', RELEASE], ['2027-03-03', NEWER]]);
        // A server that has just started, and another list came in a moment ago: it goes on with the one in use, not with the one whose name is higher.
        forgetLists();
        await db.sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players, created_at) VALUES ('2025-02-01-invented', 'invented-third', 1, 5, now() + interval '2 minutes')`;
        await switchTo('days.shared-player.ahead', 3);
        try { expect(await drawnDays.build('shared-player', 'test', NOW)).toEqual(['2027-03-04']); } finally { await db.sql`DELETE FROM wordgame_releases WHERE id = '2025-02-01-invented'`; }
        expect((await lists()).at(-1)).toEqual(['2027-03-04', NEWER]);
        const check = await checkLists('2027-03-01');
        expect(check.unfinished).toBeNull();
        expect(check.games.find((g) => g.key === 'shared-player')).toMatchObject({ newest: NEWER, days: 1, rooms: 10, wrong: false });
        // Taken back, as the loader does it: the days after that are made with the old one again.
        // Both games have days on it by then, and the loop has been round again.
        await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: NEWER, seed: 1 })})`;
        try {
          await noteLists(new Date());
          const { newestRelease } = await import('../../src/modules/harness/harness.days.facts.js');
          expect(await newestRelease(db.sql)).toBe(NEWER);
          await db.sql`UPDATE wordgame_releases SET created_at = '2020-01-01' WHERE id = ${NEWER}`;
          expect(await playersList(db.sql, NEWER)).toBe(RELEASE);
          await noteLists(new Date());
          expect(await newestRelease(db.sql)).toBe(RELEASE);
        } finally { await db.sql`DELETE FROM name_chain_days`; }
      });

      it('waits half an hour from the moment a list is finished, however long it lay there unfinished', async () => {
        for (const l of LANGS3) await name(l);
        await db.sql`UPDATE wordgame_ar_names SET pid = 'somebody-else' WHERE version = 'invented-names' AND pid = ${u.players[0]!.id}`;
        await settle();
        await db.sql`UPDATE wordgame_ar_names SET pid = ${u.players[0]!.id} WHERE version = 'invented-names' AND pid = 'somebody-else'`;
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
        await noteLists(new Date());
        vi.setSystemTime(Date.now() + 29 * 60_000);
        await noteLists(new Date());
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
        vi.setSystemTime(Date.now() + 2 * 60_000);
        expect(await playersList(db.sql, RELEASE)).toBe(NEWER);
      });

      it('does not go back to an older list because a day was stored with it later', async () => {
        const { newestRelease } = await import('../../src/modules/harness/harness.days.facts.js');
        await db.sql`UPDATE shared_player_days SET pairs = jsonb_set(pairs, '{release}', ${db.sql.json(NEWER)})`;
        await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain, created_at) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: RELEASE, seed: 1 })}, now() + interval '1 hour')`;
        try { expect(await newestRelease(db.sql)).toBe(NEWER); } finally { await db.sql`DELETE FROM name_chain_days`; }
      });

      it('calls no day wrong that was made before the list was finished, however late that was', async () => {
        const wrong = async () => (await checkLists('2027-03-01')).games.find((g) => g.key === 'shared-player');
        const start = Date.now();
        const madeAt = (hours: number) => db.sql`UPDATE shared_player_days SET created_at = ${new Date(start + hours * 3_600_000)}`;
        for (const l of LANGS3) await name(l);
        vi.setSystemTime(start + 48 * 3_600_000);
        await settle();
        await madeAt(40);
        expect(await wrong()).toMatchObject({ newest: NEWER, days: 1, wrong: false });
        await madeAt(48 + 27);
        expect(await wrong()).toMatchObject({ newest: NEWER, days: 1, wrong: true });
      });

      it('never takes the newest list without its names, also with no list in use, and says it', async () => {
        const { newestRelease } = await import('../../src/modules/harness/harness.days.facts.js');
        await settle();
        await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: RELEASE, seed: 1 })})`;
        // In use: it stays on that one. In use by nobody: none, rather than one half of the answers cannot be typed for.
        expect(await newestRelease(db.sql)).toBe(RELEASE);
        expect(await playersList(db.sql, null)).toBeNull();
        expect(await playersList(db.sql, 'gone')).toBeNull();
        expect((await checkLists('2027-03-01')).lacks).toMatchObject({ list: RELEASE, games: expect.arrayContaining(['Played for Both', 'the other word games']) });
        await db.sql`DELETE FROM shared_player_days`;
        await db.sql`DELETE FROM name_chain_days`;
        await expect(newestRelease(db.sql)).rejects.toThrow('No footballer release with all its names');
        expect((await checkLists('2027-03-01')).lacks).toMatchObject({ list: null });
        for (const l of LANGS3) await name(l);
        // No list before is no reason not to wait: a server that has not read the names yet would judge without them.
        await noteLists(new Date());
        expect(await playersList(db.sql, null)).toBeNull();
        vi.setSystemTime(Date.now() + 29 * 60_000);
        expect(await playersList(db.sql, null)).toBeNull();
        // One that starts now knows since when: the time is in the database.
        forgetLists();
        await noteLists(new Date());
        vi.setSystemTime(Date.now() + 2 * 60_000);
        expect(await playersList(db.sql, null)).toBe(NEWER);
        expect((await checkLists('2027-03-01')).lacks).toBeNull();
        // Without a single stored day Played for Both starts with it too.
        const { pairsNow } = await import('../../src/modules/harness/harness.days.pairs.js');
        expect((await pairsNow(db.sql, '2027-03-01')).release).toBe(NEWER);
        // An alphabet that has not as many names as it says: the games would not load it.
        await db.sql`UPDATE wordgame_ru_versions SET players = players + 1 WHERE version = 'invented-names'`;
        forgetLists();
        expect(await playersList(db.sql, null)).toBeNull();
        await db.sql`UPDATE wordgame_ru_versions SET players = players - 1 WHERE version = 'invented-names'`;
        forgetLists();
        // The row says one man more than there are: it is still being loaded.
        await db.sql`UPDATE wordgame_releases SET players = players + 1 WHERE id = ${NEWER}`;
        await db.sql`UPDATE wordgame_releases SET created_at = '2020-01-01' WHERE id = ${RELEASE}`;
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
        await settle();
        expect(await playersList(db.sql, RELEASE)).toBe(RELEASE);
      });

      it('keeps the answers a person looked at for the list before', async () => {
        // Nobody lists him: only the reviewed answers know him.
        const looked = '00000000-0000-4000-8000-000000990003';
        for (const list of [RELEASE, NEWER]) await db.sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) VALUES (${list}, ${looked}, 'Extra 3', 'extra 3', 5, '{}') ON CONFLICT DO NOTHING`;
        await db.sql`UPDATE wordgame_releases SET players = players + 1 WHERE id = ${NEWER}`;
        await db.sql`UPDATE shared_player_days SET pairs = jsonb_set(pairs, '{pairs}', (SELECT jsonb_agg(jsonb_set(p, '{accepted}', (p->'accepted') || ${db.sql.json([looked])})) FROM jsonb_array_elements(pairs->'pairs') p))`;
        await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{accepted}', (payload->'accepted') || ${db.sql.json([looked])}) WHERE game = 'shared_player'`;
        await db.sql`DELETE FROM football_grid_ruled_out_clues`;
        await db.sql`DELETE FROM football_grid_ruled_out`;
        const made = async () => { await db.sql`DELETE FROM shared_player_days WHERE day <> '2027-03-02'`; await drawnDays.build('shared-player', 'test', NOW); return (await db.sql<Array<{ pairs: unknown }>>`SELECT pairs FROM shared_player_days WHERE day <> '2027-03-02'`).flatMap((r) => sharedPlayerPackSchema.parse(r.pairs).pairs).filter((p) => p.accepted.includes(looked)).length; };
        const before = await made();
        for (const l of LANGS3) await name(l);
        expect(before).toBeGreaterThan(0);
        for (const l of LANGS3) await db.sql`INSERT INTO ${db.sql(`wordgame_${l}_names`)} ${db.sql([{ version: 'invented-names', pid: looked, [`name_${l}`]: 'Extra 3', [`game_name_${l}`]: 'Extra 3', fame: 5 }])}`;
        for (const l of LANGS3) await db.sql`UPDATE ${db.sql(`wordgame_${l}_versions`)} SET players = players + 1 WHERE version = 'invented-names'`;
        await settle();
        expect(await made()).toBe(before);
        expect((await lists()).at(-1)![1]).toBe(NEWER);
        // A round later the newest stored list is the new one already: what was looked at before still counts.
        await db.sql`DELETE FROM shared_player_days WHERE day = '2027-03-05'`;
        await drawnDays.build('shared-player', 'test', NOW);
        const [later] = await db.sql<Array<{ pairs: unknown }>>`SELECT pairs FROM shared_player_days WHERE day = '2027-03-05'`;
        expect(sharedPlayerPackSchema.parse(later!.pairs).pairs.every((p) => p.accepted.includes(looked))).toBe(true);
        await db.sql`DELETE FROM wordgame_players WHERE pid = ${looked}`;
      });

      it('takes over in Top 10 and Darts 501 only when a person tied all three alphabets to it', async () => {
        for (const l of LANGS3) {
          expect((await entityList(db.sql, 'player', RELEASE))?.id).toBe(RELEASE);
          await db.sql`INSERT INTO ${db.sql(`tenable_${l}_releases`)} (kind, release_id, players_version) VALUES ('player', ${NEWER}, 'invented-names')`;
        }
        expect((await entityList(db.sql, 'player', RELEASE))?.id).toBe(NEWER);
      });
    });

    it('accepts whom the reviewed lists of both clubs hold, but not whom his career rules out at one of them', async () => {
      // Two footballers nobody lists in the answer set, in the reviewed list of every club.
      const both = ['00000000-0000-4000-8000-000000990001', '00000000-0000-4000-8000-000000990002'];
      await db.sql`DELETE FROM wordgame_players WHERE pid = ANY(${both})`;
      for (const [i, pid] of both.entries()) await db.sql`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame, aliases) VALUES (${RELEASE}, ${pid}, ${`Extra ${i}`}, ${`extra ${i}`}, 5, '{}')`;
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{accepted}', (payload->'accepted') || ${db.sql.json(both)}) WHERE game = 'shared_player'`;
      await db.sql`UPDATE shared_player_days SET pairs = jsonb_set(pairs, '{pairs}', (SELECT jsonb_agg(jsonb_set(p, '{accepted}', (p->'accepted') || ${db.sql.json(both)})) FROM jsonb_array_elements(pairs->'pairs') p))`;
      await db.sql`DELETE FROM football_grid_ruled_out_clues`;
      await db.sql`DELETE FROM football_grid_ruled_out`;
      for (const [bit, c] of u.clubs.entries()) await db.sql`INSERT INTO football_grid_ruled_out_clues (clue_key, bit) VALUES (${c.ref}, ${bit})`;
      await db.sql`INSERT INTO football_grid_ruled_out (player_id, source_id, dob, release, clues, expires_at) VALUES (${both[1]!}, '1', '1990-01-01', 'invented', ${'1'.repeat(40)}::text::varbit, now() + interval '1 day')`;
      await drawnDays.build('shared-player', 'test', NOW);
      const rows = await db.sql<Array<{ pairs: unknown }>>`SELECT pairs FROM shared_player_days WHERE day <> '2027-03-02'`;
      const accepted = rows.flatMap((r) => sharedPlayerPackSchema.parse(r.pairs).pairs.map((p) => p.accepted));
      expect(accepted).toHaveLength(100);
      expect(accepted.every((ids) => ids.includes(both[0]!))).toBe(true);
      expect(accepted.some((ids) => ids.includes(both[1]!))).toBe(false);
    });

    it('leaves out who has no official match, by any of his ids, in new days and in the stored ones; without the checked list nothing changes', async () => {
      const { officialReady } = await import('../../src/modules/room/games/shared-player/official.js');
      const { answerAdds } = await import('../../src/modules/harness/harness.answer-adds.js');
      const policy = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, '') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
      const make = () => SHARED_PLAYER.rows(db.sql as never, ['2027-03-04', '2027-03-05'], '2027-03-01');
      try {
        await storeUniverse(db.sql, u);
        await storeCareers(db.sql, u, []);
        const rows = await make();
        const before = await held(SHARED_PLAYER, rows);
        const first = sharedPlayerPackSchema.parse(rows[0]!.content);
        const pair = first.pairs[0]!;
        // The last of the list: nobody is shown his name, he is only accepted.
        const man = pair.accepted.at(-1)!;
        await policy('days.shared-player.official', true);
        expect(await officialReady(db.sql as never)).toBe(false);
        expect(await held(SHARED_PLAYER, rows)).toEqual(before);
        await policy('shared-player.appearances', { out: [], women: [] });
        expect(await officialReady(db.sql as never)).toBe(true);
        expect(await held(SHARED_PLAYER, rows)).toEqual(before);

        // The audit knew him by another id.
        await db.sql`INSERT INTO footballer_same_man (version, pid, same_as) VALUES (1, 'wd:Q-moon', ${man})`;
        await policy('shared-player.appearances', { out: [{ club: pair.a.key, ids: ['wd:Q-moon'], reason: 'friendly' }], women: [] });
        const wrong = (await held(SHARED_PLAYER, rows)).wrong;
        expect(wrong.get(rows[0]!.day)).toEqual(expect.arrayContaining([expect.stringContaining('no official first-team match is known')]));
        // A woman is called wrong at any club.
        await policy('shared-player.appearances', { out: [], women: [man] });
        expect((await held(SHARED_PLAYER, rows)).wrong.get(rows[0]!.day)).toEqual(expect.arrayContaining([expect.stringContaining('women’s sides do not count')]));
        await policy('shared-player.appearances', { out: [{ club: pair.a.key, ids: ['wd:Q-moon'], reason: 'friendly' }], women: [] });
        // The others of one addition still get in.
        const added = ['wd:Q-sun', man];
        const without = { ...first, pairs: first.pairs.map((p) => (p === pair ? { ...p, accepted: p.accepted.slice(0, -1) } : p)) };
        await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES (${rows[0]!.day}, ${rows[0]!.number}, 7, ${db.sql.json(without as never)})`;
        vi.useFakeTimers({ toFake: ['Date'], now: NOW });
        expect(await db.sql.begin((tx) => answerAdds.write(tx as never, { table: 'shared_player_days', key: rows[0]!.day, at: pair.id, added }, 'add'))).toEqual(['wd:Q-sun']);

        await db.sql`DELETE FROM shared_player_days WHERE day = ${rows[0]!.day}`;
        const made = (await make()).flatMap((r) => sharedPlayerPackSchema.parse(r.content).pairs);
        expect(made.length).toBeGreaterThan(0);
        expect(made.filter((p) => [p.a.key, p.b.key].includes(pair.a.key) && p.accepted.includes(man))).toEqual([]);
      } finally {
        vi.useRealTimers();
        await db.sql`DELETE FROM footballer_same_man WHERE pid = 'wd:Q-moon'`;
        await db.sql`DELETE FROM harness.policies WHERE key IN ('days.shared-player.official', 'shared-player.appearances')`;
      }
    });

    it('sees a name shown for a club he never played for, once that was corrected', async () => {
      await storeUniverse(db.sql, u);
      await storeCareers(db.sql, u, []);
      const rows = await SHARED_PLAYER.rows(db.sql as never, ['2027-03-04', '2027-03-05'], '2027-03-01');
      expect(await wrongIn(SHARED_PLAYER, rows)).toEqual([]);
      const before = (await held(SHARED_PLAYER, rows)).unseen;
      const pair = sharedPlayerPackSchema.parse(rows[1]!.content).pairs[4]!;
      const [man, club] = [u.players.find((p) => p.id === pair.accepted[0])!, u.clubs.find((c) => c.key === pair.b.key)!];
      await neverPlayedFor(db.sql, man.id, club);
      const wrong = await wrongIn(SHARED_PLAYER, rows);
      // Without his page nobody can say whether he was there: no mistake is found, and that is said.
      await db.sql`DELETE FROM football_grid_sheets WHERE key = ${`player:${man.id}`}`;
      expect(await held(SHARED_PLAYER, rows)).toEqual({ wrong: new Map(), factKeys: new Map(), unseen: before + 1 });
      await storeUniverse(db.sql, u);
      await storeCareers(db.sql, u, []);
      expect(wrong).toEqual([['2027-03-05', [expect.stringContaining(`${man.name} is shown for ${club.name}`)]]]);
    });

    it('asks the career of a little-known footballer too, whom the lists of names know by another id', async () => {
      // One is free, one is ruled out himself, two under the record theirs was folded into: the last is no `wd:`.
      const men = [1, 2, 3, 4].map((n) => { const id = `00000000-0000-4000-8000-00000099100${n}`; return { id, wd: n < 4 ? `Q99100${n}` : null, pid: n < 4 ? `wd:Q99100${n}` : id }; });
      const other = '00000000-0000-4000-8000-000000991009';
      const ids = [...men.map((m) => m.id), other];
      const pids = men.map((m) => m.pid);
      const [set] = await db.sql<Array<{ id: string }>>`SELECT id FROM football_grid_judge_versions WHERE status = 'active'`;
      const clear = async () => {
        await db.sql`DELETE FROM football_grid_judge_player_identities WHERE stub_player_id = ANY(${ids}::uuid[])`;
        await db.sql`DELETE FROM football_grid_ruled_out`;
        await db.sql`DELETE FROM football_grid_ruled_out_clues`;
        await db.sql`DELETE FROM wordgame_players WHERE pid = ANY(${pids})`;
        await db.sql`DELETE FROM football_players WHERE id = ANY(${ids}::uuid[])`;
      };
      await clear();
      try {
        await db.sql`INSERT INTO football_players ${db.sql([...men, { id: other, wd: null }].map((m, i) => ({ id: m.id, wikidata_id: m.wd, transfermarkt_id: String(5_900_000 + i), name: `Hidden ${i}`, date_of_birth: '1990-01-01', data_quality_status: 'usable' })))}`;
        await db.sql`INSERT INTO wordgame_players ${db.sql(men.map((m, i) => ({ release_id: RELEASE, pid: m.pid, name: `Hidden ${i}`, game_name: `hidden ${i}`, fame: 5, aliases: [] as string[] })))}`;
        await db.sql`INSERT INTO football_grid_judge_player_identities (judge_version_id, stub_player_id, canonical_player_id) VALUES (${set!.id}, ${men[2]!.id}, ${other}), (${set!.id}, ${men[3]!.id}, ${other})`;
        await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{accepted}', (payload->'accepted') || ${db.sql.json(pids)}) WHERE game = 'shared_player'`;
        await db.sql`UPDATE shared_player_days SET pairs = jsonb_set(pairs, '{pairs}', (SELECT jsonb_agg(jsonb_set(p, '{accepted}', (p->'accepted') || ${db.sql.json(pids)})) FROM jsonb_array_elements(pairs->'pairs') p))`;
        for (const [bit, c] of u.clubs.entries()) await db.sql`INSERT INTO football_grid_ruled_out_clues (clue_key, bit) VALUES (${c.ref}, ${bit})`;
        for (const [i, id] of [men[1]!.id, other].entries()) await db.sql`INSERT INTO football_grid_ruled_out (player_id, source_id, dob, release, clues, expires_at) VALUES (${id}, ${String(i)}, '1990-01-01', 'invented', ${'1'.repeat(40)}::text::varbit, now() + interval '1 day')`;
        await drawnDays.build('shared-player', 'test', NOW);
        const accepted = (await db.sql<Array<{ pairs: unknown }>>`SELECT pairs FROM shared_player_days WHERE day <> '2027-03-02'`).flatMap((r) => sharedPlayerPackSchema.parse(r.pairs).pairs.map((p) => p.accepted));
        expect(accepted).toHaveLength(100);
        expect(pids.map((pid) => accepted.filter((a) => a.includes(pid)).length)).toEqual([100, 0, 0, 0]);
      } finally { await clear(); }
    });

    it('stops at the last good day, and the schedule does not try again the same day', async () => {
      // With every pair of all but eleven clubs in the rooms there is not one day left.
      const [before] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM shared_player_days`;
      for (let i = 0; i < u.clubs.length; i += 1) for (let j = i + 1; j < u.clubs.length; j += 1) {
        if (j >= 11) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', ${`x${i}-${j}`}, 'easy', ${`fpx-${i}-${j}`}, ${db.sql.json({ a: { key: u.clubs[i]!.key }, b: { key: u.clubs[j]!.key } })})`;
      }
      expect(await drawnDays.build('shared-player', 'schedule', NOW)).toEqual([]);
      await db.sql`DELETE FROM room_pool WHERE item_id LIKE 'x%'`;
      expect(await drawnDays.build('shared-player', 'schedule', NOW)).toEqual([]);
      expect(await drawnDays.build('shared-player', 'schedule', new Date('2027-03-02T15:00:00Z'))).toHaveLength(10);
      expect(before!.n).toBe(1);
    });
  });

  describe('the Day Judge reads every day first', () => {
    interface Job { id: string; status: string; input: { reading: string; game: string; today: string; items: Array<{ id: string; text: string }> } }
    const stored = async () => (await db.sql<Array<{ day: string }>>`SELECT day::text AS day FROM shared_player_days ORDER BY day`).map((r) => r.day);
    const jobs = () => db.sql<Job[]>`SELECT id, status, input FROM harness.jobs WHERE kind = 'day_judge' ORDER BY created_at, id`;
    const reading = async () => (await db.sql<Array<{ id: string; status: string; error: string | null; result: { stored: string[]; changed?: true; again: Array<{ key: string }> } | null; made: Array<{ day: string; row?: object; items: Array<{ key: string; said?: object }> }> }>>`
      SELECT id, status, error, result, made FROM harness.day_readings ORDER BY number DESC LIMIT 1`)[0]!;
    /** The judge's answer as the worker saves it: good, but for the items named. */
    const answer = async (weak: Record<string, object> = {}) => {
      const [job] = (await jobs()).filter((j) => j.status === 'queued');
      const items = job!.input.items.map((i) => ({ id: i.id, verdict: 'good', reasons: [], right: 60, doubt: '', why: '', ...weak[i.id] }));
      const [token] = await db.sql<Array<{ t: string }>>`UPDATE harness.jobs SET status = 'running', started_at = now() - interval '1 minute', lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes' WHERE id = ${job!.id} RETURNING lease_token AS t`;
      const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${job!.id}, 'day-judge', 'claude', 'invented-model', '1', 'test', 'succeeded') RETURNING id`;
      const save = async (t: string) => (await db.sql<Array<{ ok: boolean }>>`SELECT harness.day_judge_done(${job!.id}, ${t}, ${run!.id}, ${db.sql.json(items as never)}) AS ok`)[0]!.ok;
      expect(await save('00000000-0000-4000-8000-000000000000')).toBe(false);
      expect(await save(token!.t)).toBe(true);
      expect(await save(token!.t)).toBe(true);
      await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now() WHERE id = ${job!.id}`;
      return job!;
    };
    beforeEach(async () => {
      await db.sql`DELETE FROM harness.day_readings`;
      await db.sql`DELETE FROM harness.runs WHERE agent_slug = 'day-judge'`;
      await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
      await db.sql`DELETE FROM harness.content_marks`;
      await db.sql`DELETE FROM shared_player_days`;
      const side = (i: number) => ({ key: u.clubs[i]!.key, label: text(u.clubs[i]!.name), crest: `club:${u.clubs[i]!.name}` });
      const pairs = Array.from({ length: 20 }, (_, i) => ({ id: `invented-${i}`, release: RELEASE, a: side(i * 2), b: side(i * 2 + 1), accepted: u.players.slice(0, 3).map((p) => p.id), examples: 3 }));
      await db.sql`DELETE FROM room_pool WHERE game = 'shared_player'`;
      await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES ('2027-03-02', 148, 1, ${db.sql.json({ release: RELEASE, pairs: pairs.slice(0, 10) } as never)})`;
      for (const [i, p] of pairs.slice(10).entries()) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', ${`r${i}`}, 'easy', ${`fp-${i}`}, ${db.sql.json(p as never)})`;
      await switchTo('days.shared-player.ahead', 3);
      await switchTo('days.shared-player.store', true);
      await switchTo('days.shared-player.judge', true);
    });
    afterAll(() => switchTo('days.shared-player.judge', false));
    const build = () => drawnDays.build('shared-player', 'test', NOW);

    it('stores nothing until the answer is in, and asks once', async () => {
      expect(await build()).toEqual([]);
      expect(await build()).toEqual([]);
      expect(await stored()).toEqual(['2027-03-02']);
      expect(await daysBeingRead('shared-player')).toBe(3);
      const [job, more] = await jobs();
      expect(more).toBeUndefined();
      expect(job).toMatchObject({ status: 'queued', input: { reading: (await reading()).id, game: 'shared-player', today: '2027-03-01' } });
      expect(job!.input.items.map((i) => i.id)).toEqual(['2027-03-01', '2027-03-03', '2027-03-04'].flatMap((d) => Array.from({ length: 10 }, (_, i) => `${d}:${i}`)));
      await answer();
      expect(await build()).toEqual(['2027-03-01', '2027-03-03', '2027-03-04']);
      expect(await reading()).toMatchObject({ status: 'done', result: { stored: ['2027-03-01', '2027-03-03', '2027-03-04'], again: [] } });
      expect((await reading()).made.every((m) => !m.row && m.items.length === 10)).toBe(true);
      expect(await build()).toEqual([]);
      expect(await jobs()).toHaveLength(1);
      // HQ shows what was said beside each pair.
      const said = await judgedDay('shared-player', '2027-03-03', 'shared_player_days');
      expect(said.size).toBe(10);
      expect(judgeSays(said.get(4)!)).toBe('Day Judge: good, about 60 of 100 would get it right.');
      expect((await judgedDay('shared-player', '2027-03-02', 'shared_player_days')).size).toBe(0);
      // A day corrected since is no longer the one that was read.
      await db.sql`UPDATE shared_player_days SET content_version = content_version + 1 WHERE day = '2027-03-03'`;
      expect((await judgedDay('shared-player', '2027-03-03', 'shared_player_days')).size).toBe(0);
    });

    it('makes a day with a weak puzzle again without that puzzle, and reads only what is new in it', async () => {
      await build();
      const before = new Map((await reading()).made.map((m) => [m.day, m.items.map((i) => i.key)]));
      await answer({ '2027-03-03:4': { verdict: 'weak', reasons: ['boring'], why: 'Nobody cares' }, '2027-03-04:0': { doubt: 'He never played there' } });
      expect(await build()).toEqual(['2027-03-01']);
      const out = (await reading()).result!.again.map((a) => a.key);
      expect(out).toHaveLength(2);
      expect(await build()).toEqual([]);
      const next = await reading();
      expect(next).toMatchObject({ status: 'reading', made: [{ day: '2027-03-03' }, { day: '2027-03-04' }] });
      expect(next.made.flatMap((m) => m.items.map((i) => i.key)).filter((k) => out.includes(k))).toEqual([]);
      for (const m of next.made) {
        const stayed = before.get(m.day)!.filter((k) => !out.includes(k));
        expect(stayed).toHaveLength(9);
        expect(m.items.filter((i) => i.said).map((i) => i.key).sort()).toEqual(stayed.sort());
      }
      const job = await answer();
      expect(job.input.items).toHaveLength(2);
      expect(await build()).toEqual(['2027-03-03', '2027-03-04']);
      expect((await judgedDay('shared-player', '2027-03-03', 'shared_player_days')).size).toBe(10);
    });

    it('knows which puzzle of a stored day the team called bad', async () => {
      await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES
        ('shared-player', 'days', '2027-03-02:2', 'bad', '{}', '', ${`${u.clubs[4]!.name} and ${u.clubs[5]!.name}`}, '[]', '{}', '', 'Tester', 'm1'), ('shared-player', 'days', '2027-03-02:3', 'good', '{}', '', 'x', '[]', '{}', '', 'Tester', 'm1'),
        ('shared-player', 'days', '2027-03-02:5', 'bad', '{}', '', 'Two clubs that stood there before', '[]', '{}', '', 'Tester', 'm1')`;
      const { make, store } = await nextStep(db.sql as never, 'shared-player', SHARED_PLAYER, ['2027-03-01'], '2027-03-01');
      expect([...make!.avoid]).toEqual([[u.clubs[4]!.key, u.clubs[5]!.key].sort().join('|')]);
      expect(store).toEqual([]);
    });

    it('lets what only looked untrue come back after two weeks, and what was weak after half a year', async () => {
      const ago = (days: number, again: object[]) => db.sql`INSERT INTO harness.day_readings (game, status, made, seen, result, created_at, finished_at) VALUES ('shared-player', 'done', '[]', '', ${db.sql.json({ stored: [], kept: [], again } as never)}, now() - make_interval(days => ${days}), now())`;
      await ago(3, [{ key: 'new doubt', doubt: 'He was never there', reasons: [] }, { key: 'not read', doubt: 'not read', reasons: [] }]);
      await ago(20, [{ key: 'old doubt', doubt: 'He was never there', reasons: [] }, { key: 'weak', doubt: '', reasons: ['dull clubs'] }, { key: 'weak too', doubt: 'He was never there', reasons: ['dull clubs'] }]);
      await ago(200, [{ key: 'old weak', doubt: '', reasons: ['dull clubs'] }]);
      expect([...(await turnedDown(db.sql as never, 'shared-player', SHARED_PLAYER))].sort()).toEqual(['new doubt', 'weak', 'weak too']);
    });

    it('shows the judge only the names players see', async () => {
      const [row] = await SHARED_PLAYER.rows(db.sql as never, ['2027-03-01'], '2027-03-01');
      const pack = row!.content as { pairs: Array<{ accepted: string[]; examples: number }> };
      pack.pairs[0]!.examples = 1;
      const [items] = await SHARED_PLAYER.items(db.sql as never, [row!]);
      expect(items![0]!.text.split('best known: ')[1]!.split(', ')).toHaveLength(1);
    });

    it('gives a reading up when the job failed, and makes the days again three hours later', async () => {
      await build();
      await db.sql`UPDATE harness.jobs SET status = 'failed', error = 'not JSON: Zorquib + Vlemquib', finished_at = now() WHERE kind = 'day_judge'`;
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'failed', error: 'not JSON: Zorquib + Vlemquib' });
      // The error can quote the puzzles: the log everybody in HQ reads does not repeat it.
      const [last] = await db.sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE type = 'day_judge' ORDER BY id DESC LIMIT 1`;
      expect(last!.message).toContain('came to nothing');
      expect(last!.message).not.toContain('Zorquib');
      expect(await build()).toEqual([]);
      expect(await jobs()).toHaveLength(1);
      await db.sql`UPDATE harness.day_readings SET finished_at = now() - interval '3 hours 1 minute'`;
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'reading' });
      expect((await jobs()).map((j) => j.status)).toEqual(['failed', 'queued']);
      // Nobody has answered for a day.
      await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours' WHERE status = 'reading'`;
      expect(await build()).toEqual([]);
      expect((await jobs()).map((j) => j.status)).toEqual(['failed', 'cancelled']);
    });

    it('never stores an answer that waited too long', async () => {
      await build();
      await answer();
      await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours'`;
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'failed', error: expect.stringContaining('its answer waited') });
      expect(await stored()).toEqual(['2027-03-02']);
    });

    it('lets a weak puzzle through only where the day would soon be empty, says so, and leaves a day far away alone for a day', async () => {
      await switchTo('days.shared-player.ahead', 6);
      // Sent back three times before: the first of these days is today, the others are 3, 4 and 5 days away.
      const days = ['2027-03-01', '2027-03-04', '2027-03-05', '2027-03-06'];
      for (let i = 0; i < 3; i++) await db.sql`
        INSERT INTO harness.day_readings (game, status, made, result, created_at, finished_at)
        SELECT 'shared-player', 'done', '[]', ${db.sql.json({ stored: [], kept: [], again: days.map((day) => ({ day, key: `old-${i}-${day}`, text: '', reasons: ['boring'], doubt: '', why: '' })) } as never)}, now() - interval '3 days', now() - interval '3 days'`;
      const weak = { verdict: 'weak', reasons: ['boring'] };
      const read = async () => {
        await build();
        const asked = [...new Set((await jobs()).find((j) => j.status === 'queued')!.input.items.map((i) => i.id.slice(0, 10)))];
        await answer(Object.fromEntries(asked.map((day) => [`${day}:0`, weak])));
        return { asked, added: await build() };
      };
      const first = await read();
      expect(first.added).toEqual(first.asked.filter((day) => ['2027-03-01', '2027-03-04'].includes(day)));
      expect([...await daysWithWeak('shared-player', 'shared_player_days')].sort()).toEqual(first.added);
      expect([...await daysWithWeak('shared-player', 'shared_player_days', first.added)].sort()).toEqual(first.added);
      expect([...await daysWithWeak('shared-player', 'shared_player_days', ['2099-01-01'])]).toEqual([]);
      expect([...await daysWithWeak('shared-player', 'shared_player_days', [])]).toEqual([]);
      // When that cannot be looked up, HQ says so instead of showing days without a weak puzzle.
      const notes = async () => (await SHELVES.days.groups('shared-player')).filter((g) => g.key >= '2027-03-01').map((g) => g.note);
      const [broken] = await db.sql<Array<{ id: string }>>`
        INSERT INTO harness.day_readings (game, status, made, result, finished_at) SELECT 'shared-player', 'done', jsonb_build_array(jsonb_build_object('day', day::text, 'version', content_version::text, 'items', 5)), ${db.sql.json({ kept: 1, stored: first.added })}, now() FROM shared_player_days WHERE day = ${first.added[0]!} RETURNING id`;
      const blind = await notes();
      const day = (await SHELVES.days.items('shared-player', { page: 0, group: first.added[0]! })).items;
      await db.sql`DELETE FROM harness.day_readings WHERE id = ${broken!.id}`;
      expect(blind.filter(Boolean)).toEqual(['Which days hold a weak puzzle could not be looked up']);
      expect(day.map((i) => i.note).filter(Boolean)).toEqual(['What the Day Judge said could not be looked up']);
      expect((await notes()).filter(Boolean)).toEqual(first.added.map(() => 'One weak puzzle'));
      const [last] = await db.sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE type = 'day_judge' AND level = 'warn' ORDER BY id DESC LIMIT 1`;
      expect(last!.message).toContain('is stored with one weak puzzle');
      const asks = async () => { await build(); return [...new Set((await jobs()).filter((j) => j.status === 'queued').flatMap((j) => j.input.items.map((i) => i.id.slice(0, 10))))]; };
      expect(first.asked).toContain('2027-03-05');
      // Sent back four times now, the 5th and the 6th wait a day; the 3rd and the 7th were sent back once.
      expect(await asks()).toEqual(['2027-03-03', '2027-03-07']);
    });

    describe('a good day that waits further away', () => {
      const GAME = 'shared-player';
      const NEAR = '2027-03-03';
      const weak = { verdict: 'weak', reasons: ['boring'] };
      type Day = { day: string; number: number; v: string; pairs: unknown };
      const all = async () => new Map((await db.sql<Day[]>`SELECT day::text AS day, number, content_version::text AS v, pairs FROM shared_player_days ORDER BY day`).map((r) => [r.day, r]));
      const events = async (level: string) => (await db.sql<Array<{ message: string }>>`SELECT message FROM harness.events WHERE type = 'day_judge' AND level = ${level} ORDER BY id DESC LIMIT 4`).map((e) => e.message).join('\n');
      /** All days up to the 13th are stored, but for the one near by, which was sent back three times. */
      const near = async (tries = 3) => {
        await switchTo('days.shared-player.ahead', 12);
        await switchTo('days.shared-player.judge', false);
        while ((await build()).length);
        await switchTo('days.shared-player.judge', true);
        await db.sql`DELETE FROM shared_player_days WHERE day = ${NEAR}`;
        for (let i = 0; i < tries; i++) await db.sql`
          INSERT INTO harness.day_readings (game, status, made, seen, result, created_at, finished_at) VALUES (${GAME}, 'done', '[]', '',
            ${db.sql.json({ stored: [], kept: [], again: [{ day: NEAR, key: `old-${i}`, text: '', reasons: ['boring'], doubt: '', why: '' }] } as never)}, now() - interval '3 days', now() - interval '3 days')`;
        return all();
      };
      /** One more reading of it, with this word on its first puzzle. */
      const read = async (word: object = weak) => { await build(); await answer({ [`${NEAR}:0`]: word }); return build(); };
      const cameFrom = (before: Map<string, Day>, after: Map<string, Day>) => [...before.values()].find((d) => d.v === after.get(NEAR)?.v)?.day;
      afterEach(async () => { for (const t of ['shared_player_runs', 'harness.day_wish_days', 'harness.hurt_days', 'harness.answer_finds']) await db.sql.unsafe(`DELETE FROM ${t}`); });

      it('takes the place of one that came back weak four times, whole and under the right number, and a new one is made where it stood', async () => {
        const before = await near();
        expect(await read()).toEqual([]);
        const after = await all();
        const from = cameFrom(before, after)!;
        expect(from >= '2027-03-08').toBe(true);
        expect(after.get(NEAR)).toMatchObject({ number: before.get('2027-03-02')!.number + 1, pairs: before.get(from)!.pairs });
        expect(after.has(from)).toBe(false);
        for (const [day, d] of after) if (day !== NEAR) expect(d).toEqual(before.get(day));
        expect(await reading()).toMatchObject({ status: 'done', result: { stored: [], kept: [], spares: [{ day: NEAR, from }] } });
        expect([...await daysWithWeak(GAME, 'shared_player_days')]).toEqual([]);
        expect(await events('info')).toContain(`the good day of ${from} comes in its place`);
        expect(await events('warn')).not.toContain(NEAR);
        // The next round makes the day that is missing now, and only that.
        await build();
        await answer();
        expect(await build()).toEqual([from]);
        expect((await all()).get(from)!.number).toBe(before.get(from)!.number);
      });

      it('is chosen when the good days of the same reading stand already', async () => {
        await near();
        await db.sql`DELETE FROM shared_player_days WHERE day = '2027-03-05'`;
        await build();
        await answer({ [`${NEAR}:0`]: weak });
        const unfit = SHARED_PLAYER.unfit!;
        const stood: boolean[] = [];
        SHARED_PLAYER.unfit = async (tx, ...rest) => {
          stood.push((await tx`SELECT 1 FROM shared_player_days WHERE day = '2027-03-05'`).length === 1);
          return unfit(tx, ...rest);
        };
        try { expect(await build()).toEqual(['2027-03-05']); } finally { SHARED_PLAYER.unfit = unfit; }
        expect(stood.length).toBeGreaterThan(0);
        expect(stood).not.toContain(false);
        expect((await reading()).result).toMatchObject({ stored: ['2027-03-05'], spares: [{ day: NEAR }] });
      });

      it('comes also when the puzzle looks untrue, and does not when the day was sent back less often or is good at last', async () => {
        const before = await near();
        await read({ doubt: 'He was never there' });
        expect(cameFrom(before, await all())).toBeDefined();
        await db.sql`DELETE FROM harness.day_readings`;
        await db.sql`DELETE FROM shared_player_days WHERE day <> '2027-03-02'`;
        await near(2);
        await read();
        expect((await all()).has(NEAR)).toBe(false);
        expect((await reading()).result).not.toHaveProperty('spares');
        await build();
        await answer();
        expect(await build()).toEqual([NEAR]);
      });

      it('is never one that was wished for, marked, answered, played, called wrong or weak itself', async () => {
        const before = await near();
        const far = [...before.keys()].filter((d) => d >= '2027-03-08');
        expect(far).toHaveLength(6);
        const [wish, mark, find, run, wrong, dull] = far;
        await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES (${GAME}, ${wish!}, gen_random_uuid())`;
        await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES (${GAME}, 'days', ${`${mark}:2`}, 'good', '{}', '', 'x', '[]', '{}', '', 'Tester', 'm1')`;
        await db.sql`INSERT INTO harness.answer_finds ${db.sql({ game: GAME, question_id: `${find}:1`, question: 'Pair', answer: 'Zorquib', cause: 'missing', verdict: 'right', state: 'waiting', day: find } as never)}`;
        await db.sql`INSERT INTO shared_player_runs (user_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), ${run!}, 1, '{}', '2027-04-01T12:00:00Z')`;
        await db.sql`INSERT INTO harness.hurt_days (game, day, version, what) VALUES (${GAME}, ${wrong!}, ${before.get(wrong!)!.v}, '{invented}')`;
        await db.sql`INSERT INTO harness.day_readings (game, status, made, seen, result, created_at, finished_at) VALUES (${GAME}, 'done', ${db.sql.json([{ day: dull, version: before.get(dull!)!.v, items: [] }] as never)}, '',
          ${db.sql.json({ stored: [dull], again: [], kept: [{ day: dull, key: 'k', text: '', reasons: ['boring'], doubt: '', why: '' }] } as never)}, now() - interval '2 days', now() - interval '2 days')`;
        // Nothing is left to take its place: one weak puzzle may stay, HQ says so, and no other day has moved.
        expect(await read()).toEqual([NEAR]);
        const after = await all();
        for (const [day, d] of before) expect(after.get(day)).toEqual(d);
        expect(await events('warn')).toContain('no spare day could take its place');
        const { readWeakDays } = await import('../../src/modules/harness/harness.output.js');
        expect((await readWeakDays(db.sql as never, '2027-03-01')).map((w) => [w.game, w.days])).toEqual([[GAME, [NEAR, dull].sort()]]);
        expect(await readWeakDays(db.sql as never, '2027-04-01')).toEqual([]);
      });

      const bring = async (day: string) => (await db.sql.begin((tx) => bringSpares(tx as never, GAME, SHARED_PLAYER, [day], '2027-03-01', async () => new Set())))[0]?.from;
      /** How badly a day sits is said by the test itself, asked anew for each choice. */
      const sits = async <T>(bad: (from: string, to: string, stored: ReadonlySet<string>) => number, work: () => Promise<T>): Promise<T> => {
        const unfit = SHARED_PLAYER.unfit!;
        SHARED_PLAYER.unfit = async (tx) => {
          const stored = new Set((await tx<Array<{ day: string }>>`SELECT day::text AS day FROM shared_player_days`).map((r) => r.day));
          return (from, to) => bad(from, to, stored);
        };
        try { return await work(); } finally { SHARED_PLAYER.unfit = unfit; }
      };

      it('is chosen beside the weak day that stays, although it is known only later that it stays', async () => {
        const before = await near();
        const NEXT = '2027-03-04';
        await db.sql`DELETE FROM shared_player_days WHERE day = ${NEXT}`;
        await db.sql`UPDATE harness.day_readings SET result = jsonb_set(result, '{again}', (result->'again') || jsonb_set(result->'again'->0, '{day}', to_jsonb(${NEXT}::text)))`;
        await build();
        await answer({ [`${NEAR}:0`]: weak, [`${NEXT}:0`]: { doubt: 'He was never there' } });
        const [last, other] = [...before.keys()].sort().reverse();
        // None goes to the weak day. To the day after it the last one is best, until the weak day stands.
        const added = await sits((from, to, stored) => (to === NEAR ? 1_000 : from === last ? (stored.has(NEAR) ? 1_000 : 0) : from === other ? 5 : 1_000), build);
        expect(added).toEqual([NEAR]);
        expect((await reading()).result).toMatchObject({ stored: [NEAR], kept: [{ day: NEAR }], spares: [{ day: NEXT, from: other }] });
        const after = await all();
        expect([after.has(last!), after.has(other!), after.get(NEXT)!.v]).toEqual([true, false, before.get(other!)!.v]);
        expect(await events('info')).toContain(`the good day of ${other} comes in its place. A new one`);
      });

      it('leaves tomorrow the only one that is good for it', async () => {
        const before = await near(0);
        await db.sql`DELETE FROM shared_player_days WHERE day IN ('2027-03-01', '2027-03-02')`;
        const [last, other] = [...before.keys()].sort().reverse();
        const only = (today: number) => sits((from, to) => (from === last ? (to === '2027-03-01' ? today : 0) : from === other && to === '2027-03-01' ? 9 + today : 3_000), build);
        expect(await only(0)).toEqual(['2027-03-01', '2027-03-02']);
        const after = await all();
        expect([after.get('2027-03-01')!.v, after.get('2027-03-02')!.v]).toEqual([before.get(other!)!.v, before.get(last!)!.v]);
        expect(await events('warn')).not.toContain('shows again');
      });

      it('leaves it that one also when every day repeats something today', async () => {
        const before = await near(0);
        await db.sql`DELETE FROM shared_player_days WHERE day IN ('2027-03-01', '2027-03-02')`;
        const [last, other] = [...before.keys()].sort().reverse();
        await sits((from, to) => (from === last ? (to === '2027-03-01' ? 1_000 : 0) : from === other && to === '2027-03-01' ? 1_009 : 3_000), build);
        const after = await all();
        expect([after.get('2027-03-01')!.v, after.get('2027-03-02')!.v]).toEqual([before.get(other!)!.v, before.get(last!)!.v]);
      });

      it('is the one that repeats least when each of them breaks a rest and players would stand before nothing, and HQ says so', async () => {
        const before = await near(0);
        await db.sql`DELETE FROM shared_player_days WHERE day = '2027-03-02'`;
        const third = [...before.keys()].sort().reverse()[2]!;
        expect(await sits((from) => (from === third ? 1_004 : 2_000), build)).toEqual(['2027-03-02']);
        expect((await all()).get('2027-03-02')!.v).toBe(before.get(third)!.v);
        expect(await events('warn')).toContain(`the good day of ${third} comes in its place. It shows again what a day near it shows`);
        // The day after tomorrow can still be made.
        expect(await sits(() => 1_000, () => bring(NEAR))).toBeUndefined();
      });

      it('is not one that was put right and can be undone, and one further on is found when the last ones may not go', async () => {
        const before = await near();
        const far = [...before.keys()].filter((d) => d >= '2027-03-08').sort();
        const [first, ...later] = far;
        await db.sql`INSERT INTO harness.replaced_days (game, day, number, content_version, content, kept, new_version, plan) SELECT ${GAME}, day, number, 1, '{}', '{}', content_version, 'p1' FROM shared_player_days WHERE day = ANY(${later})`;
        // Fourteen days behind them that a wish holds: the first batch has nothing.
        for (let i = 0; i < 14; i += 1) await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES ('2027-04-01'::date + ${i}::int, ${400 + i}, ${900 + i}, '{"pairs":[]}')`;
        await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) SELECT ${GAME}, day, gen_random_uuid() FROM shared_player_days WHERE day >= '2027-04-01'`;
        try {
          expect(await bring(NEAR)).toBe(first);
          expect(await bring(first!)).toBeUndefined();
          await db.sql`UPDATE harness.replaced_days SET undone_at = now() WHERE day = ${later[0]!}`;
          expect(await bring(first!)).toBe(later[0]);
        } finally { await db.sql`DELETE FROM harness.replaced_days`; }
      });

      it('goes to the nearest day that has nothing: today before one that came back weak', async () => {
        const before = await near();
        await build();
        await answer({ [`${NEAR}:0`]: weak });
        // Meanwhile today is gone, and only one day is left to spare.
        const far = [...before.keys()].filter((d) => d >= '2027-03-08').sort();
        for (const day of far.slice(1)) await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES (${GAME}, ${day}, gen_random_uuid())`;
        await db.sql`DELETE FROM shared_player_days WHERE day = '2027-03-01'`;
        await db.sql`UPDATE harness.day_readings SET seen = (SELECT md5(concat_ws('|', (SELECT string_agg(day || ':' || content_version, ',' ORDER BY day) FROM shared_player_days), (SELECT count(*) || ':' || max(updated_at) FROM room_pool WHERE game = 'shared_player')))) WHERE status = 'reading'`;
        await build();
        const after = await all();
        expect(after.get('2027-03-01')?.v).toBe(before.get(far[0]!)!.v);
        expect(cameFrom(before, after)).toBeUndefined();
        expect((await reading()).result).toMatchObject({ spares: [{ day: '2027-03-01', from: far[0] }] });
        // The weak one stays where it is: nothing was left for it.
        expect((await reading()).result).toMatchObject({ kept: [{ day: NEAR }], stored: [NEAR] });
      });

      it('is said to be missing when the near day may not be stored at all', async () => {
        const before = await near();
        for (const day of [...before.keys()].filter((d) => d >= '2027-03-08')) await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES (${GAME}, ${day}, gen_random_uuid())`;
        expect(await read({ doubt: 'He was never there' })).toEqual([]);
        expect((await all()).has(NEAR)).toBe(false);
        expect(await events('warn')).toContain(`${NEAR} was sent back 4 times or more, nothing of it may be stored, and no spare day is left`);
      });

      it('fills tomorrow and today at once while the judge says nothing, and leaves the day after to him', async () => {
        const before = await near(0);
        await db.sql`DELETE FROM shared_player_days WHERE day IN ('2027-03-01', '2027-03-02')`;
        const added = await build();
        expect(added).toEqual(['2027-03-01', '2027-03-02']);
        const after = await all();
        expect(after.has(NEAR)).toBe(false);
        expect(after.get('2027-03-01')!.number).toBe(before.get('2027-03-01')!.number);
        expect(after.get('2027-03-02')!.number).toBe(148);
        expect(after.size).toBe(before.size - 2);
        // Then the three days that are missing are made and read as always.
        await build();
        const asked = [...new Set((await jobs()).find((j) => j.status === 'queued')!.input.items.map((i) => i.id.slice(0, 10)))];
        expect(asked).toHaveLength(3);
        expect(asked[0]).toBe(NEAR);
        await answer();
        expect(await build()).toEqual(asked);
      });
    });

    it('asks the judge at most eight times a day', async () => {
      const add = (n: number, status: string, hours: number) => db.sql`
        INSERT INTO harness.day_readings (game, status, made, created_at, finished_at) SELECT 'shared-player', ${status}, '[]', now() - make_interval(hours => ${hours}), now() - make_interval(hours => ${hours}) FROM generate_series(1, ${n})`;
      await add(8, 'failed', 30);
      await add(8, 'done', 5);
      expect(await build()).toEqual([]);
      expect(await jobs()).toEqual([]);
      await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours' WHERE id = (SELECT id FROM harness.day_readings WHERE status = 'done' LIMIT 1)`;
      expect(await build()).toEqual([]);
      expect(await jobs()).toHaveLength(1);
    });

    it('forgets what the judge has and what stayed once HQ stops storing the game', async () => {
      await build();
      await switchTo('days.shared-player.store', false);
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'failed', error: 'HQ stopped storing this game' });
      expect((await jobs()).map((j) => j.status)).toEqual(['cancelled']);
      // Switched on again it starts anew at once: nothing went wrong, so nothing rests.
      await switchTo('days.shared-player.store', true);
      await build();
      await answer({ '2027-03-03:4': { verdict: 'weak', reasons: ['boring'] } });
      expect(await build()).toEqual(['2027-03-01', '2027-03-04']);
      expect((await reading()).made.filter((m) => m.row).map((m) => m.day)).toEqual(['2027-03-03']);
      await switchTo('days.shared-player.store', false);
      await build();
      expect((await reading()).made.some((m) => m.row)).toBe(false);
      await switchTo('days.shared-player.store', true);
      await build();
      expect((await jobs()).at(-1)!.input.items).toHaveLength(10);
    });

    it('puts the days together again when the rooms got one of their pairs meanwhile, and reads only the new pair', async () => {
      await build();
      const made = (await reading()).made[0]!;
      const [a, b] = made.items[3]!.key.split('|');
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', 'late', 'easy', 'fp-late', ${db.sql.json({ a: { key: a! }, b: { key: b! } })})`;
      await answer();
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'done', result: { stored: [], changed: true, again: [] } });
      expect(await build()).toEqual([]);
      const job = await answer();
      expect(job.input.items).toHaveLength(1);
      const next = (await reading()).made;
      expect(next.flatMap((m) => m.items.map((i) => i.key))).not.toContain(made.items[3]!.key);
      expect(next[0]!.items.filter((i) => made.items.some((x) => x.key === i.key))).toHaveLength(9);
      expect(await build()).toEqual(['2027-03-01', '2027-03-03', '2027-03-04']);
    });

    it('leaves a day alone that a person loaded while the judge was reading, and looks at the others again', async () => {
      await build();
      await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) SELECT '2027-03-03', 149, 7, pairs FROM shared_player_days WHERE day = '2027-03-02'`;
      await answer();
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'done', result: { stored: [], changed: true } });
      // Nothing in them is new to the judge, so he is not asked again.
      expect(await build()).toEqual(['2027-03-01', '2027-03-04']);
      expect(await jobs()).toHaveLength(1);
      expect((await judgedDay('shared-player', '2027-03-04', 'shared_player_days')).size).toBe(10);
      expect(await db.sql`SELECT content_version::int AS v FROM shared_player_days WHERE day = '2027-03-03'`).toMatchObject([{ v: 7 }]);
    });

    it('stores as before once its switch is off, also with a reading open', async () => {
      await build();
      await switchTo('days.shared-player.judge', false);
      expect(await build()).toEqual(['2027-03-01', '2027-03-03', '2027-03-04']);
    });
  });

  describe('Odd One Out', () => {
    const w = universe(40, 300, 7, 5);
    const honours = honoursOf(w);
    const at = { id: 'df-0123456789abcdef', category: 'clubs', difficulty: 'easy', fake: 4, explain: text('Invented') };
    const crest = (name: string) => ({ label: text(name), art: { kind: 'crest', src: `https://crests.invalid/${name.replaceAll(' ', '-')}.webp` } });
    beforeAll(async () => {
      await storeUniverse(db.sql, w, honours);
      await storeCareers(db.sql, w, honours);
      await db.sql`DELETE FROM room_pool WHERE game = 'dato_falso'`;
      // Eight room cards carry the crests of all forty clubs, two more the trophies.
      const groups = Array.from({ length: 8 }, (_, i) => ({ ...at, options: w.clubs.slice(i * 5, i * 5 + 5).map((c) => crest(c.name)) }));
      const flags = [...COUNTRIES, ['fr', 'France'], ['de', 'Germany']].map(([flag, name]) => ({ label: text(name!), art: { kind: 'flag', src: `/assets/football-grid/flags/${flag}.svg` } }));
      const cups = [['Premier League', 'FA Cup', 'La Liga', 'Copa del Rey', 'Serie A'], ['Coppa Italia', 'Champions League', 'Europa League', 'FA Cup', 'La Liga']]
        .map((five) => ({ ...at, category: 'trophies', options: five.map((t) => ({ label: text(t), art: { kind: 'text' } })) }));
      for (const [i, payload] of [...groups, ...cups, { ...at, category: 'leagues', options: flags }].entries()) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('dato_falso', ${`df${i}`}, 'easy', ${`df-${i}`}, ${db.sql.json(payload as never)})`;
    });
    beforeEach(async () => {
      await db.sql`DELETE FROM dato_falso_days`;
      await db.sql`DELETE FROM dato_falso_ledger`;
      await switchTo('days.dato-falso.ahead', 2);
      await switchTo('days.dato-falso.store', true);
    });

    it('takes the ledger along when a spare day comes nearer', () => goesWithItsLedger('dato-falso', DATO_FALSO, 'dato_falso_ledger'));

    it('stores nothing while its switch is off', async () => {
      await switchTo('days.dato-falso.store', false);
      expect(await drawnDays.build('dato-falso', 'test', NOW)).toEqual([]);
    });

    it('stores whole days and enters their footballers in the ledger, never one the rooms have a card about', async () => {
      const room = w.players.slice(0, 40);
      for (const p of room) await db.sql`INSERT INTO dato_falso_ledger (side, card_id, player_id, player_name) VALUES ('room', ${`r-${p.id}`}, ${p.id}, ${p.name.toLowerCase()})`;
      expect(await drawnDays.build('dato-falso', 'test', NOW)).toEqual(['2027-03-01', '2027-03-02', '2027-03-03']);
      expect(await drawnDays.build('dato-falso', 'test', NOW)).toEqual([]);
      const rows = await db.sql<Array<{ day: string; cards: unknown }>>`SELECT day::text AS day, cards FROM dato_falso_days ORDER BY day`;
      const cards = rows.flatMap((r) => dayCardsSchema.parse(r.cards).cards.map((c) => ({ day: r.day, card: c })));
      expect(cards).toHaveLength(30);
      const rooms = new Set(room.map((p) => p.id));
      expect(cards.some((c) => rooms.has(c.card.player.id))).toBe(false);
      const ledger = await db.sql<Array<{ day: string; id: string }>>`SELECT day::text AS day, player_id AS id FROM dato_falso_ledger WHERE side = 'daily'`;
      expect(ledger.map((r) => `${r.day}|${r.id}`).sort()).toEqual(cards.map((c) => `${c.day}|${c.card.player.id}`).sort());
    });

    it('keeps the good cards of a day, but not one about a footballer the rooms or another day got meanwhile', async () => {
      const [row] = await DATO_FALSO.rows(db.sql as never, ['2027-03-01'], '2027-03-01');
      const before = dayCardsSchema.parse(row!.content).cards;
      const [items] = await DATO_FALSO.items(db.sql as never, [row!]);
      const kept = new Map([['2027-03-01', { row: row!, keys: new Set(items!.filter((_, i) => i !== 0).map((i) => i.key)) }]]);
      const [room, other] = [before[4]!.player, before[8]!.player];
      await db.sql`INSERT INTO dato_falso_ledger (side, card_id, player_id, player_name) VALUES ('room', 'late', ${room.id}, ${room.name.en!.toLowerCase()})`;
      const moved = { cards: before.map((c, i) => (i === 0 ? before[8]! : { ...c, player: { ...c.player, id: `00000000-0000-4000-8000-00000098000${i}`, name: text(`Somebody Else ${i}`) } })) };
      await db.sql`INSERT INTO dato_falso_days (day, number, content_version, cards) VALUES ('2027-03-03', 1, 1, ${db.sql.json(moved as never)})`;
      const [again] = await DATO_FALSO.rows(db.sql as never, ['2027-03-01'], '2027-03-01', undefined, new Set([items![0]!.key]), kept);
      const after = dayCardsSchema.parse(again!.content).cards;
      expect(after.flatMap((c, i) => (JSON.stringify(c) === JSON.stringify(before[i]) ? [i] : []))).toEqual([1, 2, 3, 5, 6, 7, 9]);
      expect(after.some((c) => c.player.id === room.id || c.player.id === other.id)).toBe(false);
      expect(after[0]!.player.id === before[0]!.player.id && after[0]!.category === before[0]!.category).toBe(false);
    });

    it('makes one stored day again, never today or tomorrow, and puts back exactly what was there', async () => {
      await switchTo('days.dato-falso.ahead', 4);
      expect(await drawnDays.build('dato-falso', 'test', NOW)).toHaveLength(5);
      const everything = async () => (await db.sql<Array<{ all: string }>>`
        SELECT (SELECT jsonb_agg(to_jsonb(d) - 'updated_at' ORDER BY day)::text FROM dato_falso_days d) || (SELECT jsonb_agg(to_jsonb(l) ORDER BY side, card_id)::text FROM dato_falso_ledger l) AS all`)[0]!.all;
      const versions = async () => new Map((await db.sql<Array<{ day: string; v: string }>>`SELECT day::text AS day, content_version::text AS v FROM dato_falso_days`).map((r) => [r.day, r.v]));
      const [start, before] = [await everything(), await versions()];
      for (const day of ['2027-03-01', '2027-03-02']) await expect(planDays('dato-falso', { from: day, to: day, again: true, now: NOW })).rejects.toThrow('today and tomorrow stay');
      const { plan } = await planDays('dato-falso', { from: '2027-03-04', to: '2027-03-04', again: true, now: NOW });
      expect(await judgeDays(plan, NOW)).toContain('got 1 days to read');
      expect(await loadDays(plan, 1, NOW)).toEqual([{ day: '2027-03-04', done: false, why: 'not read by the judge yet' }]);
      expect(await everything()).toBe(start);
      plan.days[0]!.state = 'good';
      const d = plan.days[0]!;
      await expect(loadDays({ ...plan, days: [{ ...d, day: '20270304', after: { ...d.after, day: '20270304' } }] }, 1, NOW)).rejects.toThrow('not written as YYYY-MM-DD');
      expect(await everything()).toBe(start);
      expect(await loadDays(plan, 1, NOW)).toEqual([{ day: '2027-03-04', done: true, why: 'made again' }]);
      expect([...await versions()].filter(([day, v]) => before.get(day) !== v).map(([day]) => day)).toEqual(['2027-03-04']);
      expect(await db.sql`SELECT 1 FROM dato_falso_ledger WHERE side = 'daily' AND day = '2027-03-04'`).toHaveLength(10);
      // The last row it writes comes after midnight: nothing of it stays, and the day is as it was.
      const [remade, late] = [await everything(), { done: async () => { vi.setSystemTime(new Date('2027-03-03T15:00:00Z')); } }];
      vi.useFakeTimers({ toFake: ['Date'], now: NOW });
      try {
        expect(await undoPlan('dato-falso', plan.id, true, undefined, late)).toMatchObject([{ done: false, why: expect.stringContaining('too late') }]);
        expect(await everything()).toBe(remade);
        vi.setSystemTime(NOW);
        expect(await undoPlan('dato-falso', plan.id, true)).toMatchObject([{ done: true }]);
        expect(await everything()).toBe(start);
        expect(await loadDays(plan, 1, undefined, late)).toMatchObject([{ done: false, why: expect.stringContaining('too late') }]);
        expect(await everything()).toBe(start);
      } finally { vi.useRealTimers(); }
      await db.sql`DELETE FROM harness.replaced_days WHERE game = 'dato-falso'`;
    });

    it('sees a true claim that was corrected, and a false one that turned out true', async () => {
      const rows = await DATO_FALSO.rows(db.sql as never, ['2027-03-01', '2027-03-02'], '2027-03-01');
      expect(await wrongIn(DATO_FALSO, rows)).toEqual([]);
      const card = dayCardsSchema.parse(rows[0]!.content).cards.find((c) => c.category === 'clubs')!;
      const [right, wrong] = [card.options.find((_, i) => i !== card.fake)!, card.options[card.fake]!].map((o) => w.clubs.find((c) => text(c.name).en === o.label.en)!);
      await neverPlayedFor(db.sql, card.player.id, right!);
      await db.sql`INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref) SELECT judge_version_id, definition_id, ${card.player.id}, 'invented' FROM football_grid_criterion_players cp JOIN football_grid_criterion_definitions d ON d.id = cp.definition_id WHERE d.entity_ref = ${wrong!.ref} LIMIT 1`;
      const said = async () => (await wrongIn(DATO_FALSO, rows)).map(([day, what]) => [day, what.sort()]);
      // The answer set alone does not make a false claim true: his page has to have it too.
      expect(await said()).toEqual([['2027-03-01', [expect.stringContaining(`“${right!.name}” is given as true`)]]]);
      await db.sql`UPDATE football_grid_sheets SET sheet = jsonb_set(sheet, '{clubs}', (sheet->'clubs') || ${db.sql.json([`2018-2020 ${wrong!.name} [12 league games]`])}) WHERE key = ${`player:${card.player.id}`}`;
      const both = (await said())[0]![1] as string[];
      expect(both).toHaveLength(2);
      // Without his page nothing can be said of his card.
      const { unseen } = await held(DATO_FALSO, rows);
      await db.sql`DELETE FROM football_grid_sheets WHERE key = ${`player:${card.player.id}`}`;
      expect(await held(DATO_FALSO, rows)).toEqual({ wrong: new Map(), unseen: unseen + 1 });
      expect(both).toEqual(expect.arrayContaining([expect.stringContaining(`“${right!.name}” is given as true`), expect.stringContaining(`“${wrong!.name}” is given as the false one`)]));
    });
  });

  describe('Connections', () => {
    const w = universe(20, 400, 7, 4);
    const more = [...honoursOf(w), ...landsOf(w), ...managersOf(w)];
    beforeAll(async () => {
      await storeUniverse(db.sql, w, more);
      await storeCareers(db.sql, w, more);
      await db.sql`DELETE FROM room_pool WHERE game = 'conexiones'`;
      const groups = linkTexts(w).map((l) => ({ key: l.key, link: l.text }));
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('conexiones', 'cx-r1', 'easy', 'cx-r1', ${db.sql.json({ groups } as never)})`;
    });
    beforeEach(async () => {
      await db.sql`DELETE FROM conexiones_days`;
      await db.sql`DELETE FROM conexiones_ledger`;
      await switchTo('days.conexiones.ahead', 2);
      await switchTo('days.conexiones.store', true);
    });

    it('takes the ledger along when a spare day comes nearer', () => goesWithItsLedger('conexiones', CONEXIONES, 'conexiones_ledger'));

    it('stores nothing while its switch is off', async () => {
      await switchTo('days.conexiones.store', false);
      expect(await drawnDays.build('conexiones', 'test', NOW)).toEqual([]);
    });

    it('stores whole boards that the hand loader would accept next to the rooms, and enters them in the ledger', async () => {
      for (const c of w.clubs) for (const p of w.players.filter((x) => x.clubs.includes(c.ref)).slice(0, 4)) {
        await db.sql`INSERT INTO conexiones_ledger (side, board_id, group_id, link_key, player_id, player_name) VALUES ('room', ${`r-${c.key}`}, ${`r-${c.key}-g`}, ${c.ref}, ${p.id}, ${p.name.toLowerCase()}) ON CONFLICT DO NOTHING`;
      }
      expect(await drawnDays.build('conexiones', 'test', NOW)).toEqual(['2027-03-01', '2027-03-02', '2027-03-03']);
      expect(await drawnDays.build('conexiones', 'test', NOW)).toEqual([]);
      const rows = await db.sql<Array<{ day: string; board: unknown }>>`SELECT day::text AS day, board FROM conexiones_days ORDER BY day`;
      const boards = rows.map((r) => dayBoardSchema.parse(r.board).board);
      await refuseOverlap(db.sql, 'daily', boards);
      const people = boards.flatMap((b) => b.tiles.map((t) => t.player));
      expect(new Set(people).size).toBe(48);
      const ledger = await db.sql<Array<{ id: string }>>`SELECT board_id || group_id || player_id AS id FROM conexiones_ledger WHERE side = 'daily'`;
      expect(ledger.map((r) => r.id).sort()).toEqual(boards.flatMap(ledgerRows).map((r) => `${r.board_id}${r.group_id}${r.player_id}`).sort());
    });

    it('makes a board that was turned down again with nobody under the same link', async () => {
      const make = (avoid?: Set<string>) => { let seed = 5; return CONEXIONES.rows(db.sql as never, ['2027-03-01'], '2027-03-01', () => (seed += 1), avoid); };
      const seats = async (rows: Awaited<ReturnType<typeof make>>) => (await CONEXIONES.items(db.sql as never, rows))[0]![0]!.key;
      const first = await seats(await make());
      expect(await seats(await make())).toBe(first);
      expect(first.split('\n')).toHaveLength(16);
      const again = (await seats(await make(new Set([first])))).split('\n');
      expect(again).toHaveLength(16);
      expect(again.filter((s) => first.split('\n').includes(s))).toEqual([]);
    });

    it('sees whoever is under a link his career rules out', async () => {
      const rows = await CONEXIONES.rows(db.sql as never, ['2027-03-01', '2027-03-02'], '2027-03-01');
      expect(await held(CONEXIONES, rows)).toEqual({ wrong: new Map(), factKeys: new Map(), unseen: 0 });
      const board = dayBoardSchema.parse(rows[1]!.content).board;
      const group = board.groups.find((g) => g.key.startsWith('club:'))!;
      const [tile, club] = [board.tiles.find((t) => t.id === group.members[0])!, w.clubs.find((c) => c.ref === group.key || c.key === group.key.slice(5))!];
      await neverPlayedFor(db.sql, tile.player, club);
      expect(await wrongIn(CONEXIONES, rows)).toEqual([['2027-03-02', [expect.stringContaining(`${tile.name.en} is under “${group.link.en}”`)]]]);
      await db.sql`DELETE FROM football_grid_sheets WHERE key = ${`player:${tile.player}`}`;
      expect((await held(CONEXIONES, rows)).unseen).toBe(1);
    });
  });

  describe('Minesweeper', () => {
    const w = universe(12, 400, 7, 4);
    const more = [...honoursOf(w), ...landsOf(w), ...managersOf(w), ...w.players.slice(0, 6).map((p) => mateListOf(p, w.players))];
    const people = w.players.slice(0, 260);
    const card = (i: number) => ({ id: String(5_000_000 + i), name: people[i]!.name, img: `/buscaminas/v1/p/${5_000_000 + i}.webp` });
    // One day a person loaded long ago, with more cards a round than a real one has.
    const rounds = askedClaims(w).map((c, r) => {
      const fit = people.flatMap((p, i) => (c.fits(p) ? [i] : [])).slice(0, 40);
      const not = people.flatMap((p, i) => (!c.fits(p) && i % 9 === r % 9 ? [i] : []));
      return { id: `r${r}`, difficulty: 'easy', prompt: c.text, cards: [...fit, ...not].map(card), fit: fit.map((i) => card(i).id) };
    });
    beforeAll(async () => {
      await storeUniverse(db.sql, w, more);
      await storeCareers(db.sql, w, more);
      await db.sql`DELETE FROM conexiones_days`;
      await db.sql`DELETE FROM room_pool WHERE game = 'conexiones'`;
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('conexiones', 'cx-r1', 'easy', 'cx-r1', ${db.sql.json({ groups: linkTexts(w).map((l) => ({ key: l.key, link: l.text })) } as never)})`;
    });
    beforeEach(async () => {
      await db.sql`DELETE FROM buscaminas_days`;
      await db.sql`DELETE FROM duel_pool WHERE game = 'buscaminas'`;
      const board = { rounds: rounds.map(({ fit: _, ...r }) => r) };
      await db.sql`INSERT INTO buscaminas_days (day, number, content_version, board, answers) VALUES ('2026-10-05', 1, 1, ${db.sql.json(board as never)}, ${db.sql.json(Object.fromEntries(rounds.map((r) => [r.id, r.fit])) as never)})`;
      await switchTo('days.buscaminas.ahead', 1);
      await switchTo('days.buscaminas.store', true);
    });

    it('stores nothing while its switch is off', async () => {
      await switchTo('days.buscaminas.store', false);
      expect(await drawnDays.build('buscaminas', 'test', NOW)).toEqual([]);
    });

    it('stores a board without the answers, the answers beside it, and nothing the duels ask', async () => {
      const duel = rounds.slice(0, 8);
      for (const [i, r] of duel.entries()) await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('buscaminas', ${`d${i}`}, 'easy', ${`d-${i}`}, ${db.sql.json({ prompt: r.prompt } as never)})`;
      expect(await drawnDays.build('buscaminas', 'test', NOW)).toEqual(['2027-03-01', '2027-03-02']);
      expect(await drawnDays.build('buscaminas', 'test', NOW)).toEqual([]);
      const stored = await db.sql<Array<{ day: string; board: Record<string, never[]>; answers: Record<string, string[]> }>>`SELECT day::text AS day, board, answers FROM buscaminas_days WHERE day > '2027-01-01' ORDER BY day`;
      const asks = new Set<string>();
      for (const row of stored) {
        expect(JSON.stringify(row.board)).not.toContain('"ok"');
        const made = (row.board as unknown as { rounds: Array<{ id: string; prompt: { en: string }; cards: Array<{ id: string }> }> }).rounds;
        expect(made).toHaveLength(20);
        expect(Object.keys(row.answers).sort()).toEqual(made.map((r) => r.id).sort());
        for (const r of made) {
          expect(r.cards).toHaveLength(16);
          expect(row.answers[r.id]!.filter((id) => r.cards.some((c) => c.id === id))).toHaveLength(12);
          asks.add(r.prompt.en);
        }
      }
      // No claim on both days, and none from the duels.
      expect(asks.size).toBe(40);
      expect(duel.filter((r) => asks.has(r.prompt.en))).toEqual([]);
    });

    it('keeps the good rounds of a day, but not one the duels or another day ask meanwhile', async () => {
      const [row] = await BUSCAMINAS.rows(db.sql as never, ['2027-03-01'], '2027-03-01');
      const [items] = await BUSCAMINAS.items(db.sql as never, [row!]);
      const roundsOf = (r: typeof row) => (r!.content as { rounds: Array<{ prompt: { en: string } }> }).rounds;
      const before = roundsOf(row);
      const kept = new Map([['2027-03-01', { row: row!, keys: new Set(items!.filter((_, i) => i !== 0).map((i) => i.key)) }]]);
      await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('buscaminas', 'late', 'easy', 'late', ${db.sql.json({ prompt: before[4]!.prompt } as never)})`;
      await db.sql`INSERT INTO buscaminas_days (day, number, content_version, board, answers) VALUES ('2027-03-03', 1, 1, ${db.sql.json({ rounds: [{ ...before[9]!, id: 'x' }] } as never)}, '{"x": []}')`;
      const [again] = await BUSCAMINAS.rows(db.sql as never, ['2027-03-01'], '2027-03-01', undefined, new Set([items![0]!.key]), kept);
      const after = roundsOf(again);
      expect(after.flatMap((r, i) => (JSON.stringify(r) === JSON.stringify(before[i]) ? [] : [i]))).toEqual([0, 4, 9]);
      expect(after.map((r) => r.prompt.en).filter((en) => [0, 4, 9].some((i) => before[i]!.prompt.en === en))).toEqual([]);
      const said = (await BUSCAMINAS.items(db.sql as never, [again!]))[0]!.map((i) => i.text);
      expect(said.filter((t, i) => t === items![i]!.text)).toHaveLength(17);
    });

    it('never deals a claim that lacks a language', async () => {
      const board = { rounds: rounds.map(({ fit: _, ...r }, i) => (i < 8 ? { ...r, prompt: { ...r.prompt, ar: undefined } } : r)) };
      await db.sql`UPDATE buscaminas_days SET board = ${db.sql.json(board as never)}`;
      expect(await drawnDays.build('buscaminas', 'test', NOW)).toHaveLength(2);
      const [out] = await db.sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM buscaminas_days, jsonb_array_elements(board->'rounds') r
         WHERE day > '2027-01-01' AND (SELECT count(*) FROM jsonb_object_keys(r->'prompt')) < 12`;
      expect(out!.n).toBe(0);
    });

    it('sees a card that counts as right though it never was, and deals it no more', async () => {
      await db.sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'hurt.auto'`;
      try {
        const rows = await BUSCAMINAS.rows(db.sql as never, ['2027-03-03', '2027-03-04'], '2027-03-01');
        expect(await wrongIn(BUSCAMINAS, rows)).toEqual([]);
        type Rounds = { rounds: Array<{ id: string; prompt: { en: string }; cards: Array<{ id: string; name: string }> }> };
        const round = (rows[0]!.content as Rounds).rounds.find((r) => /^Played for \S+ FC$/.test(r.prompt.en))!;
        const right = (rows[0]!.apart!.answers as Record<string, string[]>)[round.id]![0]!;
        const club = w.clubs.find((c) => round.prompt.en === `Played for ${c.name}`)!;
        await neverPlayedFor(db.sql, people[Number(right) - 5_000_000]!.id, club);
        // A question none of today's claims answers is counted, never taken for right.
        const odd = structuredClone(rows) as unknown as Array<{ content: Rounds }>;
        const { unseen } = await held(BUSCAMINAS, rows);
        const sure = odd[1]!.content.rounds.find((r) => /^Played for \S+ FC$/.test(r.prompt.en))!;
        sure.prompt.en = 'Played for Nobody Knows FC';
        expect((await held(BUSCAMINAS, odd)).unseen).toBe(unseen + 1);
        const [[day, what]] = await wrongIn(BUSCAMINAS, rows) as [[string, string[]]];
        expect(day).toBe('2027-03-03');
        expect(what).toContainEqual(expect.stringContaining(`“${round.prompt.en}”`));
        const again = await BUSCAMINAS.rows(db.sql as never, ['2027-03-03', '2027-03-04'], '2027-03-01');
        expect(await wrongIn(BUSCAMINAS, again)).toEqual([]);
      } finally {
        await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
      }
    });
  });

  describe('Top 10', () => {
    // Its own release: here no two footballers may have the same name.
    const TEN = '2026-01-02-invented';
    const men = Array.from({ length: 140 }, (_, i) => ({ id: uuid(600_000 + i), name: `${word(i)} ${word(143 - i)}ov` }));
    const waiting = (from: number, over: { kind?: string; eids?: string[] } = {}) => ({
      kind: over.kind ?? 'player', tier: 'medium', title: text(`Invented ten ${from}`), note: null, asOf: null,
      slots: (over.eids ?? men.slice(from, from + 10).map((p) => p.id)).map((eid, i) => ({ eid, figure: { value: 40 - i, unit: 'goals' } })),
    });
    const wait = (key: string, list: object) => db.sql`INSERT INTO harness.top_lists (topic_key, family, about, list) VALUES (${key}, ${key.split('-')[0]!}, ${db.sql.array([`league:${key}`])}, ${db.sql.json(list as never)})`;
    const enter = (side: string, key: string, eids: string[]) => db.sql`INSERT INTO tenable_content_ledger (side, list_id, topic_key, kind, eids) VALUES (${side}, ${key}, ${key}, 'player', ${db.sql.array(eids)})`;
    const eidsAt = (from: number) => men.slice(from, from + 10).map((p) => p.id);
    const callBad = (key: string) => db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('tenable', 'waiting', ${key}, 'bad', 'Test', 'topten-test')`;
    const days = () => db.sql<Array<{ day: string; number: number; list: unknown }>>`SELECT day::text AS day, number, list FROM tenable_days ORDER BY day`;
    beforeAll(async () => {
      await db.sql`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES (${TEN}, 'invented-ten', 1, ${men.length}) ON CONFLICT DO NOTHING`;
      await db.sql`INSERT INTO wordgame_players ${db.sql(men.map((p) => ({ release_id: TEN, pid: p.id, name: p.name, game_name: p.name.toLowerCase(), fame: 50, aliases: [] as string[] })))} ON CONFLICT DO NOTHING`;
    });
    beforeEach(async () => {
      for (const t of ['tenable_days', 'tenable_content_ledger', 'harness.top_lists']) await db.sql`DELETE FROM ${db.sql(t)}`;
      await db.sql`DELETE FROM room_pool WHERE game = 'tenable'`;
      await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'topten-test'`;
      const stored = { ...waiting(0), id: 'stored', topicKey: 'stored', release: TEN, matcher: 1 };
      await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES ('2027-03-02', 142, 1, ${db.sql.json(stored as never)})`;
      for (const [i, key] of ['a-1', 'b-1', 'c-1', 'd-1', 'e-1'].entries()) await wait(key, waiting(20 + i * 10));
      await switchTo('days.tenable.ahead', 4);
      await switchTo('days.tenable.store', true);
    });

    it('stores nothing while its switch is off', async () => {
      await switchTo('days.tenable.store', false);
      expect(await drawnDays.build('tenable', 'test', NOW)).toEqual([]);
      expect(await days()).toHaveLength(1);
    });

    it('gives each missing day a waiting list the game can read, and enters it in the ledger', async () => {
      expect(await drawnDays.build('tenable', 'test', NOW)).toEqual(['2027-03-01', '2027-03-03', '2027-03-04', '2027-03-05']);
      expect(await drawnDays.build('tenable', 'test', NOW)).toEqual([]);
      const made = (await days()).filter((d) => d.day !== '2027-03-02').map((d) => ({ ...d, list: tenableListSchema.parse(d.list) }));
      expect(new Set(made.map((d) => d.list.topicKey)).size).toBe(4);
      expect(made.every((d) => d.list.release === TEN)).toBe(true);
      expect(await db.sql`SELECT day::text AS day, topic_key AS topic, side, eids FROM tenable_content_ledger ORDER BY day`)
        .toEqual(made.map((d) => ({ day: d.day, topic: d.list.topicKey, side: 'day', eids: d.list.slots.map((s) => s.eid) })));
    });

    it('never takes a used topic, a list a room could give away, one taken out or one with a name the game does not know', async () => {
      await enter('day', 'a-1', eidsAt(120));
      await enter('room', 'r-1', [...eidsAt(30).slice(0, 4), ...eidsAt(110).slice(0, 6)]);
      await db.sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = 'c-1'`;
      await db.sql`DELETE FROM harness.top_lists WHERE topic_key = 'd-1'`;
      await wait('d-1', waiting(0, { eids: [...eidsAt(50).slice(0, 9), '00000000-0000-4000-8000-00000000dead'] }));
      expect(await drawnDays.build('tenable', 'test', NOW)).toEqual(['2027-03-01']);
      expect((await days()).map((d) => tenableListSchema.parse(d.list).topicKey)).toEqual(['e-1', 'stored']);
    });

    it('shows the waiting lists in HQ, and leaves out one the team calls bad there', async () => {
      await db.sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = 'c-1'`;
      await enter('day', 'a-1', eidsAt(120));
      expect((await SHELVES.waiting.groups('tenable')).map((g) => [g.key, g.live, g.off]).sort()).toEqual([['a', 0, 1], ['b', 1, 0], ['c', 0, 1], ['d', 1, 0], ['e', 1, 0]]);
      // Every level once, however many lists it has.
      await db.sql`UPDATE harness.top_lists SET family = 'e' WHERE topic_key = 'd-1'`;
      expect((await SHELVES.waiting.groups('tenable')).find((g) => g.key === 'e')).toMatchObject({ live: 2, split: [{ name: 'medium', n: 2 }] });
      await db.sql`UPDATE harness.top_lists SET family = 'd' WHERE topic_key = 'd-1'`;
      const page = await SHELVES.waiting.items('tenable', { page: 0 });
      expect(page.items.map((i) => [i.id, i.live])).toEqual([['b-1', true], ['d-1', true], ['e-1', true], ['a-1', false], ['c-1', false]]);
      expect(page.items[0]!.lines[0]!.text).toBe(`1. ${men[30]!.name} 40`);
      expect((await SHELVES.waiting.items('tenable', { group: 'd', page: 0 })).items.map((i) => i.id)).toEqual(['d-1']);
      await callBad('d-1');
      const rows = await TOP_TEN.rows(db.sql as never, ['2027-03-01', '2027-03-03', '2027-03-04'], '2027-03-01', () => 5);
      // What can never become a day is not counted as waiting: called bad, or given away by a room.
      await enter('room', 'r-1', [...eidsAt(30).slice(0, 4), ...eidsAt(110).slice(0, 6)]);
      const now = await SHELVES.waiting.items('tenable', { page: 0 });
      expect(now.items.map((i) => [i.id, i.live])).toEqual([['e-1', true], ['a-1', false], ['b-1', false], ['c-1', false], ['d-1', false]]);
      expect(now.items.map((i) => i.note).slice(2)).toEqual([expect.stringContaining('room list'), 'Taken out', 'The team called it bad']);
      expect(rows.map((r) => tenableListSchema.parse(r.content).topicKey).sort()).toEqual(['b-1', 'e-1']);
    });

    it('says for which languages the rooms have the fewest lists of a level', async () => {
      const add = (id: string, level: string, tags: string[]) => db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('tenable', ${id}, ${level}, ${id}, ${db.sql.json(waiting(20) as never)}, ${tags})`;
      for (const [id, level, tags] of [['h1', 'hard', ['player']], ['h2', 'hard', ['aud:all', 'player']], ['h3', 'hard', ['aud:ka', 'aud:ru']], ['e1', 'easy', ['player']]] as const) await add(id, level, [...tags]);
      const note = new Map((await SHELVES.room.groups('tenable')).map((g) => [g.key, g.note]));
      await db.sql`DELETE FROM room_pool WHERE game = 'tenable'`;
      expect(note.get('hard')).toMatch(/^Only 2 of them for Arabic, English, French and 7 more languages/);
      expect(note.get('easy')).toBe('');
    });

    it('stores no list that was corrected, taken out, called bad or given away since it was picked', async () => {
      const rows = await TOP_TEN.rows(db.sql as never, ['2027-03-01', '2027-03-03', '2027-03-04', '2027-03-05', '2027-03-06'], '2027-03-01');
      const spoilt = async () => { const gone = await TOP_TEN.spoilt!(db.sql as never, rows); return rows.filter((r) => gone.has(r.day)).map((r) => tenableListSchema.parse(r.content).topicKey).sort(); };
      expect(rows).toHaveLength(5);
      expect(await spoilt()).toEqual([]);
      const better = waiting(20);
      better.slots[0]!.figure.value = 41;
      await db.sql`UPDATE harness.top_lists SET list = ${db.sql.json(better as never)} WHERE topic_key = 'a-1'`;
      expect(await spoilt()).toEqual(['a-1']);
      await db.sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = 'b-1'`;
      await callBad('c-1');
      await enter('room', 'r-1', [...eidsAt(50).slice(0, 4), ...eidsAt(110).slice(0, 6)]);
      expect(await spoilt()).toEqual(['a-1', 'b-1', 'c-1', 'd-1']);
    });

    it('sees a stored list that was corrected, taken out or called bad, not one with a better title', async () => {
      const rows = await TOP_TEN.rows(db.sql as never, ['2027-03-01', '2027-03-03', '2027-03-04', '2027-03-05'], '2027-03-01');
      await db.sql`UPDATE harness.top_lists SET list = jsonb_set(list, '{title}', ${db.sql.json(text('A better title'))})`;
      const [byHand] = await days();
      expect(await wrongIn(TOP_TEN, [...rows, { day: byHand!.day, content: byHand!.list }])).toEqual([]);
      const key = rows.map((r) => tenableListSchema.parse(r.content).topicKey);
      await db.sql`UPDATE harness.top_lists SET list = jsonb_set(list, '{slots,0,figure,value}', '99') WHERE topic_key = ${key[0]!}`;
      await db.sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = ${key[1]!}`;
      await callBad(key[2]!);
      expect(await wrongIn(TOP_TEN, rows)).toEqual([[rows[0]!.day, [expect.stringContaining('corrected')]], [rows[1]!.day, [expect.stringContaining('taken out')]], [rows[2]!.day, [expect.stringContaining('called bad')]]]);
    });

    it('makes a day again when its list was taken out while the judge was reading, and stores the others', async () => {
      await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
      await db.sql`DELETE FROM harness.day_readings WHERE game = 'tenable'`;
      await switchTo('days.tenable.judge', true);
      try {
        expect(await drawnDays.build('tenable', 'test', NOW)).toEqual([]);
        const [read] = await db.sql<Array<{ id: string; made: Array<{ day: string; items: Array<{ key: string }> }> }>>`SELECT id, made FROM harness.day_readings WHERE game = 'tenable' AND status = 'reading'`;
        expect(read!.made).toHaveLength(4);
        const gone = read!.made[1]!;
        await db.sql`UPDATE harness.top_lists SET off_at = now() WHERE topic_key = ${gone.items[0]!.key}`;
        const answer = read!.made.map((m) => ({ id: `${m.day}:0`, verdict: 'good', reasons: [], right: 60, doubt: '', why: '' }));
        await db.sql`UPDATE harness.day_readings SET answer = ${db.sql.json(answer as never)} WHERE id = ${read!.id}`;
        const stored = read!.made.map((m) => m.day).filter((d) => d !== gone.day);
        expect(await drawnDays.build('tenable', 'test', NOW)).toEqual(stored);
        expect((await db.sql<Array<{ result: object }>>`SELECT result FROM harness.day_readings WHERE id = ${read!.id}`)[0]!.result).toEqual({ stored, kept: [], again: [] });
        // The fifth list takes the day.
        expect(await drawnDays.build('tenable', 'test', NOW)).toEqual([]);
        const [next] = await db.sql<Array<{ made: Array<{ day: string; items: Array<{ key: string }> }> }>>`SELECT made FROM harness.day_readings WHERE game = 'tenable' AND status = 'reading'`;
        expect(next!.made.map((m) => m.day)).toEqual([gone.day]);
        expect(next!.made[0]!.items[0]!.key).not.toBe(gone.items[0]!.key);
      } finally {
        await switchTo('days.tenable.judge', false);
        await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
        await db.sql`DELETE FROM harness.day_readings WHERE game = 'tenable'`;
      }
    });

    it('leaves a list the judge liked on its day when the day is made again', async () => {
      const days = ['2027-03-01', '2027-03-03', '2027-03-04'];
      const kept = new Map([['2027-03-04', { row: {} as never, keys: new Set(['c-1']) }]]);
      for (let seed = 1; seed <= 6; seed += 1) {
        const rows = await TOP_TEN.rows(db.sql as never, days, '2027-03-01', () => seed, new Set(), kept);
        expect(rows.map((r) => tenableListSchema.parse(r.content).topicKey)[2]).toBe('c-1');
        expect(rows).toHaveLength(3);
      }
    });

    it('puts another waiting list in the place of a wrong one, once, and puts the old one back', async () => {
      const { loadDays, planDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
      const DAY = '2027-03-03';
      const wrong = { ...waiting(100), id: 'wrong-1', topicKey: 'wrong-1', release: TEN, matcher: 1 };
      await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${DAY}, 143, 77, ${db.sql.json(wrong as never)})`;
      await enter('day', 'wrong-1', eidsAt(100));
      await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, tags, verdict, doubt, model) VALUES ('tenable', 'days', ${`${DAY}:0`}, 'invented', '[]', '{}', 'good', 'It is wrong', 'm') ON CONFLICT DO NOTHING`;
      const on = async (day: string) => (await days()).find((d) => d.day === day)! as { number: number; list: { topicKey: string } };
      const options = { from: DAY, to: DAY, again: true, other: true, now: NOW, seed: 4 };
      const { plan } = await planDays('tenable', options);
      const late = await planDays('tenable', { ...options, seed: 9 });
      expect(plan).toMatchObject({ other: true, left: [], days: [{ day: DAY, state: 'good' }] });
      expect((await on(DAY)).list.topicKey).toBe('wrong-1');
      expect(await loadDays(plan, 1, NOW)).toEqual([{ day: DAY, done: true, why: 'made again' }]);
      expect(await loadDays(plan, 1, NOW)).toEqual([{ day: DAY, done: false, why: 'in place already' }]);
      const now = await on(DAY);
      expect(now.number).toBe(143);
      expect(['a-1', 'b-1', 'c-1', 'd-1', 'e-1']).toContain(now.list.topicKey);
      expect(await db.sql`SELECT 1 FROM tenable_content_ledger WHERE day = ${DAY} AND topic_key = ${now.list.topicKey}`).toHaveLength(1);
      expect(await db.sql`SELECT 1 FROM harness.quality_readings WHERE game = 'tenable' AND item_id = ${`${DAY}:0`}`).toHaveLength(0);
      // A plan from before it.
      if (late.plan.days[0]!.after.contentVersion !== plan.days[0]!.after.contentVersion) expect((await loadDays(late.plan, 1, NOW))[0]).toMatchObject({ done: false });
      expect((await on('2027-03-02')).list.topicKey).toBe('stored');
      expect(await undoPlan('tenable', plan.id, true, NOW)).toEqual([{ day: DAY, done: true, why: 'its old self is back' }]);
      expect((await on(DAY)).list.topicKey).toBe('wrong-1');
      expect(await db.sql`SELECT doubt FROM harness.quality_readings WHERE game = 'tenable' AND item_id = ${`${DAY}:0`}`).toEqual([{ doubt: 'It is wrong' }]);
      expect(await undoPlan('tenable', plan.id, true, NOW)).toEqual([]);
    });

    it('shows the judge the title, the note, the ten names and the figures', async () => {
      const withNote = { ...waiting(120), note: text('An invented rule') };
      await db.sql`DELETE FROM harness.top_lists`;
      await wait('n-1', withNote);
      const rows = await TOP_TEN.rows(db.sql as never, ['2027-03-01'], '2027-03-01', () => 5);
      const [[item]] = await TOP_TEN.items(db.sql as never, rows) as [[{ key: string; text: string }]];
      const list = tenableListSchema.parse(rows[0]!.content);
      expect(item.key).toBe(list.topicKey);
      expect(item.text).toBe(`${list.title.en} (goals) | The note under the title: ${list.note!.en} | ${list.slots.map((s, i) => `${i + 1}. ${men.find((p) => p.id === s.eid)!.name} ${40 - i}`).join(', ')}`);
    });
  });
});

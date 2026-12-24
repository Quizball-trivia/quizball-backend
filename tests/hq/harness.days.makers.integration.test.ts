import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { askedClaims, COUNTRIES, honoursOf, inventedPlaces, landsOf, linkTexts, managersOf, mateListOf, RELEASE, storeCareers, storeUniverse, text, universe } from './daily-makers.fixtures.js';

/**
 * Opt-in, real PostgreSQL with every migration applied, filled with invented football:
 *   DAILY_MAKERS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; } }));
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { daysBeingRead, judgedDay, judgeSays, nextStep } = await import('../../src/modules/harness/harness.days.judge.js');
const { SHARED_PLAYER } = await import('../../src/modules/harness/harness.days.pairs.js');
const { dayBoardSchema } = await import('../../src/modules/conexiones/conexiones.rules.js');
const { ledgerRows, refuseOverlap } = await import('../../src/modules/conexiones/conexiones.seed.js');
const { dayCardsSchema } = await import('../../src/modules/dato-falso/dato-falso.rules.js');
const { sharedPlayerPackSchema } = await import('../../src/modules/room/games/shared-player/shared-player.engine.js');

const NOW = new Date('2027-03-01T15:00:00Z');
const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

describe.skipIf(!url)('daily makers on real Postgres', { timeout: 60_000 }, () => {
  const u = universe(40, 900);
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    await storeUniverse(db.sql, u);
    await storeCareers(db.sql, u, []);
    // What the judge does is tried on its own below.
    for (const game of ['shared-player', 'dato-falso', 'conexiones', 'buscaminas']) await switchTo(`days.${game}.judge`, false);
  });
  afterAll(async () => { if (db.sql) await db.sql.end(); });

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
    const reading = async () => (await db.sql<Array<{ id: string; status: string; error: string | null; result: { stored: string[]; again: Array<{ key: string }> } | null; made: Array<{ day: string; row?: object; items: Array<{ key: string }> }> }>>`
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
      const said = await judgedDay('shared-player', '2027-03-03');
      expect(said.size).toBe(10);
      expect(judgeSays(said.get(4)!)).toBe('Day Judge: good, about 60 of 100 would get it right.');
      expect((await judgedDay('shared-player', '2027-03-02')).size).toBe(0);
    });

    it('makes a day with a weak puzzle again without that puzzle', async () => {
      await build();
      await answer({ '2027-03-03:4': { verdict: 'weak', reasons: ['boring'], why: 'Nobody cares' }, '2027-03-04:0': { doubt: 'He never played there' } });
      expect(await build()).toEqual(['2027-03-01']);
      const out = (await reading()).result!.again.map((a) => a.key);
      expect(out).toHaveLength(2);
      expect(await build()).toEqual([]);
      const next = await reading();
      expect(next).toMatchObject({ status: 'reading', made: [{ day: '2027-03-03' }, { day: '2027-03-04' }] });
      expect(next.made.flatMap((m) => m.items.map((i) => i.key)).filter((k) => out.includes(k))).toEqual([]);
      await answer();
      expect(await build()).toEqual(['2027-03-03', '2027-03-04']);
    });

    it('knows which puzzle of a stored day the team called bad', async () => {
      await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES
        ('shared-player', 'days', '2027-03-02:2', 'bad', '{}', '', 'x', '[]', '{}', '', 'Tester', 'm1'), ('shared-player', 'days', '2027-03-02:3', 'good', '{}', '', 'x', '[]', '{}', '', 'Tester', 'm1')`;
      const { avoid, store } = await nextStep(db.sql as never, 'shared-player', SHARED_PLAYER, ['2027-03-01']);
      expect([...avoid!]).toEqual([[u.clubs[4]!.key, u.clubs[5]!.key].sort().join('|')]);
      expect(store).toEqual([]);
    });

    it('gives a reading up when the job failed, and makes the days again', async () => {
      await build();
      await db.sql`UPDATE harness.jobs SET status = 'failed', error = 'no seat left', finished_at = now() WHERE kind = 'day_judge'`;
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'failed', error: 'no seat left' });
      expect(await build()).toEqual([]);
      expect(await reading()).toMatchObject({ status: 'reading' });
      expect((await jobs()).map((j) => j.status)).toEqual(['failed', 'queued']);
      // Nobody has answered for a day.
      await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours' WHERE status = 'reading'`;
      expect(await build()).toEqual([]);
      expect((await jobs()).map((j) => j.status)).toEqual(['failed', 'cancelled']);
    });

    it('leaves a day alone that a person loaded while the judge was reading', async () => {
      await build();
      await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) SELECT '2027-03-03', 149, 7, pairs FROM shared_player_days WHERE day = '2027-03-02'`;
      await answer();
      expect(await build()).toEqual(['2027-03-01', '2027-03-04']);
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

    it('never deals a claim that lacks a language', async () => {
      const board = { rounds: rounds.map(({ fit: _, ...r }, i) => (i < 8 ? { ...r, prompt: { ...r.prompt, ar: undefined } } : r)) };
      await db.sql`UPDATE buscaminas_days SET board = ${db.sql.json(board as never)}`;
      expect(await drawnDays.build('buscaminas', 'test', NOW)).toHaveLength(2);
      const [out] = await db.sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM buscaminas_days, jsonb_array_elements(board->'rounds') r
         WHERE day > '2027-01-01' AND (SELECT count(*) FROM jsonb_object_keys(r->'prompt')) < 12`;
      expect(out!.n).toBe(0);
    });
  });
});

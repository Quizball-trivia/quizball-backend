import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { inventedPlaces, neverPlayedFor, RELEASE, storeCareers, storeUniverse, text, universe } from './daily-makers.fixtures.js';

/** Opt-in, like harness.days.hurt.integration.test.ts: DAILY_MAKERS_TEST_DATABASE_URL, every migration applied. Never at the same time as the others. */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { hurtDays, look, work } = await import('../../src/modules/harness/harness.days.hurt.js');
const { SHARED_PLAYER } = await import('../../src/modules/harness/harness.days.pairs.js');
const { sharedPlayerPackSchema } = await import('../../src/modules/room/games/shared-player/shared-player.engine.js');

const NOW = new Date('2027-03-01T15:00:00Z');
const DAYS = ['2027-03-04', '2027-03-05', '2027-03-06'];
const GAME = 'shared-player';

describe.skipIf(!url)('a stored Played for Both day whose footballer was corrected, the whole way, on real Postgres', { timeout: 90_000 }, () => {
  const u = universe(40, 900);
  let switches: Array<{ key: string; value: unknown }> = [];
  const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const stored = async (day: string) => sharedPlayerPackSchema.parse((await db.sql<Array<{ pairs: object }>>`SELECT pairs FROM shared_player_days WHERE day = ${day}`)[0]!.pairs);
  /** A pair as the rooms keep them: every club once, the first three footballers accepted. */
  const pair = (i: number) => {
    const side = (c: (typeof u.clubs)[number]) => ({ key: c.key, label: text(c.name), crest: `club:${c.name}` });
    const [a, b] = [u.clubs[i * 2]!, u.clubs[i * 2 + 1]!];
    return { id: `invented-${i}`, release: RELEASE, a: side(a), b: side(b), accepted: u.players.slice(0, 3).map((p) => p.id), examples: 3 };
  };
  /** The Day Judge reads the new day and calls every item good, as in harness.days.hurt.integration.test.ts. */
  const judgeSaysGood = () => db.sql.begin(async (tx) => {
    const [r] = await tx<Array<{ id: string; items: Array<{ id: string }> }>>`SELECT r.id, j.input->'items' AS items FROM harness.day_readings r JOIN harness.jobs j ON j.input->>'reading' = r.id::text WHERE r.answer IS NULL ORDER BY r.created_at DESC LIMIT 1`;
    await tx`UPDATE harness.day_readings SET answer = ${tx.json(r!.items.map((i) => ({ id: i.id, verdict: 'good', reasons: [], right: 50, doubt: '', why: 'invented' })))} WHERE id = ${r!.id}`;
    await tx`UPDATE harness.jobs SET status = 'done' WHERE input->>'reading' = ${r!.id}`;
  });
  const only = async () => { const { days } = await hurtDays.board(NOW); expect(days).toHaveLength(1); return days[0]!; };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    switches = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%' OR key LIKE 'hurt.%'`;
  });
  beforeEach(async () => {
    await storeUniverse(db.sql, u);
    await storeCareers(db.sql, u, []);
    // The footballer list in use is the one a word game's days were made from.
    await db.sql`DELETE FROM name_chain_days WHERE day = '2027-02-01'`;
    await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: RELEASE, seed: 1 })})`;
    for (const t of ['shared_player_days', 'harness.replaced_days', 'harness.day_readings', 'harness.hurt_days']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
    await db.sql`DELETE FROM harness.policies WHERE key IN ('hurt.looks', 'days.hurt.tomorrow')`;
    await db.sql`DELETE FROM room_pool WHERE game = 'shared_player'`;
    for (let i = 10; i < 20; i += 1) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', ${`r${i}`}, 'easy', ${`fp-${i}`}, ${db.sql.json(pair(i) as never)})`;
    await switchTo('hurt.auto', false);
    await switchTo('days.shared-player.store', true);
    await switchTo('days.shared-player.judge', false);
    // An older stored day names the footballer list the game is on.
    await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES ('2027-02-20', 90, 1, ${db.sql.json({ release: RELEASE, pairs: Array.from({ length: 10 }, (_, i) => pair(i)) } as never)})`;
    const rows = await SHARED_PLAYER.rows(db.sql as never, DAYS, '2027-03-01');
    for (const [i, r] of rows.entries()) await db.sql`INSERT INTO shared_player_days (day, number, content_version, pairs) VALUES (${r.day}, ${100 + i}, ${i + 1}, ${db.sql.json(r.content as never)})`;
  });
  afterAll(async () => {
    if (!db.sql) return;
    await db.sql`DELETE FROM name_chain_days WHERE day = '2027-02-01'`;
    await db.sql`DELETE FROM room_pool WHERE game = 'shared_player'`;
    for (const t of ['shared_player_days', 'harness.replaced_days', 'harness.day_readings', 'harness.hurt_days']) await db.sql.unsafe(`DELETE FROM ${t}`);
    for (const s of switches) await switchTo(s.key, s.value);
    await db.sql.end();
  });

  it('finds the day the night after the footballer was corrected, writes its row, makes that day again and finds nothing more', async () => {
    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 0 });
    expect(await db.sql`SELECT count(*)::int AS n FROM harness.hurt_days`).toEqual([{ n: 0 }]);

    // The man shown first in a pair of the second day turns out never to have played for one of its clubs.
    const pair = (await stored(DAYS[1]!)).pairs[0]!;
    const [man, club] = [u.players.find((p) => p.id === pair.accepted[0])!, u.clubs.find((c) => c.key === pair.b.key)!];
    await neverPlayedFor(db.sql, man.id, club);

    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 1 });
    const found = await only();
    expect(found).toMatchObject({ game: GAME, day: DAYS[1], state: 'found', canRemake: true });
    expect(found.what.join()).toContain(man.name);
    expect(await db.sql`SELECT game, day::text AS day, state FROM harness.hurt_days`).toEqual([{ game: GAME, day: DAYS[1], state: 'found' }]);

    await switchTo('hurt.auto', true);
    const before = await stored(DAYS[1]!);
    await hurtDays.ask(found, 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('judge') });
    await judgeSaysGood();
    await work(NOW);
    expect(await only()).toMatchObject({ day: DAYS[1], state: 'done', canUndo: true });
    const after = await stored(DAYS[1]!);
    expect(after).not.toEqual(before);
    const shown = after.pairs.filter((p) => [p.a.key, p.b.key].includes(club.key)).flatMap((p) => p.accepted.slice(0, p.examples));
    expect(shown).not.toContain(man.id);
    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 0 });
    expect(await db.sql`SELECT day::text AS day, state FROM harness.hurt_days`).toEqual([{ day: DAYS[1], state: 'done' }]);
  });
});

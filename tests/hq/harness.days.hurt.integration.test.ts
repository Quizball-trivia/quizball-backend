import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { candidateItem, inventedGoal, keyOf } from './minuto-hq.fixtures.js';
import { tournament } from './race.fixtures.js';
import { honoursOf, inventedPlaces, landsOf, linkTexts, managersOf, neverPlayedFor, RELEASE, storeCareers, storeUniverse, text, universe } from './daily-makers.fixtures.js';

/** Opt-in, like harness.days.remake.integration.test.ts: DAILY_MAKERS_TEST_DATABASE_URL, every migration applied. Never at the same time as the others. */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { factsOf, hurtDays, look, work } = await import('../../src/modules/harness/harness.days.hurt.js');
const { planDays, REMADE_GAMES, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { raceRows } = await import('../../src/modules/harness/harness.days.race.js');
const { clearRaceTournamentCache } = await import('../../src/modules/room/games/football-race/football-race.releases.js');
const { drawnDays, played } = await import('../../src/modules/harness/harness.days.drawn.js');
const { CONEXIONES } = await import('../../src/modules/harness/harness.days.connections.js');
const { dayBoardSchema } = await import('../../src/modules/conexiones/conexiones.rules.js');

const NOW = new Date('2027-03-01T15:00:00Z');
/** The same day at half past four in the morning in Georgia. */
const NIGHT = new Date('2027-03-01T00:30:00Z');
const GAME = 'conexiones';

describe.skipIf(!url)('stored days with an old mistake, on real Postgres', { timeout: 90_000 }, () => {
  const w = universe(20, 400, 7, 4);
  const more = [...honoursOf(w), ...landsOf(w), ...managersOf(w)];
  let switches: Array<{ key: string; value: unknown }> = [];
  const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const versions = async () => new Map((await db.sql<Array<{ day: string; v: string }>>`SELECT day::text AS day, content_version::text AS v FROM conexiones_days`).map((r) => [r.day, r.v]));
  /** Every stored day and all that is written down beside it. */
  const everything = async () => (await db.sql<Array<{ all: string }>>`
    SELECT (SELECT jsonb_agg(to_jsonb(d) - 'updated_at' ORDER BY day)::text FROM conexiones_days d) || (SELECT jsonb_agg(to_jsonb(l) ORDER BY board_id, group_id, player_id)::text FROM conexiones_ledger l)
        || (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY item_id), '[]')::text FROM harness.quality_readings q) AS all`)[0]!.all;
  const answer = (verdict: 'good' | 'weak') => db.sql.begin(async (tx) => {
    const [r] = await tx<Array<{ id: string; items: Array<{ id: string }> }>>`SELECT r.id, j.input->'items' AS items FROM harness.day_readings r JOIN harness.jobs j ON j.input->>'reading' = r.id::text WHERE r.answer IS NULL ORDER BY r.created_at DESC LIMIT 1`;
    await tx`UPDATE harness.day_readings SET answer = ${tx.json(r!.items.map((i) => ({ id: i.id, verdict, reasons: verdict === 'weak' ? ['dull'] : [], right: 50, doubt: '', why: 'invented' })))} WHERE id = ${r!.id}`;
    await tx`UPDATE harness.jobs SET status = 'done' WHERE input->>'reading' = ${r!.id}`;
  });
  /** One footballer of a stored day turns out never to have been at the club he is under. */
  const correct = async (day: string) => {
    const [row] = await db.sql<Array<{ board: unknown }>>`SELECT board FROM conexiones_days WHERE day = ${day}`;
    const { board } = dayBoardSchema.parse(row!.board);
    const group = board.groups.find((g) => g.key.startsWith('club:'))!;
    const tile = board.tiles.find((t) => t.id === group.members[0])!;
    await neverPlayedFor(db.sql, tile.player, w.clubs.find((c) => c.ref === group.key || c.key === group.key.slice(5))!);
    return tile.name.en;
  };
  const seen = async () => { const d = await only(); return { ...d, plan: d.plan! }; };
  const only = async () => { const { days } = await hurtDays.board(NOW); expect(days).toHaveLength(1); return days[0]!; };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    switches = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%' OR key = 'hurt.auto'`;
  });
  beforeEach(async () => {
    await storeUniverse(db.sql, w, more);
    await storeCareers(db.sql, w, more);
    // The footballer list in use is the one a word game's days were made from.
    await db.sql`DELETE FROM name_chain_days WHERE day = '2027-02-01'`;
    await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: RELEASE, seed: 1 })})`;
    for (const t of ['conexiones_days', 'conexiones_ledger', 'conexiones_runs', 'harness.replaced_days', 'harness.day_readings', 'harness.quality_readings', 'harness.day_wish_days', 'harness.hurt_days']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM room_pool WHERE game = ${GAME}`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES (${GAME}, 'cx-r1', 'easy', 'cx-r1', ${db.sql.json({ groups: linkTexts(w).map((l) => ({ key: l.key, link: l.text })) } as never)})`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
    await db.sql`DELETE FROM harness.policies WHERE key = 'hurt.looks'`;
    await db.sql`DELETE FROM harness.policies WHERE key = 'days.hurt.tomorrow'`;
    await switchTo('hurt.auto', false);
    await switchTo('days.conexiones.ahead', 4);
    await switchTo('days.conexiones.store', true);
    await switchTo('days.conexiones.judge', false);
    expect(await drawnDays.build(GAME, 'test', NOW)).toHaveLength(5);
    await switchTo('days.conexiones.judge', true);
  });
  afterAll(async () => {
    if (!db.sql) return;
    await db.sql`DELETE FROM name_chain_days WHERE day = '2027-02-01'`;
    for (const t of ['conexiones_days', 'conexiones_ledger', 'conexiones_runs', 'harness.replaced_days', 'harness.day_readings', 'harness.hurt_days']) await db.sql.unsafe(`DELETE FROM ${t}`);
    for (const s of switches) await switchTo(s.key, s.value);
    await db.sql.end();
  });

  it('finds the day, refuses manual remake while hurt.auto is OFF, makes only that one again once ON and judged, and puts it back', async () => {
    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 0 });
    const name = await correct('2027-03-04');
    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 1 });
    const found = await only();
    expect(found).toMatchObject({ game: GAME, day: '2027-03-04', state: 'found', canRemake: true, canUndo: false });
    expect(found.what.join()).toContain(name);
    expect(await work(NOW)).toBe(0);
    // train-5b blocker 2: with hurt.auto OFF, manual remake is refused with a clear sentence and row stays found.
    await expect(hurtDays.ask(found, 'Test', NOW)).rejects.toThrow('Remakes are switched off');
    expect((await only()).state).toBe('found');

    await switchTo('hurt.auto', true);
    await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, tags, verdict, reasons, model) VALUES (${GAME}, 'days', '2027-03-04:0', 'Invented', '[]', '{}', 'good', '{}', 'invented')`;
    const [before, all] = [await versions(), await everything()];
    await hurtDays.ask(found, 'Test', NOW);
    await expect(hurtDays.ask(found, 'Test', NOW)).rejects.toThrow('changed meanwhile');
    await work(NOW);
    expect(await versions()).toEqual(before);
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('got 1 days') });
    await answer('good');
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'done', canRemake: false, canUndo: true });
    const after = await versions();
    expect([...after].filter(([day, v]) => before.get(day) !== v).map(([day]) => day)).toEqual(['2027-03-04']);
    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 0 });

    expect(await everything()).not.toBe(all);
    // Another remake than the one that stands now: an old page.
    await expect(hurtDays.undo({ ...(await only()), plan: 'cx-invented' }, 'Test', NOW)).rejects.toThrow('nothing to undo');
    // The new day is tomorrow by now.
    await expect(hurtDays.undo(await seen(), 'Test', new Date('2027-03-03T15:00:00Z'))).rejects.toThrow('stays as it is');
    const [kept] = await db.sql<Array<{ board: { invented?: number } }>>`SELECT board FROM conexiones_days WHERE day = '2027-03-04'`;
    await db.sql`UPDATE conexiones_days SET board = board || '{"invented": 1}' WHERE day = '2027-03-04'`;
    await expect(hurtDays.undo(await seen(), 'Test', NOW)).rejects.toThrow('changed again since');
    await db.sql`UPDATE conexiones_days SET board = ${db.sql.json(kept!.board as never)} WHERE day = '2027-03-04'`;
    await hurtDays.undo(await seen(), 'Test', NOW);
    expect(await everything()).toBe(all);
    expect(await only()).toMatchObject({ state: 'found', note: 'Put back as it was by Test', canRemake: true });
    await expect(hurtDays.undo({ ...(await only()), plan: '' }, 'Test', NOW)).rejects.toThrow('nothing to undo');
  });

  it('puts tomorrow right too once that is switched on, until three hours before it opens, and never today', async () => {
    await switchTo('hurt.auto', true);
    const tomorrow = (on: boolean) => switchTo('days.hurt.tomorrow', on);
    // Off, as it is until somebody switches it on: tomorrow is not looked at, and a day asked for stays as it is.
    expect(await look(GAME, NOW)).toEqual({ days: 3, wrong: 0 });
    await tomorrow(true);
    expect(await look(GAME, NOW)).toEqual({ days: 4, wrong: 0 });
    // 1 March, 19:00 in Georgia: the 2nd opens in twelve hours.
    await correct('2027-03-02');
    await look(GAME, NOW);
    expect(await only()).toMatchObject({ day: '2027-03-02', state: 'found', canRemake: true });
    const before = await versions();
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('got 1 days') });
    await answer('good');
    // Switched off while the judge read: not even in the last step.
    const planned = await db.sql<Array<Record<string, unknown>>>`SELECT plan::text AS plan, hash FROM harness.hurt_days`;
    await tomorrow(false);
    await work(NOW);
    expect(await versions()).toEqual(before);
    expect((await db.sql`SELECT state, note FROM harness.hurt_days`)[0]).toMatchObject({ state: 'person', note: expect.stringContaining('Too near') });
    await tomorrow(true);
    await db.sql`UPDATE harness.hurt_days SET state = 'asked', busy_until = NULL, hash = ${planned[0]!.hash as string}, plan = ${planned[0]!.plan as string}::text::jsonb`;
    // Three and a half hours before it opens there is time.
    await work(new Date('2027-03-01T23:30:00Z'));
    expect((await db.sql`SELECT state FROM harness.hurt_days`)[0]).toMatchObject({ state: 'done' });
    expect([...await versions()].filter(([day, v]) => before.get(day) !== v).map(([day]) => day)).toEqual(['2027-03-02']);
    await hurtDays.undo(await seen(), 'Test', NOW);
    expect(await versions()).toEqual(before);
    // An hour later there is none: the judge's word came too late, and a person is told.
    await db.sql`DELETE FROM harness.day_readings`;
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    await answer('good');
    await work(new Date('2027-03-02T00:30:00Z'));
    expect(await versions()).toEqual(before);
    expect((await db.sql`SELECT state, note FROM harness.hurt_days`)[0]).toMatchObject({ state: 'person', note: expect.stringContaining('Too near') });
    // Today is not even looked at, however wrong it is.
    await correct('2027-03-01');
    await look(GAME, NOW);
    expect((await hurtDays.board(NOW)).days.map((d) => d.day)).not.toContain('2027-03-01');
  });

  it('gives a day to a person when the judge likes none of three, and leaves a day alone that is held, too near or changed', async () => {
    await switchTo('hurt.auto', true);
    await correct('2027-03-04');
    await look(GAME, NOW);
    const before = await versions();
    await hurtDays.ask(await only(), 'Test', NOW);
    for (let i = 0; i < 3; i += 1) { await work(NOW); await answer('weak'); await work(NOW); }
    expect(await only()).toMatchObject({ state: 'person', note: 'The Day Judge sent the new one back, 3 times', canRemake: true });

    await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES (${GAME}, '2027-03-04', gen_random_uuid())`;
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'person', note: 'Left alone: given to a wish' });
    await db.sql`DELETE FROM harness.day_wish_days`;
    await db.sql`INSERT INTO conexiones_runs (user_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), '2027-03-04', 1, '{}', '2027-03-05T12:00:00Z')`;
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'person', note: 'Left alone: somebody has played it already' });
    await db.sql`DELETE FROM conexiones_runs`;
    // A game whose table of players is not known would look like one nobody has played.
    for (const game of REMADE_GAMES) {
      if (game === 'card-detective') {
        const [{ user_id }] = await db.sql<Array<{ user_id: string }>>`INSERT INTO daily_challenge_completions (user_id, challenge_type, challenge_day) VALUES (gen_random_uuid(), 'cardDetective', '2027-03-04') RETURNING user_id`;
        expect([game, await played(db.sql as never, game, '2027-03-04')]).toEqual([game, 'somebody has played it already']);
        await db.sql`DELETE FROM daily_challenge_completions WHERE user_id = ${user_id}`;
        continue;
      }
      const table = `${game.replaceAll('-', '_')}_runs`;
      const [ends] = await db.sql`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table} AND column_name = 'closes_at'`;
      await db.sql.unsafe(`INSERT INTO ${table} (user_id, day, content_version, state${ends ? ', closes_at' : ''}) VALUES (gen_random_uuid(), '2027-03-04', 1, '{}'${ends ? ", '2027-03-05T12:00:00Z'" : ''})`);
      expect([game, await played(db.sql as never, game, '2027-03-04')]).toEqual([game, 'somebody has played it already']);
      await db.sql.unsafe(`DELETE FROM ${table} WHERE day = '2027-03-04'`);
    }

    const day = await only();
    await expect(hurtDays.ask(day, 'Test', new Date('2027-03-03T15:00:00Z'))).rejects.toThrow('Too near');
    await hurtDays.ask(day, 'Test', NOW);
    await work(new Date('2027-03-03T15:00:00Z'));
    expect((await db.sql`SELECT state, note FROM harness.hurt_days`)[0]).toMatchObject({ state: 'person', note: expect.stringContaining('Too near') });
    expect(await versions()).toEqual(before);
    await hurtDays.ask(day, 'Test', NOW);
    await db.sql`UPDATE conexiones_days SET content_version = 7 WHERE day = '2027-03-04'`;
    await work(NOW);
    expect((await db.sql`SELECT state FROM harness.hurt_days WHERE version <> 7`)[0]!.state).toBe('gone');
  });

  it('changes nothing when the facts, the words or the server moved on while the judge read', async () => {
    await switchTo('hurt.auto', true);
    const put = (state: object) => db.sql`UPDATE harness.hurt_days SET ${db.sql({ busy_until: null, ...state } as never)}`;
    await correct('2027-03-04');
    await look(GAME, NOW);
    const before = await everything();
    const planned = async () => {
      await db.sql`DELETE FROM harness.day_readings`;
      await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
      await hurtDays.ask(await only(), 'Test', NOW);
      await work(NOW);
      await answer('good');
    };
    // Only words were corrected: the version is the same, and the day must not lose them.
    await planned();
    const [row] = await db.sql<Array<{ board: unknown }>>`SELECT board FROM conexiones_days WHERE day = '2027-03-04'`;
    await db.sql`UPDATE conexiones_days SET board = board || '{"invented": 1}' WHERE day = '2027-03-04'`;
    const corrected = await everything();
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('changed since it was planned') });
    expect(await everything()).toBe(corrected);
    await db.sql`UPDATE conexiones_days SET board = ${db.sql.json(row!.board as never)} WHERE day = '2027-03-04'`;
    await put({ state: 'found' });

    // Another server took it over in the middle of the step: this one writes nothing, not even its note.
    await planned();
    let calls = 0;
    const own = CONEXIONES.wrongNow!;
    const taken = vi.spyOn(CONEXIONES as Required<typeof CONEXIONES>, 'wrongNow').mockImplementation(async (...a) => {
      calls += 1;
      await db.sql`UPDATE harness.hurt_days SET claim = gen_random_uuid(), note = 'mine'`;
      return own.apply(CONEXIONES, a);
    });
    await work(NOW);
    taken.mockRestore();
    expect(calls).toBeGreaterThan(0);
    expect(await only()).toMatchObject({ state: 'asked', note: 'mine' });
    expect(await everything()).toBe(before);
    await put({ state: 'found', claim: null });

    // The fact came back.
    await planned();
    await storeUniverse(db.sql, w, more);
    await storeCareers(db.sql, w, more);
    await work(NOW);
    expect((await hurtDays.board(NOW)).days).toEqual([]);
    expect(await everything()).toBe(before);
  });

  it('finds a race with a corrected number and makes it again from the newest ones, with no judge', async () => {
    await switchTo('hurt.auto', true);
    const cup = tournament('INV');
    const metrics = [...cup.metrics, { ...cup.metrics[0]!, id: 'matches', dir: 'high' }];
    /** Every nation has played as many, so no race asks it: only the release knows. */
    const played = (n: number) => ['all', 'late'].map((scope) => ({ id: `${scope}.matches`, scope, metric: 'matches', values: Object.fromEntries(cup.nations.map((x) => [x.id, n])) }));
    const release = async (id: string, stats: readonly object[], at: string, cutoff = '2026-01-01') => {
      await db.sql`INSERT INTO football_race_releases (release, cutoff, created_at) VALUES (${id}, ${cutoff}, ${at})`;
      await db.sql`INSERT INTO football_race_tournaments (release, tournament, payload, checksum) VALUES (${id}, 'INV', ${db.sql.json({ ...cup, metrics, stats, cutoff, release: id } as never)}, ${'0'.repeat(64)})`;
    };
    const race = async () => (await db.sql<Array<{ all: string }>>`SELECT (to_jsonb(d) - 'updated_at')::text AS all FROM football_race_days d WHERE day = '2027-03-04'`)[0]!.all;
    const clear = async () => { for (const t of ['football_race_runs', 'football_race_days', 'football_race_tournaments', 'football_race_releases']) await db.sql.unsafe(`DELETE FROM ${t} WHERE ${t.endsWith('runs') || t.endsWith('days') ? "day >= '2027-03-01'" : "release LIKE 'invented-%'"}`); };
    await clear();
    try {
      await release('invented-1', [...cup.stats, ...played(20)], '2027-01-01T00:00:00Z');
      const [made] = await raceRows(db.sql as never, ['2027-03-04'], () => 42);
      await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${made!.day}, ${made!.number}, ${made!.contentVersion}, ${db.sql.json(made!.content as never)})`;
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 0 });
      const [stat, nation] = [made!.content.data.stats[0]!, made!.content.racers[0]!];
      const corrected = cup.stats.map((x) => (x.id === stat.id ? { ...x, values: { ...x.values, [nation]: x.values[nation]! + 500 } } : x));
      await release('invented-2', [...corrected, ...played(21)], '2027-02-01T00:00:00Z', '2026-06-01');
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 0 });
      await release('invented-3', [...corrected, ...played(20)], '2027-02-02T00:00:00Z', '2026-07-01');
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 1 });
      // A release without this tournament changes nothing about its days.
      await db.sql`INSERT INTO football_race_releases (release, cutoff, created_at) VALUES ('invented-4', '2026-08-01', '2027-02-03T00:00:00Z')`;
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 1 });
      // The new race can be of another tournament: numbers corrected there count as much.
      const other = { content: { ...made!.content, data: { ...made!.content.data, tournament: { id: 'OTHER' } } } };
      const facts = () => factsOf(db.sql as never, 'football-race', { before: made!, after: other });
      const then = await facts();
      await db.sql`INSERT INTO football_race_tournaments (release, tournament, payload, checksum) VALUES ('invented-4', 'OTHER', ${db.sql.json(cup as never)}, ${'0'.repeat(64)})`;
      expect(await facts()).not.toBe(then);
      await db.sql`DELETE FROM football_race_tournaments WHERE release = 'invented-4'`;
      await db.sql`DELETE FROM football_race_releases WHERE release = 'invented-4'`;
      expect(await only()).toMatchObject({ game: 'football-race', canRemake: true, what: [expect.stringContaining('but the newest numbers say')] });
      const before = await race();
      // Nobody has numbers of its tournament any more: that is said, and it is no mistake.
      await db.sql`UPDATE football_race_days SET race = jsonb_set(race, '{data,tournament,id}', '"GONE"') WHERE day = '2027-03-04'`;
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 0 });
      expect((await hurtDays.board(NOW)).games.find((g) => g.game === 'football-race')).toMatchObject({ unseen: 1 });
      await db.sql`UPDATE football_race_days SET race = jsonb_set(race, '{data,tournament,id}', '"INV"') WHERE day = '2027-03-04'`;
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 1 });
      expect(await race()).toBe(before);

      await db.sql`INSERT INTO football_race_runs (user_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), '2027-03-04', 1, '{}', '2027-03-05T12:00:00Z')`;
      await hurtDays.ask(await only(), 'Test', NOW);
      await work(NOW);
      expect(await only()).toMatchObject({ state: 'person', note: 'Left alone: somebody has played it already' });
      await db.sql`DELETE FROM football_race_runs`;

      await hurtDays.ask(await only(), 'Test', NOW);
      await work(NOW);
      expect(await only()).toMatchObject({ state: 'done', canUndo: true });
      expect(await look('football-race', NOW)).toEqual({ days: 1, wrong: 0 });
      expect(await race()).toContain('invented-3');
      await hurtDays.undo(await seen(), 'Test', NOW);
      expect(await race()).toBe(before);

      // Twelve of the fourteen nations ran twice in the six days before: the old race stays rather than one of them runs again.
      const store = (day: string, n: number, racers: readonly string[]) => db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${n}, ${n}, ${db.sql.json({ ...made!.content, racers } as never)})`;
      await store('2027-03-09', 900_009, ['N0', 'N1', 'N2', 'N3']);
      const plan = async () => (await planDays('football-race', { from: '2027-03-09', to: '2027-03-09', now: NOW, seed: 7 })).plan;
      expect(await plan()).toMatchObject({ left: [], days: [{ day: '2027-03-09', beside: expect.any(String) }] });
      await db.sql`DELETE FROM football_race_days WHERE day = '2027-03-04'`;
      for (let n = 0; n < 6; n += 1) await store(`2027-03-0${n + 3}`, 900_010 + n, Array.from({ length: 4 }, (_, i) => `N${(n * 4 + i) % 12}`));
      expect(await plan()).toMatchObject({ left: ['2027-03-09'], days: [] });
    } finally { await clear(); clearRaceTournamentCache(); }
  });

  it('says how many Top 10 days it could compare with nothing', async () => {
    const day = async () => { await look('tenable', NOW); return (await hurtDays.board(NOW)).games.find((g) => g.game === 'tenable'); };
    const clear = async () => { await db.sql`DELETE FROM tenable_days WHERE day = '2027-03-04'`; await db.sql`DELETE FROM harness.top_lists WHERE topic_key = 'invented-hurt'`; };
    await clear();
    try {
      const slots = Array.from({ length: 10 }, (_, i) => ({ eid: `invented-${i}`, figure: { value: 40 - i, unit: 'goals' } }));
      const ten = { kind: 'player', tier: 'medium', title: text('Invented ten'), note: null, asOf: null, slots };
      await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES ('2027-03-04', 157, 7, ${db.sql.json({ ...ten, id: 'invented-hurt', topicKey: 'invented-hurt', release: 'invented', matcher: 1 } as never)})`;
      expect(await day()).toMatchObject({ days: 1, unseen: 1 });
      await db.sql`INSERT INTO harness.top_lists (topic_key, family, list) VALUES ('invented-hurt', 'invented', ${db.sql.json(ten as never)})`;
      expect(await day()).toMatchObject({ days: 1, unseen: 0 });
    } finally { await clear(); }
  });

  it('finds a What Minute? goal that was corrected on the list, counts the goals the list does not have, and leaves the day to a person', async () => {
    const goals = [inventedGoal(1, 'easy'), inventedGoal(2, 'medium'), inventedGoal(3, 'hard')];
    const clear = async () => { await db.sql`DELETE FROM minuto_days WHERE day = '2027-03-04'`; await db.sql`DELETE FROM harness.minuto_candidates WHERE key = ANY(${goals.map(keyOf)}::text[])`; };
    await clear();
    try {
      await db.sql`INSERT INTO minuto_days (day, number, content_version, goals) VALUES ('2027-03-04', 157, 7, ${db.sql.json([...goals, { id: 'unreadable' }] as never)})`;
      for (const g of goals.slice(0, 2)) {
        const { official } = candidateItem(g) as { official: object };
        await db.sql`INSERT INTO harness.minuto_candidates (key, goal, goal_id, fingerprint, tier, official) VALUES (${keyOf(g)}, ${db.sql.json(g as never)}, ${g.id}, ${g.fingerprint}, ${g.tier}, ${db.sql.json(official as never)})`;
      }
      expect(await look('minuto', NOW)).toEqual({ days: 1, wrong: 0 });
      expect((await hurtDays.board(NOW)).games.find((g) => g.game === 'minuto')).toMatchObject({ label: 'What Minute?', remake: false, days: 1, unseen: 2 });

      const right = { base: goals[0]!.minute.base === 67 ? 68 : 67, added: 0 };
      await db.sql`UPDATE harness.minuto_candidates SET goal = goal || ${db.sql.json({ minute: right } as never)}, official = official || ${db.sql.json({ minute: right } as never)} WHERE key = ${keyOf(goals[0]!)}`;
      expect(await look('minuto', NOW)).toEqual({ days: 1, wrong: 1 });
      const found = await only();
      expect(found).toMatchObject({ game: 'minuto', canRemake: false, what: [expect.stringContaining(`as the minute, but the list of goals says ${right.base}'`)] });
      await expect(hurtDays.ask(found, 'Test', NOW)).rejects.toThrow('not made again by HQ');
    } finally { await clear(); }
  });

  it('looks once a night, one game a round; with hurt.auto OFF runs neither nightly scans nor queued remakes', async () => {
    const said = async () => (await hurtDays.board(NOW)).games.find((g) => g.game === GAME)!;
    const others = ['shared-player', 'buscaminas', 'dato-falso', 'football-race', 'tenable', 'minuto'];
    for (const g of others) await db.sql`INSERT INTO harness.policies AS p (key, value, note) VALUES ('hurt.looks', ${db.sql.json({ [g]: { at: NIGHT.toISOString(), days: 1, failed: '' } })}, 'test') ON CONFLICT (key) DO UPDATE SET value = p.value || excluded.value`;
    await correct('2027-03-04');
    // train-5a OFF parity: with hurt.auto OFF, runDue() runs neither nightly scans nor queued remakes.
    await switchTo('hurt.auto', false);
    await db.sql`INSERT INTO harness.hurt_days (game, day, version, what, state, asked_by, asked_at) VALUES (${GAME}, '2027-03-04', 1, '{x}', 'asked', 'Test', now())`;
    await hurtDays.runDue(NIGHT);
    expect(await said()).toMatchObject({ lookedAt: null, failed: false });
    expect((await db.sql<Array<{ plan: unknown }>>`SELECT plan FROM harness.hurt_days WHERE game = ${GAME} AND day = '2027-03-04'`)[0]!.plan).toBeNull();
    await db.sql`DELETE FROM harness.hurt_days`;

    // With hurt.auto ON (and days.conexiones.store OFF so auto-remake does not trigger), nightly scan runs once a night.
    await switchTo('hurt.auto', true);
    await switchTo('days.conexiones.store', false);
    await hurtDays.runDue(NOW);
    expect(await said()).toMatchObject({ lookedAt: null, failed: false });

    const broken = vi.spyOn(CONEXIONES as Required<typeof CONEXIONES>, 'wrongNow').mockRejectedValue(new Error('invented'));
    await expect(hurtDays.runDue(NIGHT)).rejects.toThrow('invented');
    await hurtDays.runDue(NIGHT);
    expect(broken).toHaveBeenCalledTimes(1);
    broken.mockRestore();
    expect(await said()).toMatchObject({ lookedAt: null, failed: true });

    const later = new Date(NIGHT.getTime() + 2.5 * 3_600_000);
    await hurtDays.runDue(later);
    expect(await said()).toMatchObject({ lookedAt: later.toISOString(), failed: false });
    // Store switch is off: it is only shown.
    expect(await only()).toMatchObject({ state: 'found' });
    // The mistake was none: the fact came back.
    await storeUniverse(db.sql, w, more);
    await storeCareers(db.sql, w, more);
    await look(GAME, NOW);
    expect((await hurtDays.board(NOW)).days).toEqual([]);
  });

  it('stops what it asked for by itself once either switch is off, and still does what a person asked for', async () => {
    await correct('2027-03-04');
    await look(GAME, NOW);
    const before = await everything();
    await db.sql`INSERT INTO harness.policies AS p (key, value, note) VALUES ('hurt.looks', ${db.sql.json(Object.fromEntries(['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501', 'tenable', 'minuto'].map((g) => [g, { at: NIGHT.toISOString() }])))}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    const byItself = async () => {
      await switchTo('hurt.auto', true);
      await switchTo('days.conexiones.store', true);
      await db.sql`DELETE FROM harness.day_readings`;
      await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
      await db.sql`UPDATE harness.hurt_days SET state = 'asked', asked_by = 'HQ', asked_at = now(), plan = NULL, busy_until = NULL`;
      await work(NOW);
      expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('got 1 days') });
      await answer('good');
    };
    const stopped = async () => {
      expect((await db.sql`SELECT state, asked_by, asked_at, plan FROM harness.hurt_days`)[0]).toEqual({ state: 'found', asked_by: null, asked_at: null, plan: null });
      expect(await only()).toMatchObject({ canRemake: true, note: expect.stringContaining('switched off') });
      expect(await everything()).toBe(before);
    };
    for (const key of ['hurt.auto', 'days.conexiones.store']) {
      await byItself();
      await switchTo(key, false);
      await work(NOW);
      await stopped();
    }
    // Switched off at the last moment, when the new day was held against the facts already.
    await byItself();
    const own = CONEXIONES.wrongNow!;
    const late = vi.spyOn(CONEXIONES as Required<typeof CONEXIONES>, 'wrongNow').mockImplementation(async (...a) => { await switchTo('hurt.auto', false); return own.apply(CONEXIONES, a); });
    await work(NOW);
    late.mockRestore();
    await stopped();
    // With hurt.auto OFF, manual remake is refused; once switched back ON, a person may ask.
    await expect(hurtDays.ask(await only(), 'Test', NOW)).rejects.toThrow('Remakes are switched off');
    await switchTo('hurt.auto', true);
    await db.sql`DELETE FROM harness.day_readings`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    await answer('good');
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'done' });
  });

  it('plans again when a fact changed after the new day was held against them', async () => {
    await switchTo('hurt.auto', true);
    await correct('2027-03-04');
    await look(GAME, NOW);
    const before = await everything();
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    await answer('good');
    const own = CONEXIONES.wrongNow!;
    let calls = 0;
    // The second look of the step is at the new day; right after it the facts are corrected.
    const moved = vi.spyOn(CONEXIONES as Required<typeof CONEXIONES>, 'wrongNow').mockImplementation(async (...a) => {
      const said = await own.apply(CONEXIONES, a);
      calls += 1;
      if (calls === 2) await db.sql`UPDATE football_grid_ruled_out SET release = 'invented-later'`;
      return said;
    });
    await work(NOW);
    moved.mockRestore();
    expect(calls).toBe(2);
    expect(await only()).toMatchObject({ state: 'asked', note: 'the facts moved on since it was planned: it is made once more' });
    expect(await everything()).toBe(before);
  });

  it('says "undone" only when the old day is there', async () => {
    await switchTo('hurt.auto', true);
    const name = await correct('2027-03-04');
    const remade = async () => {
      await db.sql`DELETE FROM harness.day_readings`;
      await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
      await look(GAME, NOW);
      await hurtDays.ask((await hurtDays.board(NOW)).days.find((d) => d.state === 'found')!, 'Test', NOW);
      await work(NOW);
      await answer('good');
      await work(NOW);
      return seen();
    };
    // Undone by hand (scripts/remake-days.ts): the old day is back, and the button only tidies up.
    const first = await remade();
    await undoPlan(GAME, first.plan, true, NOW);
    expect(await hurtDays.undo(first, 'Test', NOW)).toEqual({ undone: true });
    expect(await only()).toMatchObject({ state: 'found', canRemake: true, what: [expect.stringContaining(name)] });
    // Undone by hand, and another day stored since: nothing is brought back, and nobody is told that it was.
    const second = await remade();
    await undoPlan(GAME, second.plan, true, NOW);
    await db.sql`UPDATE conexiones_days SET board = board || '{"invented": 1}' WHERE day = '2027-03-04'`;
    const now = await everything();
    await expect(hurtDays.undo(second, 'Test', NOW)).rejects.toThrow('nothing was put back');
    expect(await everything()).toBe(now);
    expect((await hurtDays.board(NOW)).days).toEqual([]);
  });

  it('asks by itself only when it is switched on, and not again for a day a person put back', async () => {
    await switchTo('hurt.auto', true);
    await correct('2027-03-05');
    await db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('hurt.looks', ${db.sql.json(Object.fromEntries(['shared-player', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501', 'tenable', 'minuto'].map((g) => [g, { at: NIGHT.toISOString() }])))}, 'test')`;
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'days.conexiones.store'`;
    await hurtDays.runDue(NIGHT);
    expect(await only()).toMatchObject({ day: '2027-03-05', state: 'found' });
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'days.conexiones.store'`;
    // Three later days asked for within a day are enough of those, but one of the next ten does not wait for them.
    for (const day of ['2027-04-01', '2027-04-02', '2027-04-03']) await db.sql`INSERT INTO harness.hurt_days (game, day, version, what, state, asked_by, asked_at) VALUES ('dato-falso', ${day}, 1, '{x}', 'person', 'HQ', ${NIGHT})`;
    await db.sql`UPDATE harness.policies SET value = value - ${GAME}::text WHERE key = 'hurt.looks'`;
    await hurtDays.runDue(NIGHT);
    expect((await hurtDays.board(NIGHT)).days.find((d) => d.game === GAME)).toMatchObject({ day: '2027-03-05', state: 'asked' });
    await db.sql`DELETE FROM harness.hurt_days WHERE game = 'dato-falso'`;
    expect(await only()).toMatchObject({ day: '2027-03-05', state: 'asked' });
    await work(NIGHT);
    await answer('good');
    await work(NIGHT);
    await hurtDays.undo(await seen(), 'Test', NIGHT);
    await db.sql`UPDATE harness.policies SET value = value - ${GAME}::text WHERE key = 'hurt.looks'`;
    await hurtDays.runDue(NIGHT);
    expect(await only()).toMatchObject({ state: 'found' });
  });
});

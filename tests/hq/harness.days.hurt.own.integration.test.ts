import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { bornOf, honoursOf, inventedPlaces, LANDS, neverPlayedFor, RELEASE, storeCareers, storeUniverse, text, universe, type Player } from './daily-makers.fixtures.js';

/** Opt-in, like harness.days.hurt.integration.test.ts: DAILY_MAKERS_TEST_DATABASE_URL, every migration applied. Never at the same time as the others. */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { factStops, hurtDays, look, tooMany, work } = await import('../../src/modules/harness/harness.days.hurt.js');
const { factDays, factDaysSchema } = await import('../../src/modules/harness/harness.fact-days.js');
const { WHO_AM_I } = await import('../../src/modules/harness/harness.days.clues.js');
const { DARTS } = await import('../../src/modules/harness/harness.days.darts.js');
const { hasRoom, MISTAKE } = await import('../../src/modules/harness/harness.days.judge.js');
const { dayBuilder, PISTAS_PATTERN } = await import('../../src/modules/harness/harness.days.js');
const { contentHash } = await import('../../src/modules/pistas/pistas.seed.js');
const { dayNumber } = await import('../../src/modules/pistas/pistas.days.js');
const { d501CategorySchema } = await import('../../src/modules/darts501/darts501.content.js');
const { keysOf, versionOf } = await import('../../src/modules/darts501/darts501.seed.js');

const NOW = new Date('2027-03-01T15:00:00Z');
/** Half past four in the morning in Georgia. */
const NIGHT = new Date('2027-03-01T00:30:00Z');
const DAY = '2027-03-04';
const LATER = '2027-03-05';
const add = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const ALL_GAMES = ['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501', 'tenable', 'minuto'];

describe.skipIf(!url)('stored Who Am I? and Darts 501 days with an old mistake, on real Postgres', { timeout: 90_000 }, () => {
  const w = universe(20, 200, 7, 4);
  const more = honoursOf(w);
  const clubName = (ref: string) => w.clubs.find((c) => c.ref === ref)!.name;
  let switches: Array<{ key: string; value: unknown }> = [];
  const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const only = async () => { const { days } = await hurtDays.board(NOW); expect(days).toHaveLength(1); return days[0]!; };
  const clear = async () => {
    for (const t of ['pistas_days', 'pistas_runs', 'darts501_days', 'darts501_runs', 'darts501_ledger', 'darts501_coverage', 'tenable_days', 'harness.fact_days', 'harness.replaced_days', 'harness.quality_readings', 'harness.content_marks', 'harness.day_rounds', 'harness.hurt_days', 'harness.day_readings', 'footballer_same_man'])
      await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM harness.policies WHERE key = 'hurt.looks'`;
  };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    switches = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%' OR key LIKE 'hurt.%'`;
  });
  beforeEach(async () => {
    await clear();
    await storeUniverse(db.sql, w, more);
    await storeCareers(db.sql, w, more);
    await db.sql`DELETE FROM name_chain_days WHERE day = '2027-02-01'`;
    await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: RELEASE, seed: 1 })})`;
    for (const key of ['hurt.auto', 'hurt.darts501', 'days.pistas.store']) await switchTo(key, true);
    await switchTo('hurt.same_fact', false);
    await switchTo('hurt.most', 25);
    await switchTo('hurt.pistas_orders', 3);
  });
  afterAll(async () => {
    if (!db.sql) return;
    await clear();
    await db.sql`DELETE FROM name_chain_days WHERE day = '2027-02-01'`;
    for (const s of switches) await switchTo(s.key, s.value);
    await db.sql.end();
  });

  // ── Who Am I? ──

  const facts = (p: Player) => {
    const [a, b, c] = p.clubs.map(clubName);
    const land = LANDS[Number(p.id.slice(-3)) % LANDS.length]!;
    return [`I like the rain ${p.id.slice(-3)}.`, 'I was born by the sea.', `I won 20 caps for ${land}.`, 'I once missed a train.', `I joined ${c} in 2008.`, `I played for ${b} in 2006.`, `I played for ${a} in 2004.`];
  };
  const answer = (p: Player) => ({ display: text(p.name), accepted: [...new Set(Object.values(text(p.name)))] });
  const chips = (p: Player) => [{ kind: 'confed', icon: 'UEFA', text: text("I'm European.") }, { kind: 'position', icon: 'MF', text: text("I'm a midfielder.") }, { kind: 'decade', icon: '1980', text: text(`I was born in the 1980s.`) }].map((c) => ({ ...c, born: bornOf(p) })).map(({ born: _, ...c }) => c);
  const round = (p: Player, day: string, i: number) => ({ id: `${day}-r${i + 1}`, difficulty: PISTAS_PATTERN[i]!, clues: [...chips(p), ...facts(p).map((f) => ({ kind: 'fact', icon: null, text: text(f) }))], answer: answer(p) });
  const storeDay = async (day: string, first: number) => {
    const rounds = w.players.slice(first, first + 10).map((p, i) => round(p, day, i));
    await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES (${day}, ${dayNumber(day)}, ${contentHash(rounds as never)}, ${db.sql.json(rounds as never)})`;
    return w.players.slice(first, first + 10);
  };
  let number = 900_000;
  /** A round as the agents leave it, ready for a day. */
  const readyRound = async (p: Player, difficulty: string, status = 'ready', usedOn: string | null = null) => {
    number += 1;
    const [r] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.day_rounds (number, game, status, difficulty, subject, subject_key, used_on, note, checked, localized) VALUES (${number}, 'pistas', ${status}, ${difficulty}, ${p.name}, ${p.name.toLowerCase().replace(/[^a-z0-9]/g, '')}, ${usedOn}, 'one clue corrected',
        ${db.sql.json({ name: p.name, accepted: [p.name], confed: 'UEFA', position: 'MF', foot: null, born: 1985, facts: facts(p) })}, ${db.sql.json({ display: text(p.name), facts: facts(p).map((f) => text(f)) } as never)}) RETURNING id::text AS id`;
    return r!.id;
  };
  const rounds = async (day = DAY) => (await db.sql<Array<{ rounds: Array<ReturnType<typeof round>> }>>`SELECT rounds FROM pistas_days WHERE day = ${day}`)[0]!.rounds;
  /** Everything that is written down about the days. */
  const everything = async () => (await db.sql<Array<{ all: string }>>`
    SELECT (SELECT jsonb_agg(to_jsonb(d) - 'updated_at' ORDER BY day)::text FROM pistas_days d) || (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY item_id), '[]')::text FROM harness.quality_readings q)
        || (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'updated_at' ORDER BY number), '[]')::text FROM harness.day_rounds r) AS all`)[0]!.all;
  const statusOf = async (id: string) => (await db.sql<Array<{ status: string; used_on: string | null; note: string | null }>>`SELECT status, used_on::text AS used_on, note FROM harness.day_rounds WHERE id = ${id}`)[0]!;
  /** A fact is corrected: he was never at the club his last clue names. */
  const correct = (p: Player) => neverPlayedFor(db.sql, p.id, w.clubs.find((c) => c.ref === p.clubs[0])!);

  it('finds the clue, puts the next ready footballer of the same difficulty in his place, keeps the other nine, and takes it back', async () => {
    const men = await storeDay(DAY, 0);
    await storeDay(LATER, 10);
    const out = await readyRound(men[1]!, 'medium', 'used', DAY);
    const [easy, wrongToo, taken, next] = [w.players[30]!, w.players[31]!, w.players[12]!, w.players[33]!];
    await readyRound(easy, 'easy');
    // Medium as well, but a clue of his is wrong too; the one after him has a day already.
    const skipped = await readyRound(wrongToo, 'medium');
    await correct(wrongToo);
    await readyRound(taken, 'medium');
    // The same man under a name written in one word: only the stricter comparison of the seed script knows him.
    await readyRound({ ...w.players[13]!, name: w.players[13]!.name.replace(' ', '') }, 'medium');
    const come = await readyRound(next, 'medium');
    for (const i of [0, 1, 2]) await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, tags, verdict, reasons, model) VALUES ('pistas', 'days', ${`${DAY}:${i}`}, 'Invented', '[]', '{}', 'good', '{}', 'invented')`;
    expect(await look('pistas', NOW)).toEqual({ days: 2, wrong: 0 });
    // Of the ten clues of a round three clubs, the caps and the decade can be held against the facts, the other five cannot.
    expect((await hurtDays.board(NOW)).games.find((g) => g.game === 'pistas')).toMatchObject({ label: 'Who Am I?', remake: true, days: 2, unseen: 100, parts: 'clue' });
    expect((await hurtDays.board(NOW)).without).toEqual([]);

    await correct(men[1]!);
    expect(await look('pistas', NOW)).toEqual({ days: 2, wrong: 1 });
    const found = await only();
    expect(found).toMatchObject({ game: 'pistas', day: DAY, state: 'found', canRemake: true });
    expect(found.what).toEqual([expect.stringMatching(new RegExp(`^Footballer 2, ${men[1]!.name}: the clue says he played for .*career page rules it out$`))]);
    const [before, was] = [await everything(), await rounds()];
    // A mark on the round that leaves holds the day; one on a round that stays does not.
    const mark = (i: number) => db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, title, mark, member, member_id) VALUES ('pistas', 'days', ${`${DAY}:${i}`}, 'Invented', 'good', 'Test', 'test')`;
    await mark(1);
    await hurtDays.ask(found, 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'person', note: 'marked by the team' });
    await db.sql`DELETE FROM harness.content_marks`;
    await mark(5);
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'done', canUndo: true });

    const now = await rounds();
    expect(now.map((r) => r.answer.display.en)).toEqual(was.map((r, i) => (i === 1 ? next.name : r.answer.display.en)));
    expect(now.filter((_, i) => i !== 1)).toEqual(was.filter((_, i) => i !== 1));
    expect(now[1]).toMatchObject({ id: `${DAY}-r2`, difficulty: 'medium' });
    expect((await db.sql`SELECT item_id FROM harness.quality_readings ORDER BY 1`).map((r) => r.item_id)).toEqual([`${DAY}:0`, `${DAY}:2`]);
    expect(await statusOf(out)).toMatchObject({ status: 'dropped', used_on: null, note: expect.stringContaining(`It left ${DAY}`) });
    expect(await statusOf(come)).toMatchObject({ status: 'used', used_on: DAY });
    expect((await statusOf(skipped)).status).toBe('ready');
    expect(await look('pistas', NOW)).toEqual({ days: 2, wrong: 0 });

    const seen = await only();
    const undo = () => hurtDays.undo({ ...seen, plan: seen.plan! }, 'Test', NOW);
    // Another day, or a duel, has the old footballer by now: he does not come back beside himself.
    const after = await everything();
    const his = (id: string) => ({ ...round(men[1]!, '2027-04-20', 1), id });
    await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES ('2027-04-20', ${dayNumber('2027-04-20')}, 1, ${db.sql.json([his('2027-04-20-r2')] as never)})`;
    await expect(undo()).rejects.toThrow('the old footballer has a round in another day or in a duel by now');
    await db.sql`DELETE FROM pistas_days WHERE day = '2027-04-20'`;
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('pistas', 'invented', 'medium', 'invented', ${db.sql.json({ answer: answer(men[1]!) } as never)})`;
    await expect(undo()).rejects.toThrow('in a duel by now');
    await db.sql`DELETE FROM duel_pool`;
    expect(await everything()).toBe(after);
    await undo();
    expect(await everything()).toBe(before);
  });

  it('waits while nobody of that difficulty is ready, then asks a person, and leaves a played day alone', async () => {
    const men = await storeDay(DAY, 0);
    await readyRound(w.players[30]!, 'easy');
    await correct(men[1]!);
    await look('pistas', NOW);
    const before = await everything();
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'asked', note: `No other medium footballer is ready to take the place of ${men[1]!.name}` });
    await db.sql`UPDATE harness.hurt_days SET asked_at = now() - interval '49 hours'`;
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/^Not ready after two days\. No other medium/) });

    await readyRound(w.players[33]!, 'medium');
    await db.sql`INSERT INTO pistas_runs (user_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), ${DAY}, 1, '{}', '2027-03-05T12:00:00Z')`;
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'person', note: 'Left alone: somebody has played it already' });
    await db.sql`DELETE FROM pistas_runs`;
    expect((await everything()).slice(0, 2000)).toBe(before.slice(0, 2000));
    // The new round went elsewhere between the plan and the change: nothing is written, and it is planned anew.
    const own = WHO_AM_I.facts;
    let calls = 0;
    const late = vi.spyOn(WHO_AM_I, 'facts').mockImplementation(async (...a) => { calls += 1; if (calls === 1) await db.sql`UPDATE harness.day_rounds SET updated_at = updated_at + interval '1 second' WHERE difficulty = 'medium'`; return own(...a); });
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    late.mockRestore();
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('gone elsewhere since') });
    await db.sql`UPDATE harness.hurt_days SET busy_until = NULL`;
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'done' });
  });

  it('orders one day’s worth of footballers while a stored day waits for one, and none otherwise', async () => {
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan'`;
    await db.sql`UPDATE harness.agents SET status = 'active' WHERE slug = 'day-builder'`;
    await switchTo('days.pistas.ahead', 0);
    await storeDay(DAY, 0);
    const orders = async () => { await dayBuilder.build('pistas', 'Test'); return (await db.sql<Array<{ want: object }>>`SELECT input->'want' AS want FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'pistas'`).map((r) => r.want); };
    await wrongDays('pistas', DAY, 1);
    expect(await orders()).toEqual([]);
    await db.sql`UPDATE harness.hurt_days SET state = 'asked'`;
    expect(await orders()).toHaveLength(1);
    expect((await db.sql`SELECT message FROM harness.events WHERE type = 'day_build' ORDER BY created_at DESC LIMIT 1`)[0]!.message).toContain('a stored day has to change a footballer, asked for');

    // An order that comes to nothing frees no room for another: three in any seven days, and no more.
    const nothing = () => db.sql`UPDATE harness.jobs SET status = 'failed' WHERE kind = 'round_plan'`;
    for (const n of [2, 3, 3, 3]) { await nothing(); expect(await orders()).toHaveLength(n); }
    expect((await db.sql`SELECT message FROM harness.events WHERE type = 'day_build' AND level = 'warn' AND message LIKE '%no more are asked for: 3 of 3%'`)).toHaveLength(1);
    // The oldest is a week old now; and with another number there is room at once.
    await db.sql`UPDATE harness.jobs SET created_at = now() - interval '169 hours' WHERE id = (SELECT id FROM harness.jobs WHERE kind = 'round_plan' ORDER BY created_at LIMIT 1)`;
    expect(await orders()).toHaveLength(4);
    await nothing();
    expect(await orders()).toHaveLength(4);
    await switchTo('hurt.pistas_orders', 4);
    expect(await orders()).toHaveLength(5);
    // Days that are missing are ordered for as always, and those orders do not count.
    await nothing();
    await switchTo('days.pistas.ahead', 400);
    expect(await orders()).toHaveLength(6);
    expect((await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.jobs WHERE kind = 'round_plan' AND input->'replaces' = 'true'::jsonb`)[0]!.n).toBe(5);
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan'`;
    await db.sql`DELETE FROM harness.events WHERE type = 'day_build'`;
  });

  it('takes no namesake for him, and counts a footballer it cannot find', async () => {
    const men = await storeDay(DAY, 0);
    // The answer set knows another man of that name; his page shares nothing with the clues.
    await db.sql`UPDATE football_grid_sheets SET sheet = jsonb_set(jsonb_set(sheet, '{clubs}', '["2004-2006 Skivyeld FC [9 league games]"]'), '{national teams}', '[]') WHERE key = ${`player:${men[1]!.id}`}`;
    await db.sql`UPDATE football_grid_ruled_out SET clues = ~clues WHERE player_id = ${men[1]!.id}`;
    expect(await look('pistas', NOW)).toEqual({ days: 1, wrong: 0 });
    expect((await hurtDays.board(NOW)).games.find((g) => g.game === 'pistas')).toMatchObject({ unseen: 55 });
  });

  // ── Darts 501 ──

  const board = (over: object = {}) => d501CategorySchema.parse({
    id: 'invented-darts', kind: 'player', release: RELEASE, matcher: 1, coverage: 'invented', tier: 'easy', topicKey: 'ZZ1:900001:apps', title: text('Invented games'), note: null, unit: 'apps', asOf: '2026-12',
    entries: w.players.slice(0, 60).map((p, i) => ({ eid: p.id, value: 180 - 2 * i })), ...over,
  });
  const storeBoard = async (day: string, b = board()) => {
    await db.sql`INSERT INTO darts501_days (day, number, content_version, category) VALUES (${day}, 131, ${versionOf(b)}, ${db.sql.json(b as never)})`;
    await db.sql`INSERT INTO darts501_ledger (side, category_id, revision, topic_key, title_en, entry_keys, day) VALUES ('daily', ${b.id}, ${String(versionOf(b))}, ${b.topicKey}, 'Invented games', ${keysOf(b)}::text[], ${day})`;
    return String(versionOf(b));
  };
  // As it comes over the line: what is undefined here is not there.
  const say = (days: object[], over: object = {}) => factDays.receive(factDaysSchema.parse(JSON.parse(JSON.stringify({ game: 'darts501', readAt: '2027-02-28T19:45:00Z', days, ...over }))), NOW);
  const fault = (over: object = {}) => ({ kind: 'figure', eid: w.players[3]!.id, name: w.players[3]!.name, has: 174, is: 170, by: ['moss', 'fern'], ...over });
  const dart = async () => (await db.sql<Array<{ category: ReturnType<typeof board>; version: string }>>`SELECT category, content_version::text AS version FROM darts501_days WHERE day = ${DAY}`)[0]!;
  const darts = async () => (await hurtDays.board(NOW)).games.find((g) => g.game === 'darts501');

  it('hears from the football database’s machine which board is wrong, puts the number right, and takes it back', async () => {
    const version = await storeBoard(DAY);
    await db.sql`INSERT INTO darts501_coverage ${db.sql(w.players.slice(0, 80).map((p) => ({ coverage_id: 'invented', pid: p.id })))}`;
    expect(await look('darts501', NOW)).toEqual({ days: 1, wrong: 0 });
    // Nobody has said a word yet: that is not "nothing wrong".
    expect(await darts()).toMatchObject({ label: 'Darts 501', remake: true, unseen: 60, unread: 1, parts: 'number' });
    expect(await say([{ day: DAY, version, checked: 60, unsure: 9, wrong: [] }, { day: LATER, version: '5', checked: 1, unsure: 0, wrong: [] }])).toEqual({ kept: 1, changed: [LATER], ignored: [] });
    await look('darts501', NOW);
    expect(await darts()).toMatchObject({ unseen: 9, unread: 0 });

    const said = { day: DAY, version, checked: 60, unsure: 9, wrong: [fault(), fault({ kind: 'missing', eid: w.players[70]!.id, name: w.players[70]!.name, has: undefined, is: 171 })] };
    await say([said], { readAt: '2027-03-01T10:00:00Z' });
    // An older word that comes late changes nothing.
    expect(await say([{ ...said, wrong: [] }], { readAt: '2027-02-28T20:00:00Z' })).toEqual({ kept: 0, changed: [], ignored: [DAY] });
    // Sent twice it is one word, and not a new one; another word read at the very same time does not take its place.
    const words = () => db.sql`SELECT *, xmin::text AS written FROM harness.fact_days`;
    const word = await words();
    expect(await say([said], { readAt: '2027-03-01T10:00:00Z' })).toEqual({ kept: 1, changed: [], ignored: [] });
    expect(await say([{ ...said, wrong: [] }], { readAt: '2027-03-01T10:00:00Z' })).toEqual({ kept: 0, changed: [], ignored: [DAY] });
    expect(await words()).toEqual(word);
    expect(await look('darts501', NOW)).toEqual({ days: 1, wrong: 1 });
    expect((await only()).what).toEqual([`${w.players[3]!.name}: the board has 174, the football database has 170 (moss, fern)`, `${w.players[70]!.name} is missing: the football database has 171 for this board (moss, fern)`]);
    const before = await dart();
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'done', canUndo: true });
    const after = await dart();
    const value = (b: ReturnType<typeof board>, i: number) => b.entries.find((e) => e.eid === w.players[i]!.id)?.value;
    expect([value(after.category, 3), value(after.category, 70), after.category.entries.length]).toEqual([170, 171, 61]);
    expect(after.version).toBe(String(versionOf(d501CategorySchema.parse(after.category))));
    expect((await db.sql`SELECT revision FROM darts501_ledger WHERE day = ${DAY} ORDER BY published_at`).map((r) => r.revision)).toEqual([before.version, after.version]);
    // The word was about the board as it was: of the new one the machine has to speak anew.
    expect(await look('darts501', NOW)).toEqual({ days: 1, wrong: 0 });
    expect(await darts()).toMatchObject({ unread: 1 });

    const seen = await only();
    await hurtDays.undo({ ...seen, plan: seen.plan! }, 'Test', NOW);
    expect(await dart()).toEqual(before);
  });

  it('gives a board to a person when only one source speaks against it, or he cannot come in; an old word counts as none', async () => {
    const version = await storeBoard(DAY);
    const asked = async (wrong: object[], at: string) => {
      await say([{ day: DAY, version, checked: 60, unsure: 0, wrong }], { readAt: at });
      await look('darts501', NOW);
      await hurtDays.ask(await only(), 'Test', NOW);
      await work(NOW);
      return only();
    };
    expect(await asked([fault({ by: ['moss'] })], '2027-03-01T01:00:00Z')).toMatchObject({ state: 'person', note: `Only one source speaks against the number of ${w.players[3]!.name}` });
    expect(await asked([fault({ kind: 'mixed', is: null })], '2027-03-01T02:00:00Z')).toMatchObject({ state: 'person', note: expect.stringContaining('is two men') });
    expect(await asked([fault({ kind: 'missing', eid: w.players[70]!.id, has: undefined })], '2027-03-01T03:00:00Z')).toMatchObject({ state: 'person', note: expect.stringContaining('it needs a new board') });
    expect((await dart()).version).toBe(version);
    await look('darts501', new Date('2027-03-02T15:00:00Z'));
    expect((await db.sql`SELECT value->'darts501' AS v FROM harness.policies WHERE key = 'hurt.looks'`)[0]!.v).toMatchObject({ unread: 0 });
    await db.sql`UPDATE harness.fact_days SET read_at = '2027-02-26T03:00:00Z'`;
    expect(await look('darts501', NOW)).toEqual({ days: 1, wrong: 1 });
    expect(await darts()).toMatchObject({ unread: 1, unseen: 60 });

    // What this server knows by itself: two records of one man.
    await db.sql`DELETE FROM harness.fact_days`;
    await db.sql`INSERT INTO footballer_same_man (version, pid, same_as) VALUES (1, ${w.players[4]!.id}, ${w.players[5]!.id})`;
    await look('darts501', NOW);
    expect((await only()).what).toEqual([`${w.players[4]!.name} is on the board twice, under two records`]);
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('which of the two numbers is right') });
  });

  it('changes nothing when the machine takes its word back in the meantime, and shows its word on a Top 10 day too', async () => {
    const version = await storeBoard(DAY);
    const word = (wrong: object[], at: string) => say([{ day: DAY, version, checked: 60, unsure: 0, wrong }], { readAt: at });
    await word([fault()], '2027-03-01T01:00:00Z');
    await look('darts501', NOW);
    await hurtDays.ask(await only(), 'Test', NOW);
    // Right after the plan was made another number is said to be right, or the same one is said again: either way it was not made from that.
    const own = DARTS.plan;
    for (const [is, at] of [[168, '2027-03-01T01:10:00Z'], [168, '2027-03-01T01:20:00Z']] as const) {
      const late = vi.spyOn(DARTS, 'plan').mockImplementationOnce(async (...a) => { const made = await own(...a); await word([fault({ is })], at); return made; });
      await work(NOW);
      late.mockRestore();
      expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('the facts moved on') });
      expect((await dart()).version).toBe(version);
      await db.sql`UPDATE harness.hurt_days SET busy_until = NULL`;
    }
    await word([], '2027-03-01T02:00:00Z');
    await db.sql`UPDATE harness.hurt_days SET busy_until = NULL`;
    await work(NOW);
    expect((await db.sql`SELECT state FROM harness.hurt_days`)[0]!.state).toBe('person');
    await look('darts501', NOW);
    expect((await hurtDays.board(NOW)).days).toEqual([]);

    const slots = Array.from({ length: 10 }, (_, i) => ({ eid: `invented-${i}`, figure: { value: 40 - i, unit: 'goals' } }));
    await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${DAY}, 157, 7, ${db.sql.json({ kind: 'player', tier: 'medium', title: text('Invented ten'), note: null, asOf: null, slots, id: 'invented-hurt', topicKey: 'invented-hurt', release: 'invented', matcher: 1 } as never)})`;
    await say([{ day: DAY, version: '7', checked: 10, unsure: 0, wrong: [fault({ eid: 'invented-0', has: 40, is: 39 })] }], { game: 'tenable' });
    expect(await look('tenable', NOW)).toEqual({ days: 1, wrong: 1 });
    expect(await only()).toMatchObject({ game: 'tenable', canRemake: false, what: [expect.stringContaining('the football database has 39')] });
  });

  it('changes nothing by a word that is more than three days old, neither in the plan nor at the moment of the change', async () => {
    const version = await storeBoard(DAY);
    const old = (hours: number) => db.sql`UPDATE harness.fact_days SET read_at = ${new Date(NOW.getTime() - hours * 3_600_000)}`;
    await say([{ day: DAY, version, checked: 60, unsure: 0, wrong: [fault()] }], { readAt: '2027-03-01T01:00:00Z' });
    await look('darts501', NOW);
    await old(72.1);
    await hurtDays.ask(await only(), 'Test', NOW);
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('more than three days ago') });
    expect((await dart()).version).toBe(version);
    // Fresh when it was planned; the seconds until the change make it too old. The row itself is the same.
    await old(71.9);
    await db.sql`UPDATE harness.hurt_days SET busy_until = NULL`;
    const own = DARTS.facts;
    const late = vi.spyOn(DARTS, 'facts').mockImplementationOnce((db_, d, held, now) => own(db_, d, held, new Date(now.getTime() + 720_000)));
    await work(NOW);
    expect(late).toHaveBeenCalledWith(expect.anything(), expect.anything(), true, NOW);
    late.mockRestore();
    expect(await only()).toMatchObject({ state: 'asked', note: expect.stringContaining('the facts moved on') });
    expect((await dart()).version).toBe(version);
    await db.sql`UPDATE harness.hurt_days SET busy_until = NULL`;
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'done' });
  });

  // ── how many, and when ──

  const lookedAt = (at: Date, games = ALL_GAMES) => db.sql`INSERT INTO harness.policies AS p (key, value, note) VALUES ('hurt.looks', ${db.sql.json(Object.fromEntries(games.map((g) => [g, { at: at.toISOString(), days: 1, failed: '' }])))}, 'test') ON CONFLICT (key) DO UPDATE SET value = p.value || excluded.value`;
  const wrongDays = (game: string, from: string, n: number, over: object = {}) => db.sql`INSERT INTO harness.hurt_days ${db.sql(Array.from({ length: n }, (_, i) => ({ game, day: add(from, i), version: 1, what: ['invented'], ...over })) as never[])}`;
  const askedFor = async () => (await db.sql<Array<{ game: string; day: string }>>`SELECT game, day::text AS day FROM harness.hurt_days WHERE state = 'asked' ORDER BY day, game`).map((r) => `${r.game} ${r.day}`);

  const sawDays = (game: string, days: number) => db.sql`UPDATE harness.policies SET value = jsonb_set(value, ARRAY[${game}, 'days']::text[], to_jsonb(${days}::int)) WHERE key = 'hurt.looks'`;

  it('calls a quarter too much only from eight days looked at, and stops that game alone', async () => {
    await lookedAt(NIGHT);
    await switchTo('hurt.same_fact', true);
    await wrongDays('pistas', '2027-03-04', 2, { fact_key: 'moon' });
    await wrongDays('darts501', '2027-03-04', 1, { fact_key: 'sun' });
    await sawDays('darts501', 3);
    await sawDays('pistas', 3);
    expect(await factStops(db.sql as never, NIGHT)).toEqual([]);
    await sawDays('pistas', 7);
    expect(await factStops(db.sql as never, NIGHT)).toEqual([]);
    await sawDays('pistas', 8);
    expect(await factStops(db.sql as never, NIGHT)).toEqual([]);
    await wrongDays('pistas', '2027-03-06', 1, { fact_key: 'moon' });
    expect((await factStops(db.sql as never, NIGHT)).map((s) => s.game)).toEqual(['pistas']);
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toEqual(['darts501 2027-03-04']);
  });

  it('leaves games without such a fact as they are, countries too', async () => {
    await lookedAt(NIGHT);
    await switchTo('days.buscaminas.store', true);
    await wrongDays('buscaminas', '2027-03-04', 5);
    await wrongDays('tenable', '2027-03-04', 5);
    await switchTo('hurt.same_fact', true);
    const countries = new Map([['tenable.countries', 4]]);
    expect(await tooMany(db.sql as never, NIGHT, countries)).toBeNull();
    expect(await factStops(db.sql as never, NIGHT)).toEqual([]);
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toHaveLength(5);
  });

  it('asks for all days of one mistake, whatever stands in another game or was asked for by a person', async () => {
    await lookedAt(NIGHT);
    await switchTo('hurt.same_fact', true);
    await sawDays('pistas', 60);
    await wrongDays('pistas', '2027-03-12', 6, { fact_key: 'moon' });
    await wrongDays('pistas', '2027-03-20', 1, { state: 'asked', asked_by: 'Test', asked_at: NIGHT, busy_until: '2100-01-01' });
    await wrongDays('tenable', '2027-03-12', 1);
    await wrongDays('darts501', '2027-03-12', 4, { fact_key: 'sun' });
    await hurtDays.runDue(NIGHT);
    const asked = await askedFor();
    expect(asked.filter((d) => d.startsWith('pistas'))).toHaveLength(7);
    // Too few of its days were looked at: three a day, as always.
    expect(asked.filter((d) => d.startsWith('darts501'))).toHaveLength(3);
  });

  it('stops before building a different Darts correction under the old approval', async () => {
    const version = await storeBoard(DAY);
    const evidence = { day: DAY, version, checked: 60, unsure: 0 };
    await say([{ ...evidence, wrong: [fault()] }]);
    await look('darts501', NOW);
    await lookedAt(NOW);
    await switchTo('hurt.same_fact', true);
    await db.sql`UPDATE harness.policies SET value=jsonb_set(value,'{darts501,days}','4') WHERE key='hurt.looks'`;
    await db.sql`UPDATE harness.hurt_days SET state='asked', asked_by='HQ', asked_at=now(), batch_fact=fact_key`;
    await say([{ ...evidence, wrong: [fault({ is: 168 })] }], { readAt: '2027-03-01T10:00:00Z' });
    await work(NOW);
    expect(await only()).toMatchObject({ state: 'found', note: 'The approved fact changed' });
    expect((await dart()).version).toBe(version);
  });

  it.each(['one', 'different', 'many', 'unknown', 'share', 'off'])('uses the single fact limit only with safe coverage (%s)', async (mode) => {
    await lookedAt(NIGHT);
    await switchTo('hurt.same_fact', mode !== 'off');
    await db.sql`UPDATE harness.policies SET value=jsonb_set(value,'{pistas,days}',${mode === 'share' ? '19' : '20'}::jsonb) WHERE key='hurt.looks'`;
    await wrongDays('pistas','2027-03-12',5, { fact_key: mode === 'unknown' ? null : 'shared' });
    if (mode === 'different') await db.sql`UPDATE harness.hurt_days SET fact_key='another' WHERE day='2027-03-12'`;
    if (mode === 'many') await db.sql`UPDATE harness.hurt_days SET fact_key=day::text`;
    await hurtDays.runDue(NIGHT);
    const n = mode === 'one' ? 5 : mode === 'different' || mode === 'off' ? 3 : 0;
    expect(await askedFor()).toHaveLength(n);
    if (n === 0) expect((await factStops(db.sql as never, NIGHT)).map((x) => x.game)).toEqual(['pistas']);
    if (mode === 'one') {
      await switchTo('hurt.same_fact', false);
      await work(NIGHT);
      expect(await askedFor()).toHaveLength(2);
    }
  });

  it('asks the same night for every day of the next ten, and for three later ones a day', async () => {
    await lookedAt(NIGHT);
    await wrongDays('darts501', '2027-03-02', 14);
    await wrongDays('pistas', '2027-03-10', 5);
    await wrongDays('tenable', '2027-03-05', 1);
    await hurtDays.runDue(NIGHT);
    // The 1st is today and the 2nd tomorrow; ten days on is the 11th.
    const soon = [...Array.from({ length: 7 }, (_, i) => `darts501 ${add('2027-03-03', i)}`), 'darts501 2027-03-10', 'pistas 2027-03-10', 'darts501 2027-03-11', 'pistas 2027-03-11'];
    const first = [...soon, 'darts501 2027-03-12', 'pistas 2027-03-12', 'darts501 2027-03-13'];
    expect(await askedFor()).toEqual(first);
    // The same day again, three later ones are asked for already; a day later the next three have their turn, and one that has come near does not count as one of them.
    await db.sql`UPDATE harness.hurt_days SET busy_until = '2100-01-01' WHERE state = 'asked'`;
    await hurtDays.runDue(new Date(NIGHT.getTime() + 3_600_000));
    expect(await askedFor()).toEqual(first);
    const tomorrow = new Date(NIGHT.getTime() + 24.5 * 3_600_000);
    await lookedAt(tomorrow);
    await hurtDays.runDue(tomorrow);
    expect(await askedFor()).toEqual([...first, 'pistas 2027-03-13', 'darts501 2027-03-14', 'pistas 2027-03-14']);
    // Its switch is off: that game is only shown.
    await switchTo('hurt.darts501', false);
    await db.sql`UPDATE harness.hurt_days SET state = 'found', asked_at = NULL, asked_by = NULL, busy_until = NULL`;
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toEqual(['pistas 2027-03-10', 'pistas 2027-03-11', 'pistas 2027-03-12', 'pistas 2027-03-13', 'pistas 2027-03-14']);
  });

  it('asks for nothing before every game had its turn that night', async () => {
    await lookedAt(NIGHT, ALL_GAMES.filter((g) => g !== 'tenable' && g !== 'darts501'));
    await wrongDays('pistas', '2027-03-04', 1);
    await hurtDays.runDue(NIGHT);
    expect((await hurtDays.board(NIGHT)).games.filter((g) => !g.lookedAt).map((g) => g.game)).toEqual(['tenable']);
    expect(await askedFor()).toEqual([]);
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toEqual(['pistas 2027-03-04']);
  });

  it('does nothing by itself on a night a look failed, nor before every game was looked at, and says so', async () => {
    const men = await storeDay(DAY, 0);
    await readyRound(w.players[33]!, 'medium');
    await correct(men[1]!);
    await look('pistas', NIGHT);
    const before = await everything();
    const evening = new Date('2027-02-28T15:00:00Z');
    const hours = (n: number) => new Date(NIGHT.getTime() + n * 3_600_000);
    const tonight = async (at: Date) => (await hurtDays.board(at)).tonight;
    const asked = () => db.sql`UPDATE harness.hurt_days SET state = 'asked', asked_by = 'HQ', asked_at = now(), busy_until = NULL WHERE game = 'pistas'`;
    const state = async () => (await db.sql`SELECT state, asked_by, note FROM harness.hurt_days WHERE game = 'pistas'`)[0];
    // Looked at the evening before is not tonight: what HQ asked for then waits, and keeps its place.
    await lookedAt(evening);
    await asked();
    await work(NIGHT);
    expect(await state()).toMatchObject({ state: 'asked', asked_by: 'HQ', note: expect.stringContaining('until every game was looked at') });
    expect(await tonight(NIGHT)).toEqual({ failed: [], left: expect.arrayContaining(['Top 10', 'Darts 501']) });

    // One look fails, all others work.
    await lookedAt(NIGHT, ALL_GAMES.filter((g) => g !== 'tenable'));
    const broken = vi.spyOn(db.sql, 'begin').mockRejectedValueOnce(new Error('invented'));
    await db.sql`UPDATE harness.hurt_days SET busy_until = '2100-01-01'`;
    await expect(hurtDays.runDue(NIGHT)).rejects.toThrow('invented');
    broken.mockRestore();
    await db.sql`UPDATE harness.hurt_days SET state = 'found', asked_at = NULL, asked_by = NULL, busy_until = NULL`;
    // The rounds that follow find no game due for two hours, then the look works: still a night with a hole in it.
    for (const n of [0.5, 1, 2.5, 3, 12]) {
      await hurtDays.runDue(hours(n));
      expect(await state()).toMatchObject({ state: 'found', asked_by: null });
      expect(await tonight(hours(n))).toEqual({ failed: ['Top 10'], left: [] });
    }
    await asked();
    await work(NOW);
    expect(await state()).toMatchObject({ state: 'asked', note: expect.stringContaining('waits for the next night') });
    expect(await everything()).toBe(before);
    // The next night every look works; at the very moment of the change one does not.
    const next = hours(24);
    await lookedAt(next);
    expect(await tonight(next)).toBeNull();
    await db.sql`UPDATE harness.hurt_days SET busy_until = NULL`;
    const own = WHO_AM_I.facts;
    const late = vi.spyOn(WHO_AM_I, 'facts').mockImplementationOnce(async (...a) => { await db.sql`UPDATE harness.policies SET value = jsonb_set(value, '{minuto,failed}', ${db.sql.json(next.toISOString())}) WHERE key = 'hurt.looks'`; return own(...a); });
    await work(next);
    late.mockRestore();
    expect(await state()).toMatchObject({ state: 'asked', asked_by: 'HQ', note: expect.stringContaining('waits for the next night') });
    expect(await everything()).toBe(before);
    // A person who asks does not wait for the looks.
    await db.sql`UPDATE harness.hurt_days SET state = 'found'`;
    await hurtDays.ask((await hurtDays.board(next)).days[0]!, 'Test', next);
    await work(next);
    expect((await state())!.state).toBe('done');
  });

  it('says of each game whether HQ changes its days by itself', async () => {
    const byItself = async () => (await hurtDays.board(NOW)).games.filter((g) => g.byItself).map((g) => g.game);
    for (const g of ['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race']) await switchTo(`days.${g}.store`, false);
    expect(await byItself()).toEqual(['pistas', 'darts501']);
    await switchTo('hurt.darts501', false);
    expect(await byItself()).toEqual(['pistas']);
    await switchTo('hurt.auto', false);
    expect(await byItself()).toEqual([]);
    expect((await hurtDays.board(NOW)).tonight).toBeNull();
  });

  it('stops everything when too many days are wrong at once, also what it asked for before, and still does what a person asks for', async () => {
    await lookedAt(NIGHT);
    await wrongDays('tenable', '2027-03-04', 20);
    await wrongDays('pistas', '2027-03-06', 5);
    expect(await tooMany(db.sql as never, NIGHT)).toBeNull();
    // Given to a person already, put back by one, too near by now: these are not counted.
    await wrongDays('darts501', '2027-03-06', 3, { state: 'person' });
    await wrongDays('darts501', '2027-03-10', 3, { asked_at: NIGHT, asked_by: 'Test' });
    await wrongDays('darts501', '2027-02-27', 4);
    expect(await tooMany(db.sql as never, NIGHT)).toBeNull();
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toHaveLength(5);
    await wrongDays('tenable', '2027-04-04', 1);
    expect(await tooMany(db.sql as never, NIGHT)).toEqual({ days: 26, most: 25, games: [{ label: 'Top 10', days: 21 }, { label: 'Who Am I?', days: 5 }] });
    expect((await hurtDays.board(NIGHT)).stopped).toEqual({ days: 26, most: 25 });
    await work(NIGHT);
    await work(NIGHT);
    expect(await askedFor()).toEqual([]);
    expect((await db.sql`SELECT DISTINCT state, asked_by, note FROM harness.hurt_days WHERE game = 'pistas'`)).toEqual([{ state: 'found', asked_by: null, note: expect.stringContaining('26 days are called wrong at once') }]);
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toEqual([]);

    const men = await storeDay(DAY, 0);
    await readyRound(w.players[33]!, 'medium');
    await correct(men[1]!);
    const [{ version }] = await db.sql<[{ version: string }]>`SELECT content_version::text AS version FROM pistas_days WHERE day = ${DAY}`;
    await db.sql`INSERT INTO harness.hurt_days (game, day, version, what) VALUES ('pistas', ${DAY}, ${version}, '{invented}')`;
    await hurtDays.ask({ game: 'pistas', day: DAY, version }, 'Test', NIGHT);
    await work(NIGHT);
    expect((await db.sql`SELECT state FROM harness.hurt_days WHERE game = 'pistas' AND day = ${DAY}`)[0]!.state).toBe('done');
    // A person looked and found the facts right.
    await switchTo('hurt.most', 40);
    await hurtDays.runDue(NIGHT);
    expect(await askedFor()).toHaveLength(5);
  });

  it('stops between the plan and the change too', async () => {
    const men = await storeDay(DAY, 0);
    await readyRound(w.players[33]!, 'medium');
    await correct(men[1]!);
    await look('pistas', NIGHT);
    await lookedAt(NIGHT);
    const before = await everything();
    await db.sql`UPDATE harness.hurt_days SET state = 'asked', asked_by = 'HQ', asked_at = now()`;
    const own = WHO_AM_I.facts;
    const late = vi.spyOn(WHO_AM_I, 'facts').mockImplementationOnce(async (...a) => { await wrongDays('tenable', '2027-03-04', 26); return own(...a); });
    await work(NIGHT);
    late.mockRestore();
    expect(await everything()).toBe(before);
    expect((await db.sql`SELECT state, note FROM harness.hurt_days WHERE game = 'pistas'`)[0]).toMatchObject({ state: 'found', note: expect.stringContaining('called wrong at once') });
  });

  it('counts the judge’s readings of wrong days apart from those of missing days', async () => {
    const reading = (seen: string) => db.sql`INSERT INTO harness.day_readings (game, status, made, seen, finished_at) VALUES ('conexiones', 'done', '[]', ${seen}, now())`;
    for (let i = 0; i < 6; i += 1) await reading('x');
    const room = () => Promise.all([hasRoom(db.sql as never, 'conexiones'), hasRoom(db.sql as never, 'conexiones', true)]);
    expect(await room()).toEqual([false, true]);
    await db.sql`DELETE FROM harness.day_readings`;
    for (let i = 0; i < 24; i += 1) await reading(`${MISTAKE}x`);
    expect(await room()).toEqual([true, false]);
    await db.sql`DELETE FROM harness.day_readings`;
  });
});

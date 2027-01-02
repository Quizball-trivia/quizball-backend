import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with the duel_rounds_from_days migration applied: DUEL_DAYS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_dueldays */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.DUEL_DAYS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { duelDays } = await import('../../src/modules/harness/harness.duel-days.js');
const { answerAdds } = await import('../../src/modules/harness/harness.answer-adds.js');
const { duelPoolOverlap } = await import('../../src/modules/buscaminas/buscaminas.seed.js');
const { duelRepo } = await import('../../src/modules/duel/duel.repo.js');
const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { seenNow } = await import('../../src/modules/harness/harness.days.judge.js');
const { qualityReader } = await import('../../src/modules/harness/harness.quality.js');
const { inLetters, inventedGoal } = await import('./minuto-hq.fixtures.js');
const { LANGS } = await import('../../src/modules/harness/harness.days.facts.js');

// Invented footballers only: this repository is public.
const all = (s: string) => Object.fromEntries(LANGS.map((l) => [l, `${s} ${l}`]));
const name = (s: string) => Object.fromEntries(LANGS.map((l) => [l, s]));
const who = (s: string) => ({
  id: 'r', difficulty: 'easy', answer: { display: name(s), accepted: [s.toLowerCase()] },
  clues: Array.from({ length: 10 }, (_, c) => ({ kind: c < 3 ? 'position' : 'fact', icon: null, text: all(`clue ${c}`) })),
});
const mines = (id: string, claim: string) => ({ id, difficulty: 'medium', prompt: all(claim), cards: Array.from({ length: 16 }, (_, i) => ({ id: `c${i}`, name: `Man ${i}`, img: `/p/${i}.webp` })) });
const twelve = Array.from({ length: 12 }, (_, i) => `c${i}`);
const TODAY = '2026-12-25';

describe.skipIf(!url)('friend duels take the good rounds of past days', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 4 }); });
  const clean = async () => {
    await db.sql`DELETE FROM duel_pool`;
    await db.sql`DELETE FROM pistas_days`;
    await db.sql`DELETE FROM buscaminas_days`;
    await db.sql`DELETE FROM minuto_days`;
    await db.sql`DELETE FROM ultimo_days`;
    await db.sql`DELETE FROM harness.past_days`;
    await db.sql`DELETE FROM harness.day_rounds WHERE game = 'pistas'`;
    await db.sql`DELETE FROM harness.quality_readings WHERE game IN ('duels', 'pistas', 'buscaminas')`;
    await db.sql`DELETE FROM harness.content_marks WHERE game IN ('pistas', 'buscaminas')`;
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'duels.past_days'`;
  };
  beforeEach(clean);
  afterAll(async () => { await clean(); await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'duels.past_days'`; await db.sql.end(); });

  const pistasDay = (day: string, number: number, names: string[]) =>
    db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES (${day}, ${number}, 1, ${db.sql.json(names.map(who) as never)})`;
  const minesDay = (day: string, number: number, claims: string[]) =>
    db.sql`INSERT INTO buscaminas_days (day, number, content_version, board, answers) VALUES (${day}, ${number}, 1, ${db.sql.json({ rounds: claims.map((c, i) => mines(`r${i}`, c)) } as never)}, ${db.sql.json(Object.fromEntries(claims.map((_, i) => [`r${i}`, twelve])) as never)})`;
  const say = async (game: string, shelf: string, itemId: string, item: { title: string; lines: unknown }, verdict: string, doubt = '') =>
    db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, doubt, why, model) VALUES (${game}, ${shelf}, ${itemId}, '', ${item.title}, ${db.sql.json(item.lines as never)}, '{}', '', ${verdict}, '{}', ${doubt}, '', 'test')`;
  const bad = (game: string, shelf: string, itemId: string, title = 'x') =>
    db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES (${game}, ${shelf}, ${itemId}, 'bad', '{}', '', ${title}, '[]', '{}', '', 'Ann', 'm1')`;
  const pool = async () => (await db.sql<Array<{ id: string; enabled: boolean; day_part: string | null; held: string | null }>>`SELECT game || ':' || item_id AS id, enabled, day_part, held FROM duel_pool ORDER BY 1`)
    .map((r) => [r.id, r.day_part, r.held, r.enabled]);
  const shown = async (id: string) => (await SHELVES.duel.items('duels', { page: 0, ids: [id] })).items[0]!;

  it('brings an old goal in with the Georgian name of its scorer, and holds one whose name nobody knows', async () => {
    const [id, version] = ['11111111-2222-4333-8444-555555555555', '22222222-2222-4333-8444-555555555555'];
    const goal = (i: number, photo: string | null = null) => {
      const g = inventedGoal(i, 'easy');
      const full = (n: Record<string, string>) => ({ ...Object.fromEntries(LANGS.map((l) => [l, inLetters(n.en!, l)])), ...n });
      return { ...g, home: { ...g.home, name: full(g.home.name) }, away: { ...g.away, name: full(g.away.name) }, scorer: { photo, name: { ...full(g.scorer.name), ka: g.scorer.name.en } } };
    };
    const old = [goal(1), goal(2, `football-grid/v1/players/${id}.webp`), goal(3)];
    const twin = inventedGoal(50, 'easy', { scorer: 1 });
    const ours = (work: (tx: postgres.TransactionSql) => Promise<unknown>) => db.sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await work(tx); });
    const gone = (tx: postgres.TransactionSql) => tx`DELETE FROM football_grid_judge_players WHERE judge_version_id = ${version}`.then(() => tx`DELETE FROM football_grid_judge_versions WHERE id = ${version}`);
    await ours(async (tx) => {
      await gone(tx);
      await tx`INSERT INTO football_grid_judge_versions (id, label, status, ready_at) VALUES (${version}, 'invented-names', 'active', now())`;
      await tx`INSERT INTO football_grid_judge_players (judge_version_id, football_player_id, name_en, name_ka) VALUES (${version}, ${id}, 'Darro Two', 'დარო ორი')`;
    });
    try {
      await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('minuto', ${twin.id}, 'easy', ${twin.fingerprint}, ${db.sql.json(twin as never)}, true)`;
      await db.sql`INSERT INTO minuto_days (day, number, content_version, goals) VALUES ('2026-11-23', 1, 1, ${db.sql.json(old as never)})`;
      expect(await duelDays.bringIn(TODAY)).toBe(3);
      const came = await db.sql<Array<{ item_id: string; ka: string; held: string | null }>>`SELECT item_id, payload -> 'scorer' -> 'name' ->> 'ka' AS ka, held FROM duel_pool WHERE day_part IS NOT NULL`;
      expect(new Map(came.map((r) => [r.item_id, [r.ka, r.held]]))).toEqual(new Map([[old[0]!.id, [twin.scorer.name.ka, null]], [old[1]!.id, ['დარო ორი', null]], [old[2]!.id, [old[2]!.scorer.name.en, 'language']]]));
      // A name mended in the copy by hand is still there when the day is copied again.
      await db.sql`UPDATE duel_pool SET payload = jsonb_set(payload, '{scorer,name,ka}', '"დარო სამი"') WHERE item_id = ${old[2]!.id}`;
      await db.sql`UPDATE minuto_days SET content_version = 2 WHERE day = '2026-11-23'`;
      await duelDays.bringIn(TODAY);
      expect((await db.sql`SELECT payload -> 'scorer' -> 'name' ->> 'ka' AS ka, held FROM duel_pool WHERE item_id = ${old[2]!.id}`)[0]).toEqual({ ka: 'დარო სამი', held: null });
      const [day] = await db.sql<Array<{ goals: unknown }>>`SELECT goals FROM minuto_days WHERE day = '2026-11-23'`;
      expect(day!.goals).toEqual(JSON.parse(JSON.stringify(old)));
    } finally { await ours(gone); }
  });

  it('brings an old list in with its footballers in Georgian letters, and keeps a name mended in the copy', async () => {
    const version = '22222222-2222-4333-8444-555555555555';
    const men = ['Berko Tarn', 'Kelvo Umbrio', 'Dorvo Lent', 'Mirko Vane', 'Talvo Rusk', 'Zarko Pell', 'Arvo Quint', 'Selmo Brode'];
    const list = { id: 'men', difficulty: 'easy', title: name('Invented men'), hint: name('None of them is real'), answers: men.map((en, i) => ({ id: `a${i}`, display: name(en), aliases: [] })) };
    const ours = (work: (tx: postgres.TransactionSql) => Promise<unknown>) => db.sql.begin(async (tx) => { await tx`SET LOCAL session_replication_role = replica`; await work(tx); });
    const gone = (tx: postgres.TransactionSql) => tx`DELETE FROM football_grid_judge_players WHERE judge_version_id = ${version}`.then(() => tx`DELETE FROM football_grid_judge_versions WHERE id = ${version}`);
    await ours(async (tx) => {
      await gone(tx);
      await tx`INSERT INTO football_grid_judge_versions (id, label, status, ready_at) VALUES (${version}, 'invented-names', 'active', now())`;
      for (const [i, en] of men.slice(0, 7).entries()) await tx`INSERT INTO football_grid_judge_players (judge_version_id, football_player_id, name_en, name_ka) VALUES (${version}, ${`11111111-2222-4333-8444-55555555555${i}`}, ${en}, ${inLetters(en, 'ka')})`;
    });
    const shown = async () => (await db.sql<Array<{ ka: string }>>`SELECT a -> 'display' ->> 'ka' AS ka FROM duel_pool, jsonb_array_elements(payload -> 'answers') a WHERE day_part IS NOT NULL`).map((r) => r.ka);
    try {
      await db.sql`INSERT INTO ultimo_days (day, number, content_version, categories) VALUES ('2026-11-23', 1, 1, ${db.sql.json([list] as never)})`;
      expect(await duelDays.bringIn(TODAY)).toBe(1);
      expect(await shown()).toEqual([...men.slice(0, 7).map((m) => inLetters(m, 'ka')), 'Selmo Brode']);
      await db.sql`UPDATE duel_pool SET payload = jsonb_set(payload, '{answers,7,display,ka}', '"სელმო ბროდე"') WHERE item_id = 'men'`;
      await db.sql`UPDATE ultimo_days SET content_version = 2`;
      await duelDays.bringIn(TODAY);
      expect((await shown())[7]).toBe('სელმო ბროდე');
      const [day] = await db.sql<Array<{ categories: unknown }>>`SELECT categories FROM ultimo_days`;
      expect(day!.categories).toEqual([list]);
    } finally { await ours(gone); }
  });

  it('only days played more than a month ago, each once, and a footballer once', async () => {
    await pistasDay('2026-11-23', 1, ['Berko Tarn', 'Kelvo Umbrio']);
    await pistasDay('2026-11-24', 2, ['Kelvo Umbrio', 'Dorvo Lent']);
    await pistasDay('2026-11-25', 3, ['Mirko Vane']);
    expect(await duelDays.bringIn(TODAY)).toBe(4);
    expect(await pool()).toEqual([
      ['pistas:d20261123-1', '2026-11-23:0', null, false], ['pistas:d20261123-2', '2026-11-23:1', null, false],
      ['pistas:d20261124-1', '2026-11-24:0', null, false], ['pistas:d20261124-2', '2026-11-24:1', null, false],
    ]);
    expect(await duelDays.bringIn(TODAY)).toBe(0);
    expect(await duelDays.bringIn('2026-12-26')).toBe(1);
    // Of two that ask the same the one of the newer day is asked; the other waits, unread, until that one leaves.
    for (const n of ['d20261123-2', 'd20261124-1']) await say('duels', 'duel', `pistas:${n}`, await shown(`pistas:${n}`), 'good');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    expect((await pool()).filter((r) => r[2] || r[3])).toEqual([['pistas:d20261123-2', '2026-11-23:1', 'repeat', false], ['pistas:d20261124-1', '2026-11-24:0', null, true]]);
    expect(await duelDays.unread('pistas', 10)).toEqual(['pistas:d20261125-1', 'pistas:d20261124-2', 'pistas:d20261123-1']);
    await bad('pistas', 'days', '2026-11-24:0');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 1 });
    expect((await pool()).filter((r) => r[2] || r[3])).toEqual([['pistas:d20261123-2', '2026-11-23:1', null, true], ['pistas:d20261124-1', '2026-11-24:0', 'repeat', false]]);
  });

  it('asks a round once it is called good: by the word said of it in its day, or by the reader here', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn', 'Kelvo Umbrio', 'Dorvo Lent', 'Mirko Vane']);
    await duelDays.bringIn(TODAY);
    await say('pistas', 'days', '2026-11-20:0', await shown('pistas:d20261120-1'), 'good');
    await say('pistas', 'days', '2026-11-20:1', { title: 'Another man', lines: [] }, 'good');
    await say('duels', 'duel', 'pistas:d20261120-3', await shown('pistas:d20261120-3'), 'good', 'He never played there');
    expect(await duelDays.unread('pistas', 10)).toEqual(['pistas:d20261120-4', 'pistas:d20261120-2', 'pistas:d20261120-1'].sort((a, b) => a.localeCompare(b)).reverse());
    expect(await duelDays.keepWord()).toBe(1);
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    expect((await duelRepo.pickPool('pistas', [], { easy: 10 })).map((i) => i.item_id)).toEqual(['d20261120-1']);
    expect((await shown('pistas:d20261120-1')).madeBy).toMatch(/^From the day of .*20 Nov$/);
    // Somebody calls it bad: out it goes, and the switch takes everything out.
    await say('duels', 'duel', 'pistas:d20261120-4', await shown('pistas:d20261120-4'), 'good');
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES ('pistas', 'duel', 'pistas:d20261120-1', 'bad', '{}', '', 'Its old words', '[]', '{}', '', 'Ann', 'm1')`;
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    await db.sql`UPDATE harness.content_marks SET title = ${(await shown('pistas:d20261120-1')).title} WHERE item_id = 'pistas:d20261120-1'`;
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 0, out: 1 });
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'duels.past_days'`;
    expect(await duelDays.runDue()).toEqual({ added: 0, asked: 0, out: 1 });
    expect(await duelDays.unread('pistas', 10)).toEqual([]);
  });

  it('a claim a day asks again rests, a loaded round is left alone, and neither stops a new day', async () => {
    await minesDay('2026-11-20', 1, ['Alpha', 'Beta']);
    await duelDays.bringIn(TODAY);
    for (const n of [1, 2]) await say('duels', 'duel', `buscaminas:d20261120-${n}`, await shown(`buscaminas:d20261120-${n}`), 'good');
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('buscaminas', 'mine', 'easy', 'f', ${db.sql.json({ ...mines('mine', 'Gamma'), ok: twelve } as never)}, true)`;
    await minesDay('2026-12-30', 2, ['Alpha']);
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    expect((await pool()).filter((r) => r[3]).map((r) => r[0])).toEqual(['buscaminas:d20261120-2', 'buscaminas:mine']);
    const rounds = (claims: string[]) => [{ day: '2026-12-31', number: 3, contentVersion: 1, board: { rounds: claims.map((c, i) => mines(`r${i}`, c)) }, answers: {} }] as never;
    expect(await duelPoolOverlap(db.sql as never, rounds(['Beta']))).toEqual([]);
    expect(await duelPoolOverlap(db.sql as never, rounds(['Gamma']))).toHaveLength(1);
  });

  it('a claim is read once, however many days asked it, and not while it rests', async () => {
    await minesDay('2026-11-19', 1, ['Alpha', 'Beta', 'Gamma']);
    await minesDay('2026-11-20', 2, ['Alpha', 'Beta']);
    await minesDay('2026-12-30', 3, ['Beta']);
    await duelDays.bringIn(TODAY);
    expect(await duelDays.unread('buscaminas', 10, TODAY)).toEqual(['buscaminas:d20261120-1', 'buscaminas:d20261119-3']);
    await say('duels', 'duel', 'buscaminas:d20261119-1', await shown('buscaminas:d20261119-1'), 'bad');
    expect(await duelDays.unread('buscaminas', 10, TODAY)).toEqual(['buscaminas:d20261119-3']);
  });

  it('a round somebody called bad on its day is not asked, whatever the reader says', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn', 'Kelvo Umbrio']);
    await duelDays.bringIn(TODAY);
    for (const n of [1, 2]) await say('duels', 'duel', `pistas:d20261120-${n}`, await shown(`pistas:d20261120-${n}`), 'good');
    await bad('pistas', 'days', '2026-11-20:0');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    expect((await pool()).map((r) => r[3])).toEqual([false, true]);
  });

  const putDay = (rounds: unknown[], version = 1) => db.sql`
    INSERT INTO pistas_days (day, number, content_version, rounds) VALUES ('2026-11-20', 1, ${version}, ${db.sql.json(rounds as never)})
    ON CONFLICT (day) DO UPDATE SET rounds = excluded.rounds, content_version = excluded.content_version`;

  it('takes a round again when its day got the missing language or was corrected, and has it read again', async () => {
    const lacks = who('Berko Tarn');
    delete (lacks.clues[4]!.text as Record<string, string>).el;
    await putDay([lacks, who('Kelvo Umbrio')]);
    expect(await duelDays.bringIn(TODAY)).toBe(2);
    await say('duels', 'duel', 'pistas:d20261120-2', await shown('pistas:d20261120-2'), 'good');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    expect(await duelDays.bringIn(TODAY)).toBe(0);
    expect((await pool()).map((r) => r[2])).toEqual(['language', null]);
    // The language arrives; the second man turns out to be another one. He is off at once: nobody has read him.
    await putDay([who('Berko Tarn'), who('Dorvo Lent')], 2);
    expect(await duelDays.bringIn(TODAY)).toBe(0);
    expect(await pool()).toEqual([['pistas:d20261120-1', '2026-11-20:0', null, false], ['pistas:d20261120-2', '2026-11-20:1', null, false]]);
    expect((await shown('pistas:d20261120-2')).title).toContain('Dorvo Lent');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 0, out: 0 });
    expect(await duelDays.unread('pistas', 10)).toHaveLength(2);
    // A round that left its day leaves duels.
    await putDay([who('Berko Tarn')], 3);
    await duelDays.bringIn(TODAY);
    expect((await pool()).map((r) => r[0])).toEqual(['pistas:d20261120-1']);
  });

  it('one more accepted spelling takes nobody out; a word said of older words lets nobody in', async () => {
    await putDay([who('Berko Tarn'), who('Kelvo Umbrio')]);
    await duelDays.bringIn(TODAY);
    const old = await shown('pistas:d20261120-2');
    await say('duels', 'duel', 'pistas:d20261120-1', await shown('pistas:d20261120-1'), 'good');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    const more = who('Berko Tarn');
    more.answer.accepted.push('tarni');
    await putDay([more, who('Dorvo Lent')], 2);
    await duelDays.bringIn(TODAY);
    expect((await duelRepo.pickPool('pistas', [], { easy: 10 })).map((i) => (i.payload as typeof more).answer.accepted)).toEqual([['berko tarn', 'tarni']]);
    // The reader was given the second one before it was corrected, and answers now.
    await say('duels', 'duel', 'pistas:d20261120-2', old, 'good');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 0, out: 0 });
    expect(await duelDays.unread('pistas', 10)).toEqual(['pistas:d20261120-2']);
  });

  it('a spelling added to a round stays when only the loaded rounds change, and when its day is corrected', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn', 'Kelvo Umbrio']);
    await duelDays.bringIn(TODAY);
    const accepted = async () => (await db.sql<Array<{ a: string[] }>>`SELECT payload->'answer'->'accepted' AS a FROM duel_pool WHERE item_id = 'd20261120-1'`)[0]!.a;
    await db.sql`UPDATE duel_pool SET payload = jsonb_set(payload, '{answer,accepted}', '["berko tarn", "berco tarn"]') WHERE item_id = 'd20261120-1'`;
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('pistas', 'loaded-1', 'easy', 'loaded', ${db.sql.json(who('Mirko Vane') as never)}, true)`;
    expect(await duelDays.bringIn(TODAY)).toBe(0);
    expect(await accepted()).toEqual(['berko tarn', 'berco tarn']);
    // The days were looked at: who asks the same as the loaded one is told anew.
    await db.sql`UPDATE duel_pool SET payload = ${db.sql.json(who('Kelvo Umbrio') as never)}, fingerprint = (SELECT fingerprint FROM duel_pool WHERE item_id = 'd20261120-2') WHERE item_id = 'loaded-1'`;
    await duelDays.bringIn(TODAY);
    expect((await db.sql`SELECT twins FROM duel_pool WHERE item_id = 'd20261120-2'`)[0]!.twins).toEqual(['loaded-1']);
    expect(await accepted()).toEqual(['berko tarn', 'berco tarn']);
    // Somebody adds one while the days are looked at: nothing is written over, and the next look takes it along.
    await db.sql`UPDATE duel_pool SET updated_at = now() WHERE item_id = 'loaded-1'`;
    const other = postgres(url!, { max: 1 });
    await other.begin(async (tx) => {
      await tx`UPDATE duel_pool SET payload = jsonb_set(payload, '{answer,accepted}', '["berko tarn", "berco tarn", "berko tam"]') WHERE item_id = 'd20261120-1'`;
      const look = duelDays.bringIn(TODAY);
      await vi.waitFor(async () => expect(await db.sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).toHaveLength(1), { timeout: 5_000 });
      return { look };
    }).then(({ look }) => look);
    await other.end();
    expect(await accepted()).toEqual(['berko tarn', 'berco tarn', 'berko tam']);
    await duelDays.bringIn(TODAY);
    expect(await accepted()).toEqual(['berko tarn', 'berco tarn', 'berko tam']);
    // Only spellings stay: every other word is the day's.
    await db.sql`UPDATE duel_pool SET payload = jsonb_set(payload, '{clues,0,text,en}', '"another clue"') WHERE item_id = 'd20261120-1'`;
    await db.sql`UPDATE duel_pool SET updated_at = now() WHERE item_id = 'loaded-1'`;
    await duelDays.bringIn(TODAY);
    expect((await db.sql`SELECT payload#>>'{clues,0,text,en}' AS clue FROM duel_pool WHERE item_id = 'd20261120-1'`)[0]!.clue).toBe('clue 0 en');
    expect(await accepted()).toEqual(['berko tarn', 'berco tarn', 'berko tam']);
    await db.sql`UPDATE pistas_days SET rounds = ${db.sql.json(['Berko Tarn', 'Kelvo Umbrio'].map(who) as never)} WHERE day = '2026-11-20'`;
    await duelDays.bringIn(TODAY);
    expect(await accepted()).toEqual(['berko tarn', 'berco tarn', 'berko tam']);
    // Another footballer in his place takes none of them over.
    await db.sql`UPDATE pistas_days SET rounds = ${db.sql.json(['Dorvo Lent', 'Kelvo Umbrio'].map(who) as never)} WHERE day = '2026-11-20'`;
    await duelDays.bringIn(TODAY);
    expect(await accepted()).toEqual(['dorvo lent']);
  });

  it('a list: what the Answer Tester added stays, what somebody took out of the day goes from the copy too', async () => {
    const list = (aliases: Record<number, string[]>, left = 9) => ({ id: 'quill-cups', difficulty: 'easy', title: all('Quill cups'), hint: all('hint'),
      answers: Array.from({ length: left }, (_, i) => ({ id: `a${i}`, display: name(`Vesper ${'abcdefghi'[i]}`), aliases: aliases[i] ?? [] })) });
    const setDay = (content: unknown) => db.sql`INSERT INTO ultimo_days (day, number, content_version, categories) VALUES ('2026-11-20', 1, 1, ${db.sql.json([content] as never)}) ON CONFLICT (day) DO UPDATE SET categories = excluded.categories`;
    const copy = async () => (await db.sql<Array<{ answers: Array<{ id: string; aliases: string[] }> }>>`SELECT payload->'answers' AS answers FROM duel_pool WHERE game = 'ultimo'`)[0]!.answers;
    const of = async (id: string) => (await copy()).find((a) => a.id === id)?.aliases;
    const add = (at: string, text: string) => answerAdds.write(db.sql as never, { table: 'duel_pool', key: 'quill-cups', at, added: [text] }, 'add');
    try {
      await setDay(list({ 1: ['vesp b', 'wrong one'] }));
      expect(await duelDays.bringIn(TODAY)).toBe(1);
      expect(await add('a1', 'vespr b')).toEqual(['vespr b']);
      expect(await add('a8', 'vespr i')).toEqual(['vespr i']);
      // A wrong spelling is taken out of the day: it goes, the added one stays.
      await setDay(list({ 1: ['vesp b'] }));
      await duelDays.bringIn(TODAY);
      expect([await of('a1'), await of('a8')]).toEqual([['vesp b', 'vespr b'], ['vespr i']]);
      // A wrong answer is taken out of the day: its added spelling goes with it.
      await setDay(list({ 1: ['vesp b'] }, 8));
      await duelDays.bringIn(TODAY);
      expect([await of('a1'), await of('a8'), (await copy()).length]).toEqual([['vesp b', 'vespr b'], undefined, 8]);
      // The same list in another place of the day keeps them.
      await db.sql`UPDATE ultimo_days SET categories = ${db.sql.json([{ ...list({}), id: 'other-cups', title: all('Other cups'), answers: list({}).answers.map((a) => ({ ...a, display: name(`Other ${a.id}`) })) }, list({ 1: ['vesp b'] }, 8)] as never)} WHERE day = '2026-11-20'`;
      await duelDays.bringIn(TODAY);
      const [moved] = await db.sql<Array<{ part: string; aliases: string[] }>>`SELECT day_part AS part, payload#>'{answers,1,aliases}' AS aliases FROM duel_pool WHERE item_id = 'quill-cups'`;
      expect(moved).toEqual({ part: '2026-11-20:1', aliases: ['vesp b', 'vespr b'] });
      // A server with older code looked at the day: what it wrote down is of another look, so the day is looked at once more.
      const written = async () => (await db.sql`SELECT spellings->'rounds'->'quill-cups'->'a1' AS own, spellings->>'version' = version AS fits FROM harness.past_days WHERE game = 'ultimo'`)[0]!;
      for (const older of [db.sql`spellings = NULL`, db.sql`spellings = jsonb_set(spellings, '{version}', '"1:0:1"')`]) {
        await db.sql`UPDATE harness.past_days SET ${older} WHERE game = 'ultimo'`;
        await duelDays.bringIn(TODAY);
        expect(await written()).toEqual({ own: ['vesp b'], fits: true });
        expect((await db.sql`SELECT payload#>'{answers,1,aliases}' AS a FROM duel_pool WHERE item_id = 'quill-cups'`)[0]!.a).toEqual(['vesp b', 'vespr b']);
      }
    } finally {
      await db.sql`DELETE FROM ultimo_days WHERE day = '2026-11-20'`;
    }
  });

  it('a corrected round is told apart from the others again, from both sides', async () => {
    await pistasDay('2026-11-21', 2, ['Berko Tarn']);
    await putDay([who('Berko Tarn')]);
    await duelDays.bringIn(TODAY);
    for (const n of ['d20261121-1', 'd20261120-1']) await say('duels', 'duel', `pistas:${n}`, await shown(`pistas:${n}`), 'good');
    await duelDays.settle(true, TODAY);
    expect((await pool()).map((r) => r[2])).toEqual(['repeat', null]);
    await putDay([who('Dorvo Lent')], 2);
    await duelDays.bringIn(TODAY);
    await say('duels', 'duel', 'pistas:d20261120-1', await shown('pistas:d20261120-1'), 'good');
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 0 });
    // What a person loads later counts as well: the days are looked at again.
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('pistas', 'mine', 'easy', 'f', ${db.sql.json({ ...who('Dorvo Lent'), id: 'mine' } as never)}, true)`;
    expect(await duelDays.bringIn(TODAY)).toBe(0);
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 0, out: 1 });
    expect((await pool()).filter((r) => r[3]).map((r) => r[0])).toEqual(['pistas:d20261121-1', 'pistas:mine']);
  });

  it('called bad where the agents wrote it counts too', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn']);
    await duelDays.bringIn(TODAY);
    await say('duels', 'duel', 'pistas:d20261120-1', await shown('pistas:d20261120-1'), 'good');
    const [r] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status, used_on) VALUES ('pistas', 'easy', 'Berko Tarn', 'berkotarn', 'used', '2026-11-20') RETURNING id`;
    await bad('pistas', 'rounds', r!.id);
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 0, out: 0 });
  });

  it('friends get them, a match that counts does not', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn']);
    await duelDays.bringIn(TODAY);
    await say('duels', 'duel', 'pistas:d20261120-1', await shown('pistas:d20261120-1'), 'good');
    await duelDays.settle(true, TODAY);
    const pick = async (pastDays?: boolean) => (await roomRepo.pickPool('pistas', [], { easy: 5 }, null, null, null, 'pool', pastDays)).map((i) => i.item_id);
    expect([await pick(true), await pick()]).toEqual([['d20261120-1'], []]);
  });

  it('a broken day stops neither the other games nor the rounds that must leave', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn']);
    await duelDays.bringIn(TODAY);
    await say('duels', 'duel', 'pistas:d20261120-1', await shown('pistas:d20261120-1'), 'good');
    await duelDays.settle(true, TODAY);
    await bad('pistas', 'duel', 'pistas:d20261120-1', (await shown('pistas:d20261120-1')).title);
    await db.sql`INSERT INTO buscaminas_days (day, number, content_version, board, answers) VALUES ('2026-11-21', 1, 1, '{"rounds": [null, 7]}', '{}')`;
    await db.sql`ALTER TABLE pistas_days RENAME TO pistas_days_away`;
    try {
      expect(await duelDays.runDue()).toEqual({ added: 0, asked: 0, out: 1 });
    } finally {
      await db.sql`ALTER TABLE pistas_days_away RENAME TO pistas_days`;
    }
  });

  it('the judge of new days does not start over because an old round came or went', async () => {
    const maker = { table: 'buscaminas_days', rooms: { table: 'duel_pool', game: 'buscaminas' } } as never;
    await minesDay('2026-11-20', 1, ['Alpha']);
    const before = await seenNow(db.sql as never, maker);
    await duelDays.bringIn(TODAY);
    expect(await seenNow(db.sql as never, maker)).toBe(before);
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('buscaminas', 'mine', 'easy', 'f', ${db.sql.json({ ...mines('mine', 'Gamma'), ok: twelve } as never)}, true)`;
    expect(await seenNow(db.sql as never, maker)).not.toBe(before);
  });

  it('a waiting round that was called weak and has been corrected is read again', async () => {
    await pistasDay('2026-11-20', 1, ['Berko Tarn']);
    await duelDays.bringIn(TODAY);
    await say('duels', 'duel', 'pistas:d20261120-1', { title: 'Its old words', lines: [{ text: 'x', mark: null }] }, 'bad');
    await qualityReader.markGone();
    expect(await qualityReader.dropOld()).toBe(1);
    expect(await duelDays.unread('pistas', 10)).toEqual(['pistas:d20261120-1']);
  });
});

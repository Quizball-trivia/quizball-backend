import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with the duel_rounds_from_days migration applied: DUEL_DAYS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_dueldays */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.DUEL_DAYS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { duelDays } = await import('../../src/modules/harness/harness.duel-days.js');
const { duelPoolOverlap } = await import('../../src/modules/buscaminas/buscaminas.seed.js');
const { duelRepo } = await import('../../src/modules/duel/duel.repo.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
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
    await db.sql`DELETE FROM harness.quality_readings WHERE game IN ('duels', 'pistas', 'buscaminas')`;
    await db.sql`DELETE FROM harness.content_marks WHERE shelf = 'duel'`;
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
  const pool = async () => (await db.sql<Array<{ id: string; enabled: boolean; day_part: string | null; held: string | null }>>`SELECT game || ':' || item_id AS id, enabled, day_part, held FROM duel_pool ORDER BY 1`)
    .map((r) => [r.id, r.day_part, r.held, r.enabled]);
  const shown = async (id: string) => (await SHELVES.duel.items('duels', { page: 0, ids: [id] })).items[0]!;

  it('only days played more than a month ago, each once, and a footballer once', async () => {
    await pistasDay('2026-11-23', 1, ['Berko Tarn', 'Kelvo Umbrio']);
    await pistasDay('2026-11-24', 2, ['Kelvo Umbrio', 'Dorvo Lent']);
    await pistasDay('2026-11-25', 3, ['Mirko Vane']);
    expect(await duelDays.bringIn(TODAY)).toBe(4);
    expect(await pool()).toEqual([
      ['pistas:d20261123-1', '2026-11-23:0', null, false], ['pistas:d20261123-2', '2026-11-23:1', 'repeat', false],
      ['pistas:d20261124-1', '2026-11-24:0', null, false], ['pistas:d20261124-2', '2026-11-24:1', null, false],
    ]);
    expect(await duelDays.bringIn(TODAY)).toBe(0);
    expect(await duelDays.bringIn('2026-12-26')).toBe(1);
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
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id) VALUES ('pistas', 'duel', 'pistas:d20261120-1', 'bad', '{}', '', 'x', '[]', '{}', '', 'Ann', 'm1')`;
    expect(await duelDays.settle(true, TODAY)).toEqual({ asked: 1, out: 1 });
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'duels.past_days'`;
    expect(await duelDays.runDue()).toEqual({ added: 0, asked: 0, out: 1 });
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
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** The second half is opt-in, on real PostgreSQL with every migration: CLOSEST_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_closest */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; } }));
const url = process.env.CLOSEST_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { asksTheSame, closestKind, closestRow, closestWins, MOST_LEAVING } = await import('../../src/modules/harness/harness.closest-wins.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');

// Invented moons and players only: the repository is public.
const LANGUAGES = ['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'id', 'ar', 'it', 'fr', 'el'];
const inAll = (t: string) => Object.fromEntries(LANGUAGES.map((l) => [l, t]));
const payload = (en: string, unit: string, value: number, over: object = {}) => ({ prompt: inAll(en), unit: inAll(unit), value, precision: 0, source: 'Moon match data', kind: 'bank', ...over });
const number = (id: string, en: string, unit: string, value: number, over: object = {}) => ({ item_id: `zs-${id}`, difficulty: 'easy', payload: payload(en, unit, value, over) });

describe('which number questions suit the game', () => {
  it('knows the kind of round, and leaves out what nobody can come close to', () => {
    const kind = (en: string, unit: string, value: number, k = 'bank') => closestKind(payload(en, unit, value, { kind: k }));
    expect(kind('For how much did Vexor Dru join Moon Rovers?', '€M', 70, 'transfer_fee')).toBe('fee');
    expect(kind('What was the highest market value of Vexor Dru?', '€M', 3, 'peak_value')).toBe('value');
    expect(kind('How tall is Vexor Dru?', 'cm', 184)).toBe('height');
    expect(kind('How many goals did Vexor Dru score?', 'goals', 31)).toBe('goals');
    expect(kind('How many goals did Vexor Dru score?', 'goals', 7)).toBeNull();
    expect(kind('How many matches did Vexor Dru play?', 'matches', 25)).toBe('apps');
    expect(kind('How many Moon Cup matches did the Crater Dome host?', 'matches', 10, 'stadium_matches')).toBe('count');
    expect(kind('How many points did Moon Rovers get?', 'points', 88)).toBe('points');
    expect(kind('In which year was the Moon Cup first played?', '', 1931)).toBe('year');
    expect(kind('How many people saw the Moon Cup final?', '', 1931)).toBe('count');
    expect(kind('How many clubs play in the Moon League?', '', 24)).toBe('count');
    expect(kind('Which shirt number did Vexor Dru wear?', '', 39)).toBeNull();
    expect(kind('What did Vexor Dru wear?', '', 39, 'shirt_number')).toBeNull();
    expect(kind('In which minute did Vexor Dru score?', 'min', 88)).toBeNull();
    expect(kind('How far is it to the Moon Stadium?', 'km', 88)).toBeNull();
  });

  it('makes a round the game accepts, a year without a unit too; a question too long for the card stays out', () => {
    expect(closestRow(number('0a', 'In which year was the Moon Cup first played?', '', 1931))).toMatchObject({ item_id: 'cw-0a', difficulty: 'easy', fingerprint: 'kick-off:zs-0a', payload: { id: 'cw-0a', kind: 'year', exactWithin: 0, source: { from: 'kick-off', item: 'zs-0a' } } });
    expect(closestRow(number('0b', 'How many people fit in the Moon Stadium?', '', 81_044))!.payload).toMatchObject({ kind: 'count', exactWithin: 500 });
    expect(closestRow(number('0c', `How tall is ${'Vexor '.repeat(40)}?`, 'cm', 184))).toBeNull();
  });

  it('sees that a loaded question asks the same', () => {
    const loaded = (en: string, value: number, kind = 'height') => ({ kind, value, prompt: inAll(en) }) as never;
    const q = (en: string, value: number, kind = 'height') => loaded(en, value, kind);
    expect(asksTheSame(loaded('Height: Vexor Dru?', 184), q('How tall is Vexor Dru?', 184))).toBe(true);
    expect(asksTheSame(loaded('Height: Vexor Pell?', 184), q('How tall is Vexor Dru?', 184))).toBe(false);
    expect(asksTheSame(loaded('Height: Vexor Dru?', 183), q('How tall is Vexor Dru?', 184))).toBe(false);
    expect(asksTheSame(loaded('Transfer fee: Dru → Moon Rovers, 31/32?', 70, 'fee'), q('For how much did Dru join Moon Rovers in 2031/32, according to Transfermarkt?', 70, 'fee'))).toBe(true);
  });
});

describe.skipIf(!url)('on real Postgres', { timeout: 30_000 }, () => {
  const rule = (on: boolean) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('closest_wins.kick_off', ${db.sql.json(on)}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const kickOff = async (q: ReturnType<typeof number>, read: { verdict?: string; doubt?: string; title?: string } | null = {}) => {
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${q.item_id}, ${q.difficulty}, ${`fp-${q.item_id}`}, ${db.sql.json(q.payload as never)}, ARRAY['stat'])`;
    if (read) await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, verdict, doubt, model) VALUES ('zone-match', 'kickoff', ${q.item_id}, ${read.title ?? q.payload.prompt.en!}, ${read.verdict ?? 'good'}, ${read.doubt ?? ''}, 'm')`;
  };
  const here = async () => new Map((await db.sql<Array<{ item_id: string; enabled: boolean; value: number }>>`SELECT item_id, enabled, (payload ->> 'value')::float AS value FROM room_pool WHERE game = 'aproximado'`).map((r) => [r.item_id, r]));
  const live = async () => [...(await here()).values()].filter((r) => r.enabled).map((r) => r.item_id).sort();
  const markBad = (game: string, item: string) => db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, member, member_id) VALUES (${game}, 'x', ${item}, 'bad', 't', 'Tess', ${'00000000-0000-4000-8000-000000000001'})`;

  beforeAll(() => { db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }); });
  const clean = async () => {
    await db.sql`DELETE FROM room_pool WHERE game IN ('aproximado', 'zone_match')`;
    await db.sql`DELETE FROM harness.quality_readings`;
    await db.sql`DELETE FROM harness.content_marks`;
    await db.sql`DELETE FROM categories WHERE slug = 'moon-only'`;
  };
  afterAll(async () => { if (!db.sql) return; await rule(false); await clean(); await db.sql.end(); });
  beforeEach(clean);

  it('takes the good ones and nothing else, once', async () => {
    const [only] = await db.sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, market, market_only) VALUES ('moon-only', ${db.sql.json({ en: 'Moon' })}, 'ge', true) RETURNING id`;
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await kickOff(number('02', 'In which year was the Moon Cup first played?', '', 1931));
    await kickOff(number('03', 'How tall is Ool Pell?', 'cm', 181), { verdict: 'medium' });
    await kickOff(number('04', 'How tall is Kir Pell?', 'cm', 182), { doubt: 'He is taller' });
    await kickOff(number('05', 'How tall is Dro Pell?', 'cm', 183), { title: 'How big is Dro Pell?' });
    await kickOff(number('06', 'How tall is Ner Pell?', 'cm', 185), null);
    await kickOff(number('07', 'How tall is Tal Pell?', 'cm', 186)); await markBad('zone-match', 'zs-07');
    await kickOff(number('08', 'How tall is Sul Pell?', 'cm', 187)); await markBad('aproximado', 'aproximado:cw-08');
    await kickOff(number('09', 'How tall is Mor Pell?', 'cm', 188, { category: { id: only!.id } }));
    await kickOff(number('10', 'How tall is Bex Korr?', 'cm', 189));
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('aproximado', 'ap-1', 'easy', 'f1', ${db.sql.json({ ...payload('Height: Bex Korr?', 'cm', 189), kind: 'height' } as never)})`;

    expect(await closestWins.sync()).toEqual({ added: 2, changed: 0, back: 0, left: 0, kept: 0 });
    expect(await live()).toEqual(['ap-1', 'cw-01', 'cw-02']);
    expect(await closestWins.sync()).toEqual({ added: 0, changed: 0, back: 0, left: 0, kept: 2 });

    // HQ shows where they came from and what the judge said of them.
    const page = await SHELVES.room.items('aproximado', { page: 0 });
    expect(page.items.find((i) => i.id === 'aproximado:cw-02')).toMatchObject({ title: 'In which year was the Moon Cup first played?', madeBy: 'Taken from Kick Off', lines: [{ text: '1931' }], missing: [] });
    expect(page.items.find((i) => i.id === 'aproximado:ap-1')).toMatchObject({ madeBy: 'Loaded by a person' });
    expect((await SHELVES.room.groups('aproximado')).map((g) => g.name).sort()).toEqual(['Heights', 'Years']);
    expect(await db.sql`SELECT item_id, verdict FROM harness.quality_readings WHERE game = 'aproximado' ORDER BY 1`).toEqual([{ item_id: 'aproximado:cw-01', verdict: 'good' }, { item_id: 'aproximado:cw-02', verdict: 'good' }]);
  });

  it('follows its originals: changed, gone, back. What a person switched off stays off', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await kickOff(number('02', 'How tall is Ool Pell?', 'cm', 181));
    await kickOff(number('03', 'How tall is Kir Pell?', 'cm', 182));
    await closestWins.sync();
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'cw-03'`;
    await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{value}', '185') WHERE item_id = 'zs-01'`;
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'zs-02'`;
    expect(await closestWins.sync()).toEqual({ added: 0, changed: 1, back: 0, left: 1, kept: 1 });
    expect(await live()).toEqual(['cw-01']);
    expect((await here()).get('cw-01')!.value).toBe(185);
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = 'zs-02'`;
    expect(await closestWins.sync()).toEqual({ added: 0, changed: 0, back: 1, left: 0, kept: 1 });
    expect(await live()).toEqual(['cw-01', 'cw-02']);
  });

  it('lets nothing go when nearly everything is gone at once', async () => {
    const many = MOST_LEAVING.few + 5;
    for (let i = 0; i < many; i += 1) await kickOff(number(String(100 + i), `How tall is Vexor${'abcdefghijklmnopqrstuvwxyz'[i]} Dru?`, 'cm', 170 + i));
    expect(await closestWins.sync()).toMatchObject({ added: many });
    await db.sql`UPDATE harness.quality_readings SET verdict = 'bad' WHERE shelf = 'kickoff'`;
    expect(await closestWins.sync()).toMatchObject({ left: 0 });
    expect(await live()).toHaveLength(many);
    // A few less is ordinary.
    await db.sql`UPDATE harness.quality_readings SET verdict = 'good' WHERE shelf = 'kickoff' AND item_id > 'zs-104'`;
    expect(await closestWins.sync()).toMatchObject({ left: 5, kept: many - 5 });
  });

  it('works only with its switch on, and rests between rounds', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await rule(false);
    const now = Date.parse('2027-01-10T00:00:00Z');
    expect(await closestWins.runDue(now)).toBeNull();
    expect(await live()).toEqual([]);
    await rule(true);
    expect(await closestWins.runDue(now)).toMatchObject({ added: 1 });
    expect(await closestWins.runDue(now + 3_600_000)).toBeNull();
    expect(await closestWins.runDue(now + 7 * 3_600_000)).toMatchObject({ added: 0, kept: 1 });
  });
});

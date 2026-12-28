import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** The second half is opt-in, on real PostgreSQL with every migration: CLOSEST_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_closest */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; } }));
const url = process.env.CLOSEST_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { asksTheSame, closestKind, closestRow, closestWins } = await import('../../src/modules/harness/harness.closest-wins.js');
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
    // Neither a transfer fee nor a market value, a free transfer, a year of birth, and a crowd that looks like a year.
    expect(kind('How much did the Moon Stadium cost?', '€M', 340)).toBeNull();
    expect(kind('For how much did Vexor Dru join Moon Rovers?', '€M', 0, 'transfer_fee')).toBeNull();
    expect(kind('In which year was Vexor Dru born?', '', 1987)).toBeNull();
    expect(kind('What was the attendance at the first Moon World Cup final?', '', 1950)).toBe('count');
    expect(kind('Which Moon World Cup did Vexor Dru win?', '', 2014)).toBe('year');
    expect(kind('In which year did a crowd of 90,000 watch the Moon Cup final?', '', 1994)).toBe('year');
    expect(kind('When was the attendance record of the Crater Dome set?', '', 1994)).toBe('year');
    expect(kind('How much did Moon Rovers spend in the summer transfer window?', '€M', 70)).toBeNull();
    expect(closestKind({ value: 70 } as never)).toBeNull();
    // However it is worded.
    expect(kind('At what age did Vexor Dru first play?', '', 17)).toBeNull();
    expect(kind('Vexor Dru first played at…', '', 17, 'age')).toBeNull();
    expect(kind('How much did the move to the Crater Dome cost?', '€M', 340)).toBeNull();
    expect(kind('For how much was Vexor Dru transferred to Moon Rovers?', '€M', 70)).toBe('fee');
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
    // A crowd has another name there.
    expect(asksTheSame(loaded('Attendance: Moon Cup final, Crater Dome?', 61_000, 'attendance'), q('How many people saw the Moon Cup final in the Crater Dome?', 61_000, 'count'))).toBe(true);
  });
});

describe.skipIf(!url)('on real Postgres', { timeout: 30_000 }, () => {
  const rule = (on: boolean) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('closest_wins.kick_off', ${db.sql.json(on)}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const MOON = '00000000-0000-4000-8000-0000000000aa';
  const linesOf = (q: { payload: ReturnType<typeof payload> }) => [{ text: `${q.payload.value} ${q.payload.unit.en}`.trim(), mark: 'right' }];
  const read = (q: ReturnType<typeof number>, r: { verdict?: string; doubt?: string; title?: string } = {}) => db.sql`
    INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, doubt, model) VALUES ('zone-match', 'kickoff', ${q.item_id}, ${r.title ?? q.payload.prompt.en!}, ${db.sql.json(linesOf(q))}, ${r.verdict ?? 'good'}, ${r.doubt ?? ''}, 'm')
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET title = excluded.title, lines = excluded.lines, verdict = excluded.verdict, doubt = excluded.doubt`;
  const kickOff = async (q: ReturnType<typeof number>, r: Parameters<typeof read>[1] | null = {}) => {
    const p = { category: { id: MOON }, ...q.payload };
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${q.item_id}, ${q.difficulty}, ${`fp-${q.item_id}`}, ${db.sql.json(p as never)}, ARRAY['stat'])`;
    if (r) await read(q, r);
  };
  const setValue = (item: string, value: number) => db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{value}', ${db.sql.json(value)}) WHERE item_id = ${item}`;
  const here = async () => new Map((await db.sql<Array<{ item_id: string; enabled: boolean; value: number }>>`SELECT item_id, enabled, (payload ->> 'value')::float AS value FROM room_pool WHERE game = 'aproximado'`).map((r) => [r.item_id, r]));
  const live = async () => [...(await here()).values()].filter((r) => r.enabled).map((r) => r.item_id).sort();
  const markBad = (game: string, item: string, q: ReturnType<typeof number>) => db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, lines, member, member_id) VALUES (${game}, 'x', ${item}, 'bad', ${q.payload.prompt.en!}, ${db.sql.json(linesOf(q))}, 'Tess', ${'00000000-0000-4000-8000-000000000001'})`;

  beforeAll(() => { db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }); });
  const clean = async () => {
    await db.sql`DELETE FROM room_pool WHERE game IN ('aproximado', 'zone_match')`;
    await db.sql`DELETE FROM harness.quality_readings`;
    await db.sql`DELETE FROM harness.content_marks`;
    await db.sql`DELETE FROM categories WHERE slug IN ('moon-only', 'moon')`;
    await db.sql`INSERT INTO categories (id, slug, name) VALUES (${MOON}, 'moon', ${db.sql.json({ en: 'Moon' })})`;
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
    const [a, b] = [number('07', 'How tall is Tal Pell?', 'cm', 186), number('08', 'How tall is Sul Pell?', 'cm', 187)];
    await kickOff(a); await markBad('zone-match', 'zs-07', a);
    await kickOff(b); await markBad('aproximado', 'aproximado:cw-08', b);
    await kickOff(number('09', 'How tall is Mor Pell?', 'cm', 188, { category: { id: only!.id } }));
    await kickOff(number('10', 'How tall is Bex Korr?', 'cm', 189));
    await kickOff(number('11', 'How tall is Oth Pell?', 'cm', 190, { category: null }));
    // A loaded one a person switched off must not come back in Kick Off's words.
    await kickOff(number('12', 'How tall is Zed Korr?', 'cm', 191));
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('aproximado', 'ap-2', 'easy', 'f2', ${db.sql.json({ ...payload('Height: Zed Korr?', 'cm', 191), kind: 'height' } as never)}, false)`;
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

  it('says what waits for a round: not what it took, what nobody read, or what a person switched off', async () => {
    const waiting = () => closestWins.waiting(db.sql as never);
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await kickOff(number('02', 'How tall is Ool Pell?', 'cm', 181), null);
    await kickOff(number('03', 'Which shirt number did Vexor Dru wear?', '', 39));
    expect(await waiting()).toEqual({ n: 1, oldest: expect.any(Date) });
    await closestWins.sync();
    expect(await waiting()).toEqual({ n: 0, oldest: null });
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'cw-01'`;
    expect(await waiting()).toEqual({ n: 0, oldest: null });
  });

  it('follows its originals: changed, gone, back. What a person switched off stays off', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await kickOff(number('02', 'How tall is Ool Pell?', 'cm', 181));
    await kickOff(number('03', 'How tall is Kir Pell?', 'cm', 182));
    await closestWins.sync();
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'cw-03'`;
    await setValue('zs-01', 185);
    await read(number('01', 'How tall is Vexor Dru?', 'cm', 185));
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'zs-02'`;
    expect(await closestWins.sync()).toEqual({ added: 0, changed: 1, back: 0, left: 1, kept: 1 });
    expect(await live()).toEqual(['cw-01']);
    expect((await here()).get('cw-01')!.value).toBe(185);
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = 'zs-02'`;
    expect(await closestWins.sync()).toEqual({ added: 0, changed: 0, back: 1, left: 0, kept: 1 });
    expect(await live()).toEqual(['cw-01', 'cw-02']);
  });

  it('lets a corrected number go until somebody read it, and does not call it good', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await closestWins.sync();
    await setValue('zs-01', 148);
    expect(await closestWins.sync()).toMatchObject({ left: 1, kept: 0 });
    expect(await live()).toEqual([]);
    await read(number('01', 'How tall is Vexor Dru?', 'cm', 148));
    expect(await closestWins.sync()).toMatchObject({ back: 1 });
    expect((await here()).get('cw-01')!.value).toBe(148);
    expect(await db.sql`SELECT lines FROM harness.quality_readings WHERE game = 'aproximado'`).toEqual([{ lines: [{ text: '148 cm', mark: 'right' }] }]);
  });

  it('keeps out what a person called bad, also when the mark is settled, until it reads otherwise', async () => {
    const q = number('01', 'How tall is Vexor Dru?', 'cm', 184);
    await kickOff(q);
    await closestWins.sync();
    await markBad('aproximado', 'aproximado:cw-01', q);
    expect(await closestWins.sync()).toMatchObject({ left: 1 });
    await db.sql`UPDATE harness.content_marks SET settled_at = now(), settled_by = 'Tess'`;
    expect(await closestWins.sync()).toMatchObject({ back: 0, added: 0 });
    expect(await live()).toEqual([]);
    await setValue('zs-01', 185);
    await read(number('01', 'How tall is Vexor Dru?', 'cm', 185));
    expect(await closestWins.sync()).toMatchObject({ back: 1 });
  });

  it('lets a question come back when only its translation was bad and somebody dealt with it', async () => {
    const q = number('01', 'How tall is Vexor Dru?', 'cm', 184);
    await kickOff(q);
    await markBad('zone-match', 'zs-01', q);
    await db.sql`UPDATE harness.content_marks SET reasons = ARRAY['language']`;
    expect(await closestWins.sync()).toMatchObject({ added: 0 });
    await db.sql`UPDATE harness.content_marks SET settled_at = now(), settled_by = 'Tess'`;
    expect(await closestWins.sync()).toMatchObject({ added: 1 });
  });

  it('puts the other languages and the level right without a new reading, and does not call that good', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await closestWins.sync();
    await db.sql`DELETE FROM harness.quality_readings`;
    await db.sql`UPDATE room_pool SET difficulty = 'hard', payload = jsonb_set(payload, '{prompt,ka}', '"new words"') WHERE item_id = 'zs-01'`;
    expect(await closestWins.sync()).toMatchObject({ changed: 1, kept: 1 });
    expect(await db.sql`SELECT difficulty, payload #>> '{prompt,ka}' AS ka FROM room_pool WHERE item_id = 'cw-01'`).toEqual([{ difficulty: 'hard', ka: 'new words' }]);
    expect(await db.sql`SELECT 1 FROM harness.quality_readings`).toHaveLength(0);
  });

  it('leaves off for good what a person switched off after putting it back', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await closestWins.sync();
    await closestWins.allOut();
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = 'cw-01'`;
    await closestWins.sync();
    await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = 'cw-01'`;
    expect(await closestWins.sync()).toMatchObject({ back: 0 });
    expect(await live()).toEqual([]);
  });

  it('loses nothing when the words of the judge are gone, and lets go however many are wrong', async () => {
    const all = Array.from({ length: 30 }, (_, i) => number(String(100 + i), `How tall is Vexor${'abcdefghijklmnopqrstuvwxyzABCD'[i]} Dru?`, 'cm', 170 + i));
    for (const q of all) await kickOff(q);
    expect(await closestWins.sync()).toMatchObject({ added: 30 });
    await db.sql`DELETE FROM harness.quality_readings`;
    expect(await closestWins.sync()).toMatchObject({ left: 0, kept: 30 });
    await db.sql`UPDATE room_pool SET enabled = false WHERE game = 'zone_match' AND item_id < 'zs-125'`;
    expect(await closestWins.sync()).toMatchObject({ left: 25, kept: 5 });
  });

  it('works only with its switch on, and only when something changed', async () => {
    await kickOff(number('01', 'How tall is Vexor Dru?', 'cm', 184));
    await rule(false);
    expect(await closestWins.runDue()).toBeNull();
    expect(await live()).toEqual([]);
    await rule(true);
    expect(await closestWins.runDue()).toMatchObject({ added: 1 });
    // Its own work is a change too: one more look, and then it is quiet.
    expect(await closestWins.runDue()).toMatchObject({ added: 0, kept: 1 });
    expect(await closestWins.runDue()).toBeNull();
    const other = number('02', 'How tall is Ool Pell?', 'cm', 181);
    await kickOff(other);
    expect(await closestWins.runDue()).toMatchObject({ added: 1 });
    await closestWins.runDue();
    await markBad('zone-match', 'zs-02', other);
    expect(await closestWins.runDue()).toMatchObject({ left: 1 });
    await closestWins.runDue();
    expect(await closestWins.runDue()).toBeNull();
    // Off: they leave the game at once, what a person loaded stays, and on again they are back.
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('aproximado', 'ap-1', 'easy', 'f1', ${db.sql.json({ ...payload('Height: Bex Korr?', 'cm', 189), kind: 'height' } as never)})`;
    await rule(false);
    expect(await closestWins.runDue()).toBeNull();
    expect(await live()).toEqual(['ap-1']);
    await rule(true);
    expect(await closestWins.runDue()).toMatchObject({ back: 1 });
  });
});

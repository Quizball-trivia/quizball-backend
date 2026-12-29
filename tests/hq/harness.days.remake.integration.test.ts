import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { honoursOf, inventedPlaces, landsOf, linkTexts, managersOf, RELEASE, storeCareers, storeUniverse, universe } from './daily-makers.fixtures.js';

/** Opt-in, like harness.days.makers.integration.test.ts: DAILY_MAKERS_TEST_DATABASE_URL, every migration applied. Run the two one after the other. */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const url = process.env.DAILY_MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { firstOpenDay, judgeDays, loadDays, planDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { backWithin, numbersOf } = await import('../../src/modules/harness/harness.days.remake-numbers.js');
const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { judgedDay } = await import('../../src/modules/harness/harness.days.judge.js');
const { TENABLE_LOCALES } = await import('../../src/modules/tenable/tenable.content.js');
const { tenableCalendar } = await import('../../src/modules/tenable-daily/tenable-daily.days.js');
const { TOP_TEN, topDay } = await import('../../src/modules/harness/harness.days.top10.js');

describe('Days that may still change', () => {
  it('starts after tomorrow by the clock that is furthest ahead', () => {
    expect(firstOpenDay(new Date('2027-03-01T15:00:00Z'))).toBe('2027-03-03');
    // Already the second in Georgia, still the first in Buenos Aires.
    expect(firstOpenDay(new Date('2027-03-01T21:00:00Z'))).toBe('2027-03-04');
  });
  it('counts what comes back too soon', () => {
    const on = (day: string, key: string) => ({ day, key });
    expect(backWithin(8, [on('2027-03-09', 'a'), on('2027-03-01', 'a'), on('2027-03-04', 'b'), on('2027-03-10', 'b')])).toBe(1);
  });
});

const NOW = new Date('2027-03-01T15:00:00Z');
const DAYS = ['2027-03-03', '2027-03-04', '2027-03-05'];
const span = { from: DAYS[0]!, to: DAYS[2]!, now: NOW, seed: 5 };

describe.skipIf(!url)('stored days made again, on real Postgres', { timeout: 60_000 }, () => {
  const w = universe(20, 400, 7, 4);
  let switches: Array<{ key: string; value: unknown }> = [];
  const switchTo = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  /** Everything a remade day touches. */
  const everything = async () => (await db.sql<Array<{ all: string }>>`
    SELECT (SELECT jsonb_agg(to_jsonb(d) - 'updated_at' ORDER BY day)::text FROM conexiones_days d) || (SELECT jsonb_agg(to_jsonb(l) ORDER BY board_id, group_id, player_id)::text FROM conexiones_ledger l)
        || (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY item_id), '[]')::text FROM harness.quality_readings q WHERE game IN ('conexiones', 'tenable'))
        || (SELECT coalesce(jsonb_agg(to_jsonb(t) - 'updated_at' ORDER BY day), '[]')::text FROM tenable_days t) || (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id), '[]')::text FROM tenable_content_ledger t) AS all`)[0]!.all;
  const readOnce = (game: string, day: string) => db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, tags, verdict, reasons, model) VALUES (${game}, 'days', ${`${day}:0`}, 'invented', '[]', '{}', 'good', '{}', 'm')`;
  /** The judge's answer to the open reading: weak where `weak` says so. */
  const answer = (weak: (id: string) => boolean = () => false) => db.sql.begin(async (tx) => {
    const [r] = await tx<Array<{ id: string; items: Array<{ id: string }> }>>`SELECT r.id, j.input->'items' AS items FROM harness.day_readings r JOIN harness.jobs j ON j.input->>'reading' = r.id::text WHERE r.status = 'reading'`;
    await tx`UPDATE harness.day_readings SET answer = ${tx.json(r!.items.map((i) => ({ id: i.id, verdict: weak(i.id) ? 'weak' : 'good', reasons: weak(i.id) ? ['dull'] : [], right: 50, doubt: '', why: 'invented' })) as never)} WHERE id = ${r!.id}`;
  });

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    switches = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%'`;
    const more = [...honoursOf(w), ...landsOf(w), ...managersOf(w)];
    await storeUniverse(db.sql, w, more);
    await storeCareers(db.sql, w, more);
    // The list of footballers in use is the one a stored word game day was made with.
    await db.sql`DELETE FROM name_chain_days`;
    await db.sql`INSERT INTO name_chain_days (day, number, content_version, chain) VALUES ('2027-02-01', 1, 1, ${db.sql.json({ release: RELEASE, seed: 1 })})`;
    await db.sql`DELETE FROM room_pool WHERE game = 'conexiones'`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('conexiones', 'cx-r1', 'easy', 'cx-r1', ${db.sql.json({ groups: linkTexts(w).map((l) => ({ key: l.key, link: l.text })) } as never)})`;
  });
  beforeEach(async () => {
    for (const t of ['conexiones_days', 'conexiones_ledger', 'tenable_days', 'tenable_content_ledger', 'harness.replaced_days', 'harness.day_readings', 'harness.quality_readings', 'harness.day_wish_days', 'harness.answer_finds']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
    await switchTo('days.conexiones.ahead', 4);
    await switchTo('days.conexiones.store', true);
    await switchTo('days.conexiones.judge', false);
    expect(await drawnDays.build('conexiones', 'test', NOW)).toHaveLength(5);
    await switchTo('days.conexiones.judge', true);
    await readOnce('conexiones', DAYS[0]!);
  });
  afterAll(async () => {
    if (!db.sql) return;
    for (const t of ['name_chain_days', 'conexiones_days', 'conexiones_ledger', 'tenable_days', 'tenable_content_ledger', 'harness.replaced_days', 'harness.day_readings', 'harness.quality_readings']) await db.sql.unsafe(`DELETE FROM ${t}`);
    for (const s of switches) await switchTo(s.key, s.value);
    await db.sql.end();
  });
  const versions = async () => new Map((await db.sql<Array<{ day: string; v: string }>>`SELECT day::text AS day, content_version::text AS v FROM conexiones_days`).map((r) => [r.day, r.v]));

  it('plans without writing, loads what the judge passed, goes on where it stopped, and puts everything back', async () => {
    const start = await everything();
    const { plan } = await planDays('conexiones', span);
    expect(plan.days.map((d) => d.day)).toEqual(DAYS);
    expect((await numbersOf(plan)).after['born groups']).toBe(0);
    expect(await everything()).toBe(start);
    expect((await loadDays(plan, 9, NOW)).every((o) => !o.done)).toBe(true);

    expect(await judgeDays(plan, NOW)).toContain('got 3 days');
    expect(await judgeDays(plan, NOW)).toContain('still reading');
    await answer((id) => id.startsWith(DAYS[1]!));
    // The game's own round may come first: no day is missing, or one is and it closes the reading.
    await db.sql`UPDATE harness.policies SET value = '5' WHERE key = 'days.conexiones.ahead'`;
    await drawnDays.build('conexiones', 'test', NOW);
    expect(await judgeDays(plan, NOW)).toBe('Every day has been read');
    expect(plan.days.map((d) => d.state)).toEqual(['good', 'back', 'good']);

    expect((await loadDays(plan, 1, NOW)).filter((o) => o.done).map((o) => o.day)).toEqual([DAYS[0]]);
    expect((await loadDays(plan, 9, NOW)).filter((o) => o.done).map((o) => o.day)).toEqual([DAYS[2]]);
    expect((await loadDays(plan, 9, NOW)).filter((o) => o.done)).toEqual([]);
    const now = await versions();
    expect(plan.days.map((d) => now.get(d.day) === String(d.after.contentVersion))).toEqual([true, false, true]);
    expect((await judgedDay('conexiones', DAYS[0]!, 'conexiones_days')).get(0)?.verdict).toBe('good');
    expect((await db.sql`SELECT 1 FROM conexiones_ledger WHERE side = 'daily'`).length).toBe(16 * now.size);
    expect(await db.sql`SELECT 1 FROM harness.quality_readings WHERE game = 'conexiones'`).toHaveLength(0);

    // Only the day that was sent back is planned again, with nobody under the same link.
    const next = (await planDays('conexiones', { ...span, seed: 9 })).plan;
    expect(next.days.map((d) => d.day)).toEqual([DAYS[1]]);
    const seats = (key: string) => key.split('\n');
    expect(seats(next.days[0]!.items.after[0]!.key).filter((s) => seats(plan.days[1]!.items.after[0]!.key).includes(s))).toEqual([]);

    expect((await undoPlan('conexiones', plan.id, false, NOW)).map((o) => o.done)).toEqual([true, true]);
    expect((await versions()).get(DAYS[0]!)).toBe(now.get(DAYS[0]!));
    expect((await undoPlan('conexiones', plan.id, true, NOW)).map((o) => o.done)).toEqual([true, true]);
    expect(await everything()).toBe(start);
    expect(await undoPlan('conexiones', plan.id, true, NOW)).toEqual([]);
  });

  it('leaves alone what is too near, changed since, held by a wish or made before the rooms asked something new', async () => {
    await expect(planDays('conexiones', { ...span, from: '2027-03-02' })).rejects.toThrow('from 2027-03-03');
    const { plan } = await planDays('conexiones', span);
    for (const d of plan.days) d.state = 'good';
    const why = async (now = NOW) => (await loadDays(plan, 9, now)).map((o) => (o.done ? 'done' : o.why.split(':')[0]));
    expect(await why(new Date('2027-03-04T15:00:00Z'))).toEqual(Array(3).fill('too late'));
    await db.sql`UPDATE conexiones_days SET content_version = 7 WHERE day = ${DAYS[0]!}`;
    await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('conexiones', ${DAYS[1]!}, gen_random_uuid())`;
    await db.sql`UPDATE room_pool SET updated_at = now() WHERE game = 'conexiones'`;
    expect(await why()).toEqual(['changed since it was planned', 'given to a wish', 'the friend rooms or duels ask something new since']);
    expect(await db.sql`SELECT 1 FROM harness.replaced_days`).toHaveLength(0);
    expect([...(await planDays('conexiones', span)).skipped.keys()]).toEqual([DAYS[1]]);
    await expect(loadDays({ ...plan, days: [{ ...plan.days[2]!, after: { ...plan.days[2]!.after, day: '2027-03-01' } }] }, 9, NOW)).rejects.toThrow('over 2027-03-01');
    expect((await planDays('conexiones', span)).plan.id).not.toBe(plan.id);
  });

  it('keeps every Top 10 list and only changes their order, notes and ledger with them, and puts them back', async () => {
    const text = (s: string) => Object.fromEntries(TENABLE_LOCALES.map((l) => [l, `${s} ${l}`])) as never;
    const days = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2027, 2, 3 + i)).toISOString().slice(0, 10));
    for (const [i, day] of days.entries()) {
      const row = topDay(day, 'release-1', { key: `invented-${'abcdefghijkl'[i]}-topic`, list: { kind: i < 4 ? 'nation' : 'player', tier: (['easy', 'medium', 'hard'] as const)[i % 3]!, title: text(`List ${i}`), note: null, asOf: null, slots: Array.from({ length: 10 }, (_x, n) => ({ eid: `moon:${i * 10 + n}`, figure: { value: 30 - n, unit: 'goals' as const } })) } });
      await db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day}, ${row.number}, ${row.contentVersion}, ${db.sql.json(row.content as never)})`;
      await TOP_TEN.stored!(db.sql as never, row);
    }
    await readOnce('tenable', days[1]!);
    const lists = () => db.sql<Array<{ day: string; id: string; kind: string; ledger: string; ok: boolean }>>`
      SELECT d.day::text AS day, d.list->>'id' AS id, d.list->>'kind' AS kind, l.day::text AS ledger, d.number = ${tenableCalendar.dayNumber(days[0]!)}::int + (d.day - ${days[0]!}::date) AS ok FROM tenable_days d JOIN tenable_content_ledger l ON l.list_id = d.list->>'id' ORDER BY d.day`;
    const start = await everything();
    const before = await lists();
    const { plan } = await planDays('tenable', { from: days[0]!, to: days.at(-1)!, now: NOW, seed: 3 });
    expect((await numbersOf(plan)).after['country lists the day after another']).toBe(0);
    expect(await everything()).toBe(start);
    expect((await loadDays(plan, 1, NOW)).every((o) => o.done)).toBe(true);
    expect((await loadDays(plan, 1, NOW)).some((o) => o.done)).toBe(false);
    const after = await lists();
    expect(after.map((l) => l.id).sort()).toEqual(before.map((l) => l.id).sort());
    expect(after.every((l) => l.ledger === l.day && l.ok)).toBe(true);
    expect(after.some((l, i) => i > 0 && l.kind === 'nation' && after[i - 1]!.kind === 'nation')).toBe(false);
    const [note] = await db.sql<Array<{ day: string }>>`SELECT left(item_id, 10) AS day FROM harness.quality_readings WHERE game = 'tenable'`;
    expect(after.find((l) => l.day === note!.day)!.id).toBe(before[1]!.id);
    const middle = await everything();
    // A later plan that lets two lists of the first one change places again.
    const [one, two] = plan.days;
    const second = { ...plan, id: 'tenable-later', days: [[one!, two!], [two!, one!]].map(([to, src]) => ({ ...to!, from: src!.day, before: { ...to!.before, version: String(to!.after.contentVersion) }, after: { ...src!.after, day: to!.day, number: to!.after.number } })) };
    expect((await loadDays(second, 1, NOW)).some((o) => o.done)).toBe(true);
    await expect(undoPlan('tenable', plan.id, true, NOW)).rejects.toThrow('undo that one first');
    await undoPlan('tenable', second.id, true, NOW);
    expect(await everything()).toBe(middle);
    await undoPlan('tenable', plan.id, true, NOW);
    expect(await everything()).toBe(start);
    await expect(loadDays(plan, 1, NOW)).rejects.toThrow('undone');
  });
});

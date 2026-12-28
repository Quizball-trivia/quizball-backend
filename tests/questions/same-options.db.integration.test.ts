import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { readsAs } from '../../src/modules/questions/same-options.js';
import { CASES } from './same-options.cases.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
db.sql = postgres(url ?? 'postgresql://postgres@127.0.0.1:1/none', { max: 1, onnotice: () => undefined });
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const { questionsRepo } = await import('../../src/modules/questions/questions.repo.js');
const good = [{ en: 'The Crabs', de: 'Die Krabben' }, { en: 'The Lobsters', de: 'Die Hummer' }];
const bad = [good[0]!, { en: 'The Lobsters', de: 'Die Krabben' }];

describe.skipIf(!url)('the database refuses two answers that read the same', () => {
  const sql = db.sql;
  const [category, items] = [randomUUID(), [] as string[]];
  const bank = (options: object[]) => sql.json({ type: 'mcq_single', options: options.map((text, i) => ({ id: String(i), text, is_correct: i === 0 })) } as never);
  const question = async (status: string, options: object[]) => {
    const id = randomUUID();
    await sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${category}, 'mcq_single', 'easy', ${status}, ${sql.json({ en: 'Q?' })})`;
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${bank(options)})`;
    return id;
  };
  const room = async (options: object[], enabled = true) => {
    const id = `t-${randomUUID()}`;
    items.push(id);
    const [r] = await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('dato_falso', ${id}, 'easy', ${id}, ${sql.json({ rounds: [{ options: options.map((label) => ({ label })) }] } as never)}, ${enabled}) RETURNING enabled`;
    return { id, enabled: r!.enabled };
  };
  beforeAll(async () => { await sql`INSERT INTO categories (id, slug, name) VALUES (${category}, ${`t-${category}`}, ${sql.json({ en: 'Moon Cup' })})`; });
  afterAll(async () => {
    await sql`DELETE FROM questions WHERE category_id = ${category}`;
    await sql`DELETE FROM categories WHERE id = ${category}`;
    await sql`DELETE FROM room_pool WHERE item_id = ANY(${items}::text[])`;
    await sql.end();
  });

  it('reads a text as the code does', async () => {
    const texts = CASES.flatMap(([lang, a, b]) => [[lang, a], [lang, b]] as const);
    const rows = await sql`SELECT option_reads_as(x.t, x.l) AS said FROM unnest(${texts.map((x) => x[0])}::text[], ${texts.map((x) => x[1])}::text[]) WITH ORDINALITY x(l, t, n) ORDER BY n`;
    expect(rows.map((r) => r.said)).toEqual(texts.map(([lang, t]) => readsAs(t, lang)));
  });
  it('a draft may be written, but not published; a live one may not become so', async () => {
    const draft = await question('draft', bad);
    await expect(sql`UPDATE questions SET status = 'published' WHERE id = ${draft}`).rejects.toMatchObject({ code: '23514', message: 'Two answers read the same: de: Die Krabben (The Crabs / The Lobsters)', detail: `question ${draft}` });
    await sql`UPDATE question_payloads SET payload = ${bank(good)} WHERE question_id = ${draft}`;
    await sql`UPDATE questions SET status = 'published' WHERE id = ${draft}`;
    await expect(sql`UPDATE question_payloads SET payload = ${bank(bad)} WHERE question_id = ${draft}`).rejects.toThrow('Two answers read the same');
    await expect(question('published', bad)).rejects.toThrow('Two answers read the same');
  });
  it('is repaired and published in one save, the status first as the CMS writes it', async () => {
    const id = await question('archived', bad);
    const saved = await questionsRepo.updateWithPayload(id, { status: 'published' }, JSON.parse(JSON.stringify({ type: 'mcq_single', options: good.map((text, i) => ({ id: String(i), text, is_correct: i === 0 })) })));
    expect(saved?.status).toBe('published');
    await expect(questionsRepo.updatePayload(id, { type: 'mcq_single', options: bad.map((text) => ({ text })) } as never)).rejects.toThrow('de: Die Krabben');
    await questionsRepo.updateStatus(id, 'archived');
  });
  it('one that was live before this rule can be corrected step by step, also by "insert or update"', async () => {
    const both = [{ en: 'The Crabs', de: 'Die Krabben', fr: 'Les Crabes' }, { en: 'The Lobsters', de: 'Die Krabben', fr: 'Les Crabes' }];
    const id = await question('draft', both);
    await sql.begin(async (t) => { await t`SET LOCAL session_replication_role = replica`; await t`UPDATE questions SET status = 'published' WHERE id = ${id}`; });
    const half = [both[0]!, { ...both[1]!, fr: 'Les Homards' }];
    await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${bank(half)}) ON CONFLICT (question_id) DO UPDATE SET payload = EXCLUDED.payload`;
    await expect(sql`UPDATE question_payloads SET payload = ${bank(both)} WHERE question_id = ${id}`).rejects.toThrow('fr: Les Crabes');
  });
  it('a second pair in a language that had one already is new', async () => {
    const four = (last: string) => ['Krabbe', 'Krabbe', 'Hummer', last].map((de, i) => ({ en: `Club ${i}`, de }));
    const id = await question('draft', four('Muschel'));
    await sql.begin(async (t) => { await t`SET LOCAL session_replication_role = replica`; await t`UPDATE questions SET status = 'published' WHERE id = ${id}`; });
    await sql`UPDATE question_payloads SET payload = ${bank(four('Auster'))} WHERE question_id = ${id}`;
    await expect(sql`UPDATE question_payloads SET payload = ${bank(four('Hummer'))} WHERE question_id = ${id}`).rejects.toMatchObject({ message: 'Two answers read the same: de: Hummer (Club 2 / Club 3)' });
    await expect(sql`UPDATE question_payloads SET payload = ${bank(four('Krabbe'))} WHERE question_id = ${id}`).rejects.toThrow('de: Krabbe (Club 0 / Club 1 / Club 3)');
  });
  it('published by one while another writes the bad options: the later one is refused, and neither waits for ever', async () => {
    const other = postgres(url!, { max: 1, onnotice: () => undefined });
    const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      const a = await question('draft', good);
      await expect(sql.begin(async (t) => {
        await t`UPDATE questions SET status = 'published' WHERE id = ${a}`;
        await other`UPDATE question_payloads SET payload = ${bank(bad)} WHERE question_id = ${a}`;
      })).rejects.toThrow('Two answers read the same');
      // The writer is still busy when the other publishes.
      const b = await question('draft', good);
      let publish: Promise<string> | undefined;
      await sql.begin(async (t) => {
        await t`SELECT 1 FROM question_payloads WHERE question_id = ${b} FOR UPDATE`;
        publish = other`UPDATE questions SET status = 'published' WHERE id = ${b}`.then(() => 'published', (e: Error) => e.message);
        await later(200);
        await t`UPDATE question_payloads SET payload = ${bank(bad)} WHERE question_id = ${b}`;
        await later(200);
      });
      expect(await publish).toContain('Two answers read the same');
    } finally { await other.end(); }
  });
  it('counts a missing language as its English, and signs alone as they stand', async () => {
    const said = async (options: object[]) => (await sql`SELECT said FROM option_clashes(${bank(options)})`).map((r) => r.said);
    expect(await said([{ en: 'Crab', de: 'Hummer' }, { en: 'Hummer' }])).toEqual(['de: Hummer (Crab / Hummer)']);
    expect(await said([{ en: 'Crab', de: 'Hummer' }, { en: 'Hummer', de: '\u00a0' }])).toEqual(['de: Hummer (Crab / Hummer)']);
    expect(await said([{ en: '—' }, { en: '—' }])).toEqual(['en: —']);
    expect(await said([{ en: ' ' }, { en: '' }])).toEqual([]);
    // A room game's options are the texts themselves, and may lack English.
    const plain = { options: [{ de: 'Krabben' }, { en: 'Lobsters', de: 'Krabben', '#': '1' }, { en: 'Shrimps' }, { en: 'Mussels' }] };
    expect((await sql`SELECT said FROM option_clashes(${sql.json(plain)})`).map((r) => r.said)).toEqual(['de: Krabben (Lobsters)']);
  });
  it('an item of a room game stays off and does not stop the load', async () => {
    expect(await room(good)).toMatchObject({ enabled: true });
    expect(await room(bad)).toMatchObject({ enabled: false });
    const { id } = await room(bad, false);
    const [on] = await sql`UPDATE room_pool SET enabled = true WHERE item_id = ${id} RETURNING enabled`;
    expect(on!.enabled).toBe(false);
    // One that is on with the fault from before is loaded again as it was: it stays on, a new fault puts it off.
    const old = await room(good);
    const load = async (options: object[]) => (await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('dato_falso', ${old.id}, 'easy', ${old.id}, ${sql.json({ rounds: [{ options: options.map((label) => ({ label })) }] } as never)}, true)
      ON CONFLICT (game, item_id) DO UPDATE SET payload = EXCLUDED.payload, enabled = EXCLUDED.enabled RETURNING enabled`)[0]!.enabled;
    await sql.begin(async (t) => { await t`SET LOCAL session_replication_role = replica`; await t`UPDATE room_pool SET payload = ${sql.json({ rounds: [{ options: bad.map((label) => ({ label })) }] } as never)} WHERE item_id = ${old.id}`; });
    expect(await load(bad)).toBe(true);
    const day = (...rounds: object[][]) => sql.json({ rounds: rounds.map((options) => ({ options: options.map((label) => ({ label })) })) } as never);
    await sql.begin(async (t) => { await t`SET LOCAL session_replication_role = replica`; await t`UPDATE room_pool SET payload = ${day(bad, good)}, enabled = true WHERE item_id = ${old.id}`; });
    const [worse] = await sql`UPDATE room_pool SET payload = ${day(bad, bad)} WHERE item_id = ${old.id} RETURNING enabled`;
    expect(worse!.enabled).toBe(false);
    expect(await load(bad.map((o) => ({ ...o, fr: 'Les Crabes' })))).toBe(false);
  });
});

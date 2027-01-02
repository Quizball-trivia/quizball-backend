import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
// Made without a database too: nothing connects before the first query, and the modules below build SQL as they load.
db.sql = postgres(url ?? 'postgresql://postgres@127.0.0.1:5432/unused', { max: 2 });
const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');
const { placesOf } = await import('../../src/modules/harness/harness.places.js');
const { poolIdOf } = await import('../../src/modules/harness/harness.content-care.js');
const { kickOffStatPoolId } = await import('../../src/modules/room/content-checks.js');
const { madeToday } = await import('../../src/modules/harness/harness.made.js');

describe.skipIf(!url)('where the published questions of an order are', () => {
  const [OPEN, HIDDEN, COUNTRY] = [randomUUID(), randomUUID(), randomUUID()];
  const TOPIC = `moons ${OPEN}`;
  let brief = '';
  let event = '';
  const item = async (stage: string, category: string, { status = 'published', pool }: { status?: string; pool?: 'on' | 'off' | 'number' } = {}) => {
    const id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${category}, 'mcq_single', 'easy', ${status}, ${db.sql.json({ en: `Which moon is ${id}?` })})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${db.sql.json({ type: 'mcq_single', options: [{ id: 'a', text: { en: 'Zorb' }, is_correct: true }, { id: 'b', text: { en: 'Blip' }, is_correct: false }] })})`;
    await db.sql`INSERT INTO harness.items (mode, contract_version, brief_id, category_id, difficulty, stage, payload, question_id) VALUES ('classic', 1, ${brief}, ${category}, 'easy', ${stage}, ${db.sql.json({ prompt: { en: `Which moon is ${id}?` } })}, ${id})`;
    if (pool) {
      const [{ key }] = pool === 'number' ? await db.sql<[{ key: string }]>`SELECT ${kickOffStatPoolId(db.sql`${id}::uuid`)} AS key` : [{ key: poolIdOf(id) }];
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('zone_match', ${key}, 'easy', ${id}, ${db.sql.json({ prompt: { en: `Which moon is ${id}?` } })}, ${pool !== 'off'})`;
    }
    return id;
  };

  beforeAll(async () => {
    await db.sql`INSERT INTO harness.contracts (mode, version, body) VALUES ('classic', 1, '{"moon":true}') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO categories (id, slug, name, is_active, market, market_only) VALUES
      (${OPEN}, ${OPEN}, '{"en":"Open moons"}', true, NULL, false), (${HIDDEN}, ${HIDDEN}, '{"en":"Hidden moons"}', false, NULL, false), (${COUNTRY}, ${COUNTRY}, '{"en":"Closed country moons"}', false, 'ge', true)`;
    [{ id: event }] = await db.sql<[{ id: string }]>`INSERT INTO harness.content_events (title, happens_on, notes, category_ids, per_category, difficulty, market, created_by) VALUES (${TOPIC}, current_date + 5, '', ${[OPEN]}::uuid[], 9, 'easy', 'all', 'Ann') RETURNING id`;
    [{ id: brief }] = await db.sql<[{ id: string }]>`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason, source, topic, requested_by, event_id) VALUES ('classic', 1, ${OPEN}, 'easy', 9, 'moon', 'request', ${TOPIC}, 'Ann', ${event}) RETURNING id`;
  });
  afterAll(async () => {
    const ids = (await db.sql<Array<{ id: string }>>`SELECT id::text FROM questions WHERE category_id = ANY(${[OPEN, HIDDEN, COUNTRY]}::uuid[])`).map((r) => r.id);
    await db.sql`DELETE FROM room_pool WHERE fingerprint = ANY(${ids}::text[])`;
    await db.sql`DELETE FROM daily_home_items WHERE question_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.content_marks WHERE item_id = ANY(${ids}::text[])`;
    await db.sql`DELETE FROM harness.items WHERE brief_id = ${brief}`;
    await db.sql`DELETE FROM harness.briefs WHERE id = ${brief}`;
    await db.sql`DELETE FROM harness.content_events WHERE id = ${event}`;
    await db.sql`DELETE FROM questions WHERE id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM categories WHERE id = ANY(${[OPEN, HIDDEN, COUNTRY]}::uuid[])`;
    await db.sql.end();
  });

  it('tells Kick Off, the bank, a hidden category and what is not published apart, and they add up', async () => {
    const asked = await item('live', OPEN, { pool: 'on' });
    await item('live', OPEN, { pool: 'number' });
    // In Kick Off's pool and switched off there: the bank still has it.
    const bank = await item('live', OPEN, { pool: 'off' });
    const hidden = await item('live', HIDDEN);
    // A country's closed category is dealt to nobody, its copy in the pool or not.
    await item('live', COUNTRY, { pool: 'on' });
    await item('live', OPEN, { status: 'archived' });
    const resting = await item('resting', OPEN);
    // Dealt by the country's own daily games from a category that stays closed: only once the country is on and a person said "good".
    const home = await item('live', COUNTRY);
    const waits = await item('live', COUNTRY);
    for (const id of [home, waits]) await db.sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) VALUES ('moneyDrop', 'ge', ${id}, 'moon', now())`;
    await db.sql`UPDATE daily_challenge_configs SET is_active = true WHERE challenge_type = 'moneyDrop'`;
    await db.sql`INSERT INTO harness.policies (key, value, note) VALUES ('local-content.on', 'true', ''), ('local-content.market.ge.on', 'true', ''), ('local-content.places.money-drop', '2', '') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, member, member_id, text_seen) VALUES ('local-moneyDrop', 'home:ge', ${home}, 'good', 'moon', 'Ann', 'ann', harness.local_text_now(${home}::uuid))`;
    await item('rejected', OPEN);
    await item('verified', OPEN);
    const where = { kickOff: 2, bank: 2, country: 1, hidden: 3, off: 1 };
    const order = (await harnessRepo.requests()).find((r) => r.id === brief)!;
    expect([Number(order.live), Number(order.working), Number(order.dropped), placesOf(order)]).toEqual([9, 1, 1, where]);
    const planned = (await harnessRepo.contentEvents()).find((e) => e.id === event)!;
    expect([Number(planned.live), placesOf(planned)]).toEqual([9, where]);

    const view = await madeToday.view({ page: 0 }, null);
    const of = (id: string) => view.items.find((i) => i.item.id === id)!;
    expect([asked, bank, hidden, home].map((id) => [of(id).place, of(id).inKickOff])).toEqual([['kick_off', true], ['bank', false], ['hidden', false], ['country', false]]);
    // A resting one is listed by its own id, not its question's.
    expect(view.items.find((i) => i.item.title.includes(resting))).toMatchObject({ place: 'bank' });
    expect(of(hidden).steps[4]!.says).toMatch(/category is hidden/);
    // The daily game itself is off.
    await db.sql`UPDATE daily_challenge_configs SET is_active = false WHERE challenge_type = 'moneyDrop'`;
    expect(placesOf((await harnessRepo.requests()).find((r) => r.id === brief)!)).toEqual({ ...where, country: 0, hidden: 4 });
    await db.sql`UPDATE daily_challenge_configs SET is_active = true WHERE challenge_type = 'moneyDrop'`;
    // No slots for a country's own questions in that game: nobody gets it.
    await db.sql`UPDATE harness.policies SET value = '0' WHERE key = 'local-content.places.money-drop'`;
    expect(placesOf((await harnessRepo.requests()).find((r) => r.id === brief)!)).toEqual({ ...where, country: 0, hidden: 4 });
  });
});

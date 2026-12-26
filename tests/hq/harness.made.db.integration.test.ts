import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { madeToday } = await import('../../src/modules/harness/harness.made.js');

const NOON = new Date('2027-03-04T08:00:00Z');
const payload = (name: string) => ({ prompt: { en: `Which moon is ${name}?` }, options: [{ text: { en: 'Zorb' }, is_correct: true }, { text: { en: 'Blip' }, is_correct: false }] });

describe.skipIf(!url)('what the agents wrote on a day, from the database', () => {
  const clean = async () => {
    await db.sql`DELETE FROM harness.jobs`;
    await db.sql`DELETE FROM harness.items`;
    await db.sql`DELETE FROM harness.day_rounds WHERE subject_key LIKE 'moon%'`;
  };
  const item = async (name: string, stage: string, minutes = 0) => (await db.sql<[{ id: string }]>`
    INSERT INTO harness.items (mode, contract_version, difficulty, stage, payload, created_at, updated_at) VALUES ('moon', 1, 'hard', ${stage}, ${db.sql.json(payload(name))}, ${NOON}, ${new Date(NOON.getTime() + minutes * 60_000)}) RETURNING id`)[0].id;
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3 });
    await db.sql`INSERT INTO harness.contracts (mode, version, body) VALUES ('moon', 1, '{}') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-test', 'codex', 'Moon', 'MOON_TEST') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('fact-checker', 'Fact Checker', 'checking', 'codex', 'gpt-9-sol', 'moon-test') ON CONFLICT DO NOTHING`;
  });
  beforeEach(async () => { await clean(); madeToday.clearCache(); });
  afterAll(async () => { await clean(); await db.sql`DELETE FROM harness.contracts WHERE mode = 'moon'`; await db.sql.end(); });

  it('lists the day of Georgia, the latest step first, with counts that do not follow the filter', async () => {
    await item('green', 'live', 5);
    const moving = await item('blue', 'validated', 9);
    const red = await item('red', 'rejected', 2);
    await db.sql`UPDATE harness.items SET created_at = ${new Date('2027-03-03T19:59:00Z')} WHERE id = ${await item('old', 'live')}`;
    await db.sql`INSERT INTO harness.day_rounds (game, status, difficulty, subject, subject_key, created_at, updated_at) VALUES ('pistas', 'written', 'easy', 'Ollo Brindle', 'moonollo', ${NOON}, ${NOON})`;
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, status, started_at, lease_token, lease_until) VALUES ('fact_check', 'fact-checker', ${moving}, 'running', now(), gen_random_uuid(), now() + interval '5 minutes')`;
    const view = await madeToday.view({ page: 0 }, null, NOON);
    expect(view).toMatchObject({ day: '2027-03-04', total: 4, counts: { all: 4, moving: 2, live: 1, out: 1, person: 0 }, games: [{ key: 'zone-match', name: 'Kick Off (Quiz Match)', n: 3, live: 1 }, { key: 'pistas', n: 1, live: 0 }] });
    expect(view.items.map((i) => i.item.title)).toEqual(['Which moon is blue?', 'Which moon is green?', 'Which moon is red?', 'Ollo Brindle']);
    expect([view.line, view.out]).toEqual([{ write: 0, facts: 2, quality: 0, languages: 0, game: 0 }, [{ by: 'rule', n: 1 }]]);
    expect(view.items[0]!.steps[1]).toMatchObject({ state: 'now', who: 'Fact Checker' });
    // Marks are kept under the bank's own key; people read and filter by the game it is written for.
    expect(view.items[1]).toMatchObject({ game: 'ranked', gameName: 'Kick Off (Quiz Match)', inKickOff: false, steps: { 4: { state: 'done', says: 'Party Quiz and Free Kicks can ask it already. Kick Off does not have its category.' } } });
    for (const game of ['zone-match', 'ranked']) expect((await madeToday.view({ page: 0, game }, null, NOON))).toMatchObject({ total: 3, items: [{}, {}, {}] });
    // The checkers had nothing against it: a person threw it out.
    await db.sql`INSERT INTO harness.events (type, message, item_id, data) VALUES ('editor', 'Tester: reject', ${red}, '{"action":"reject"}')`;
    madeToday.clearCache();
    expect((await madeToday.view({ page: 0 }, null, NOON)).out).toEqual([{ by: 'person', n: 1 }]);
    await db.sql`DELETE FROM harness.events WHERE item_id = ${red}`;
    const out = await madeToday.view({ page: 0, state: 'out' }, null, NOON);
    expect([out.total, out.items.length, out.counts.all]).toEqual([1, 1, 4]);
    const pistas = await madeToday.view({ page: 0, game: 'pistas' }, null, NOON);
    expect([pistas.total, pistas.counts.all, pistas.items[0]!.steps.map((s) => s.state).join(' ')]).toEqual([1, 1, 'done waits none next next']);
  });
});

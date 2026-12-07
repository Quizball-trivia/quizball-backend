import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eventsMiscTiles } from '../../src/modules/analytics-board/tiles/events-misc.js';

const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const { adminPersonsRepo } = await import('../../src/modules/admin-stats/admin-stats.repo.js');

// Real-Postgres checks that the hourly monitoring tiles, which keep test accounts like the PostHog alerts did, never
// count a bot, and that the admin person timeline treats bots and seed fillers as nobody. Opt-in like the HQ SQL
// suite: ANALYTICS_BOARD_TEST_DB_URL = a superuser URL of a THROWAWAY server (CI's disposable Postgres).
const ADMIN_URL = process.env.ANALYTICS_BOARD_TEST_DB_URL;
const DB_NAME = 'analytics_board_bots_test';

describe.skipIf(!ADMIN_URL)('analytics board: bots never counted (real Postgres)', () => {
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
    db.sql = sql;
    await sql.unsafe(`
      CREATE TABLE users (id uuid PRIMARY KEY, is_ai boolean NOT NULL DEFAULT false, is_seed boolean NOT NULL DEFAULT false,
        partner_slug text, role text, email text);
      CREATE SCHEMA analytics;
      CREATE TABLE analytics.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ts timestamptz NOT NULL, event text NOT NULL,
        distinct_id text NOT NULL, user_id uuid, browser text, props jsonb NOT NULL DEFAULT '{}');`);
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
  });

  it('users hitting API errors per hour: people, anonymous visitors and test accounts count; bots never do', async () => {
    const person = randomUUID();
    const staff = randomUUID();
    const bot = randomUUID();
    const linkedBot = randomUUID();
    await sql`INSERT INTO users (id, email) VALUES (${person}, 'p@example.com'), (${staff}, 'qa@quizball.io')`;
    await sql`INSERT INTO users (id, is_ai) VALUES (${bot}, true), (${linkedBot}, true)`;
    const event = (distinctId: string, userId: string | null) =>
      sql`INSERT INTO analytics.events (ts, event, distinct_id, user_id) VALUES (now(), 'api_error', ${distinctId}, ${userId})`;
    await event(person, person);
    await event(staff, staff);
    await event('anon-browser-1', null);
    await event(bot, bot);
    await event(bot, bot);
    // Older server rows carry the bot's account only in distinct_id, in either case.
    await event(bot, null);
    await event(bot.toUpperCase(), null);
    const seed = randomUUID();
    await sql`INSERT INTO users (id, is_seed) VALUES (${seed}, true)`;
    await event(seed, seed);
    // A browser id linked to a bot account by $identify counts as that bot.
    await sql`INSERT INTO analytics.events (ts, event, distinct_id, user_id, props)
              VALUES (now(), '$identify', ${linkedBot}, ${linkedBot}, ${sql.json({ $anon_distinct_id: 'anon-browser-2' })})`;
    await event('anon-browser-2', null);

    const tile = eventsMiscTiles.find((t) => t.id === '11349677')!;
    const rows = await tile.run(sql, { internal: [] });
    const total = rows.reduce((n, r) => n + Number(r.api_error ?? 0), 0);
    expect(total).toBe(3);
  });

  it('admin person timeline: a person is a person; a bot or a seed filler is nobody', async () => {
    const person = randomUUID();
    const bot = randomUUID();
    const seed = randomUUID();
    await sql`INSERT INTO users (id) VALUES (${person})`;
    await sql`INSERT INTO users (id, is_ai) VALUES (${bot}, true)`;
    await sql`INSERT INTO users (id, is_seed) VALUES (${seed}, true)`;
    expect(await adminPersonsRepo.isPerson(person)).toBe(true);
    expect(await adminPersonsRepo.isPerson(bot)).toBe(false);
    expect(await adminPersonsRepo.isPerson(seed)).toBe(false);
    expect(await adminPersonsRepo.isPerson(randomUUID())).toBe(false);
  });
});

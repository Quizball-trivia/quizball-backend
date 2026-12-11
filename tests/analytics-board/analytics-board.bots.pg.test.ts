import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eventsMiscTiles } from '../../src/modules/analytics-board/tiles/events-misc.js';

import { seoTiles } from '../../src/modules/analytics-board/tiles/seo.js';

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
        distinct_id text NOT NULL, user_id uuid, browser text, host text, props jsonb NOT NULL DEFAULT '{}');`);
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

  it('organic daily totals keep repeated human views and merge identified browsers into one visitor', async () => {
    for (const migration of ['20261211130600_seo_traffic_category.sql', '20261211130700_seo_regular_organic_cover.sql']) {
      await sql.unsafe(await readFile(new URL(`../../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
    }

    const member = randomUUID();
    const staff = randomUUID();
    await sql`INSERT INTO users (id, role) VALUES (${member}, 'user'), (${staff}, 'admin')`;
    await sql`INSERT INTO analytics.events (ts, event, distinct_id, user_id, props)
              VALUES (now(), '$identify', ${member}, ${member}, ${sql.json({ $anon_distinct_id: 'organic-browser' })})`;
    const samples = [
      ['organic-browser', null], [member, 'Mozilla/5.0 (iPhone)'], [member, 'Mozilla/5.0 (iPhone)'],
      ['guest', null], [staff, null], ['crawler', 'Googlebot/2.1'], ['assistant', 'Claude/1 Electron'],
      ['empty', ''], ['automation', 'python-requests/2'],
    ] as const;
    for (const [id, agent] of samples) {
      await sql`INSERT INTO analytics.events (ts, event, distinct_id, host, props)
                VALUES (now(), '$pageview', ${id}, 'quizball.io',
                  ${sql.json({ $search_engine: 'google', $raw_user_agent: agent })})`;
    }
    const tile = seoTiles.find((item) => item.id === '11459126')!;
    const rows = await tile.run(sql, { internal: [] });
    expect(rows).toHaveLength(31);
    expect(rows.at(-1)).toMatchObject({ 'Organic pageviews': 4, 'Organic unique visitors': 2 });

    const funnel = seoTiles.find((item) => item.id === '11459131')!;
    const steps = await funnel.run(sql, { internal: [] });
    expect(steps.map((step) => step.users)).toEqual([2, 0, 0, 0]);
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

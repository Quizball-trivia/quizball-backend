import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, georgiaToday } from '../../src/modules/analytics-board/analytics-board.days.js';
import { seoTiles } from '../../src/modules/analytics-board/tiles/seo.js';

// Set this to a disposable Postgres server for the integration test.
const ADMIN_URL = process.env.ANALYTICS_BOARD_TEST_DB_URL;
const DB_NAME = 'analytics_board_organic_test';

describe.skipIf(!ADMIN_URL)('organic SEO analytics (real Postgres)', () => {
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
    await sql.unsafe(`
      CREATE TABLE users (id uuid PRIMARY KEY, is_ai boolean NOT NULL DEFAULT false, is_seed boolean NOT NULL DEFAULT false,
        partner_slug text, role text, email text);
      CREATE SCHEMA analytics;
      CREATE TABLE analytics.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ts timestamptz NOT NULL, event text NOT NULL,
        distinct_id text NOT NULL, user_id uuid, host text, props jsonb NOT NULL DEFAULT '{}');`);
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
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
    const secondDay = addDays(georgiaToday(), -2);
    const firstDay = addDays(secondDay, -1);
    const emptyDay = addDays(firstDay, -1);
    const beforeMidnight = `${firstDay}T23:59:59+04:00`;
    const afterMidnight = `${secondDay}T00:00:01+04:00`;
    await sql`INSERT INTO analytics.events (ts, event, distinct_id, host, props)
              VALUES (${beforeMidnight}, '$pageview', 'guest', 'quizball.io', ${sql.json({ $search_engine: 'google' })})`;
    const samples = [
      ['organic-browser', null], [member, 'Mozilla/5.0 (iPhone)'], [member, 'Mozilla/5.0 (iPhone)'],
      ['guest', null], [staff, null], ['crawler', 'Googlebot/2.1'], ['assistant', 'Claude/1 Electron'],
      ['empty', ''], ['automation', 'python-requests/2'],
    ] as const;
    for (const [id, agent] of samples) {
      await sql`INSERT INTO analytics.events (ts, event, distinct_id, host, props)
                VALUES (${afterMidnight}, '$pageview', ${id}, 'quizball.io',
                  ${sql.json({ $search_engine: 'google', $raw_user_agent: agent })})`;
    }
    const tile = seoTiles.find((item) => item.id === '11459126')!;
    const rows = await tile.run(sql, { internal: [] });
    expect(rows).toHaveLength(31);
    expect(rows.filter((row) => row.day === emptyDay || row.day === firstDay || row.day === secondDay)).toEqual([
      { day: emptyDay, 'Organic pageviews': 0, 'Organic unique visitors': 0 },
      { day: firstDay, 'Organic pageviews': 1, 'Organic unique visitors': 1 },
      { day: secondDay, 'Organic pageviews': 4, 'Organic unique visitors': 2 },
    ]);

    const funnel = seoTiles.find((item) => item.id === '11459131')!;
    const steps = await funnel.run(sql, { internal: [] });
    expect(steps.map((step) => step.users)).toEqual([2, 0, 0, 0]);
  });
});

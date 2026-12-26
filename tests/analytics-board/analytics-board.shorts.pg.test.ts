import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it, describe } from 'vitest';
import { shortsTiles } from '../../src/modules/analytics-board/tiles/shorts.js';

// Set this to a disposable Postgres server for the integration test.
const ADMIN_URL = process.env.ANALYTICS_BOARD_TEST_DB_URL;
const DB_NAME = 'analytics_board_shorts_test';

describe.skipIf(!ADMIN_URL)('visits from our social links (real Postgres)', () => {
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
      CREATE TABLE users (id uuid PRIMARY KEY, is_ai boolean NOT NULL DEFAULT false, is_seed boolean NOT NULL DEFAULT false, is_guest boolean NOT NULL DEFAULT false,
        partner_slug text, role text, email text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE SCHEMA analytics;
      CREATE TABLE analytics.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ts timestamptz NOT NULL, event text NOT NULL,
        distinct_id text NOT NULL, user_id uuid, host text, props jsonb NOT NULL DEFAULT '{}');`);
    for (const m of ['20261211130600_seo_traffic_category.sql', '20261226270000_analytics_events_shorts_visits_idx.sql']) {
      await sql.unsafe(await readFile(new URL(`../../supabase/migrations/${m}`, import.meta.url), 'utf8'));
    }
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
  });

  it('counts people, players and new accounts for each link, by the link they opened first', async () => {
    const [fresh, old, staff] = [randomUUID(), randomUUID(), randomUUID()];
    await sql`INSERT INTO users (id, role, created_at) VALUES (${fresh}, 'user', now() - interval '50 minutes'), (${old}, 'user', now() - interval '90 days'), (${staff}, 'admin', now())`;
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const add = (minutes: number, event: string, id: string, props: Record<string, string> = {}, user: string | null = null) =>
      sql`INSERT INTO analytics.events (ts, event, distinct_id, user_id, props) VALUES (${at(minutes)}, ${event}, ${id}, ${user}, ${sql.json(props)})`;
    const visit = (minutes: number, id: string, source: string, campaign = 'profile', more: Record<string, string> = {}) =>
      add(minutes, '$pageview', id, { utm_source: source, utm_medium: 'shorts', utm_campaign: campaign, ...more });
    // Comes from YouTube, makes an account, plays as that account. A later visit from Instagram changes nothing.
    await visit(60, 'a', 'youtube');
    await visit(5, 'a', 'instagram');
    await add(49, '$identify', fresh, { $anon_distinct_id: 'a' }, fresh);
    await add(40, 'match_started', fresh, {}, fresh);
    await add(3, '$pageview', fresh, { utm_source: 'facebook', utm_medium: 'shorts', utm_campaign: 'ab12' }, fresh);
    // Plays without an account; played before the visit only; an old player; one of us; a robot; an advert; too long ago.
    await visit(60, 'b', 'facebook', 'ab12');
    await add(50, 'game_start', 'b');
    await visit(60, 'c', 'youtube');
    await add(90, 'game_start', 'c');
    await visit(60, 'd', 'tiktok');
    await add(59, '$identify', old, { $anon_distinct_id: 'd' }, old);
    await visit(60, 'e', 'youtube');
    await add(59, '$identify', staff, { $anon_distinct_id: 'e' }, staff);
    // One of us who was signed in all the time.
    await add(60, '$pageview', staff, { utm_source: 'youtube', utm_medium: 'shorts', utm_campaign: 'profile' }, staff);
    await visit(60, 'f', 'youtube', 'profile', { $raw_user_agent: 'Googlebot/2.1' });
    await add(60, '$pageview', 'g', { utm_source: 'facebook', utm_medium: 'cpc' });
    await visit(40 * 1440, 'h', 'youtube');
    await visit(60, 'i', 'elsewhere');
    expect(await shortsTiles[0]!.run(sql, { internal: [] })).toEqual([
      { network: 'youtube', link: 'profile', visitors: 2, players: 1, accounts: 1 },
      { network: 'facebook', link: 'ab12', visitors: 1, players: 1, accounts: 0 },
      { network: 'tiktok', link: 'profile', visitors: 1, players: 0, accounts: 0 },
    ]);
  });
});

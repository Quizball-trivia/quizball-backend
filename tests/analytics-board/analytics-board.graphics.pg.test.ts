import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIRST_PARTY_EVENTS } from '../../src/core/analytics/first-party.js';
import { tileParamsSchema } from '../../src/modules/analytics-board/analytics-board.controller.js';
import { graphicsTiles } from '../../src/modules/analytics-board/tiles/graphics.js';

it('the backend keeps the event and answers for every chart', () => {
  expect(FIRST_PARTY_EVENTS.has('graphics_view')).toBe(true);
  for (const { id } of graphicsTiles) expect(tileParamsSchema.safeParse({ id }).success).toBe(true);
});

// Set this to a disposable Postgres server for the integration test.
const ADMIN_URL = process.env.ANALYTICS_BOARD_TEST_DB_URL;
const DB_NAME = 'analytics_board_graphics_test';

describe.skipIf(!ADMIN_URL)('2D or 3D (real Postgres)', () => {
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  const tile = async (id: string) => [...await graphicsTiles.find((t) => t.id === id)!.run(sql, { internal: [] })];

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
    expect(await tile('graphics-games')).toEqual([]);
    await sql.unsafe(`
      CREATE TABLE users (id uuid PRIMARY KEY, is_ai boolean NOT NULL DEFAULT false, is_seed boolean NOT NULL DEFAULT false,
        partner_slug text, role text, email text);
      CREATE SCHEMA analytics;
      CREATE TABLE analytics.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ts timestamptz NOT NULL, event text NOT NULL,
        distinct_id text NOT NULL, user_id uuid, browser text, os text, device_type text, props jsonb NOT NULL DEFAULT '{}');`);
    await sql.unsafe(await readFile(new URL('../../supabase/migrations/20261211130600_seo_traffic_category.sql', import.meta.url), 'utf8'));

    const staff = randomUUID();
    await sql`INSERT INTO users (id, role) VALUES (${staff}, 'admin')`;
    const phone = { os: 'Android', browser: 'Chrome', device: 'Mobile' };
    const laptop = { os: 'Windows', browser: 'Chrome', device: 'Desktop' };
    let second = 0;
    const add = (who: string, on: typeof phone, props: Record<string, string | boolean>, user: string | null = null, daysAgo = 0) => sql`
      INSERT INTO analytics.events (ts, event, distinct_id, user_id, browser, os, device_type, props)
      VALUES (now() - make_interval(days => ${daysAgo}, secs => ${100 - (second += 1)}), 'graphics_view', ${who}, ${user}, ${on.browser}, ${on.os}, ${on.device},
              ${sql.json({ view: `${who}-${props.game}-${on.os}`, phase: 'start', shown: '3d', reason: 'ok', drew: props.shown === undefined || props.shown === '3d', card: 'adreno', earlier: false, in_app: 'no', ...props })})`;
    await add('fine', phone, { game: 'auction' });
    await add('fine', phone, { game: 'auction' });
    await add('fine', phone, { game: 'zone_match' });
    await add('lower', phone, { game: 'zone_match' });
    await add('lower', phone, { game: 'zone_match', phase: 'change', reason: 'quality_changed' });
    // Crawls in Kick Off, and its next game opens flat because of it.
    await add('slow', phone, { game: 'zone_match' });
    await add('slow', phone, { game: 'zone_match', phase: 'change', shown: '2d', reason: 'crawl', drew: true });
    await add('slow', phone, { game: 'auction', shown: '2d', reason: 'crawl', earlier: true });
    await add('creator', laptop, { game: 'auction', shown: '2d', reason: 'software', card: 'software' });
    // 3D that never drew before it gave way; a player with a phone and a laptop.
    await add('late', phone, { game: 'sky_shot', shown: 'waiting', reason: 'slow_load' });
    await add('late', phone, { game: 'sky_shot', phase: 'change', shown: '2d', reason: 'crash' });
    await add('both', phone, { game: 'pistas_daily', shown: '2d', reason: 'refused' });
    await add('both', laptop, { game: 'pistas_daily' });
    // Left the first one before a picture came, then played another.
    await add('fine', phone, { game: 'zone_match', view: 'left', shown: 'waiting', reason: 'left_early' });
    // Gave way on the phone without ever drawing, fine on the laptop: nobody saw 3D turn into 2D.
    await add('late', laptop, { game: 'sky_shot' });
    await add('insta', phone, { game: 'auction', shown: 'waiting', reason: 'slow_load', in_app: 'instagram' });
    // Never counted: the team, a robot, too long ago.
    await add('team', laptop, { game: 'auction', shown: '2d', reason: 'refused' }, staff);
    await add('robot', laptop, { game: 'auction', shown: '2d', reason: 'no_webgl2', $raw_user_agent: 'Googlebot/2.1' });
    await add('old', laptop, { game: 'auction', shown: '2d', reason: 'no_webgl2' }, null, 40);
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
  });

  const row = (players: number, drawn: number, flat: number, dropped: number, none: number, pct: number) =>
    ({ Players: players, '3D': drawn, '2D from the start': flat, '3D, then 2D': dropped, '3D never came': none, 'Not in 3D, %': pct });

  it('per game', async () => {
    expect(await tile('graphics-games')).toEqual([
      { Game: 'Auction', ...row(4, 1, 2, 0, 1, 75) }, { Game: 'Kick Off', ...row(3, 1, 0, 1, 1, 66.7) },
      { Game: 'Longshot', ...row(1, 0, 1, 0, 0, 100) }, { Game: 'Who Am I? (alone)', ...row(1, 0, 1, 0, 0, 100) },
    ]);
  });

  it('per device and browser', async () => {
    expect(await tile('graphics-devices')).toEqual([
      { Device: 'Mobile', System: 'Android', Browser: 'Chrome', ...row(5, 1, 2, 1, 1, 80) },
      { Device: 'Desktop', System: 'Windows', Browser: 'Chrome', ...row(3, 2, 1, 0, 0, 33.3) },
      { Device: 'Mobile', System: 'Android', Browser: 'Chrome inside instagram', ...row(1, 0, 0, 0, 1, 100) },
    ]);
  });

  it('who got 2D and why', async () => {
    const rows = await tile('graphics-reasons');
    expect(rows).toHaveLength(5);
    expect(rows).toContainEqual({ 'Why 2D': 'No graphics card in use, the processor draws', Device: 'Desktop', System: 'Windows', Browser: 'Chrome', 'Graphics card': 'software', Games: 'Auction', Players: 1 });
    expect(rows.map((r) => r['Why 2D'])).toContain('Too slow: under 10 frames a second for 6 seconds (in an earlier game in the same tab)');
  });

  it('what went wrong during a game', async () => {
    expect((await tile('graphics-troubles')).map((r) => [r['What happened'], r.Game, r.Phones, r.Others])).toEqual([
      ['Left before the first 3D picture', 'Kick Off', 1, 0], ['No 3D picture after 15 seconds', 'Auction', 1, 0], ['No 3D picture after 15 seconds', 'Longshot', 1, 0],
      ['Quality lowered in the middle of a game', 'Kick Off', 1, 0], ['The 3D broke', 'Longshot', 1, 0],
      ['Too slow: under 10 frames a second for 6 seconds', 'Kick Off', 1, 0],
    ]);
  });

  it('per day, as shares', async () => {
    const rows = await tile('graphics-days');
    const sum = (key: string) => rows.reduce((n, r) => n + Number(r[key]), 0);
    expect(rows.length).toBeGreaterThan(0);
    if (rows.length === 1) expect([sum('flat'), sum('dropped'), sum('none')]).toEqual([42.9, 14.3, 28.6]);
  });
});

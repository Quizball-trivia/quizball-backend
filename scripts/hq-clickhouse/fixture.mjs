// Run against a new disposable PostgreSQL cluster on a private Unix socket.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { snapshotIds } from '../../src/modules/analytics-board/analytics-board.snapshot-ids.ts';
import { compute } from './compute.mjs';
import { project, reference } from './source.mjs';
import { addDays, georgiaToday } from '../../src/modules/analytics-board/analytics-board.days.ts';

const SystemDate = globalThis.Date;
const socket = process.env.HQ_FIXTURE_SOCKET;
assert.match(socket, /^\/private\/tmp\/hq-test\.[a-zA-Z0-9]+$/);
const db = postgres({ path: socket + '/.s.PGSQL.55765', username: 'postgres', database: 'postgres', max: 1 });
try {
  await db.begin(async (tx) => {
    await tx.unsafe(`
      CREATE SCHEMA analytics;
      CREATE TABLE users(id uuid PRIMARY KEY, is_ai boolean DEFAULT false,is_seed boolean DEFAULT false,
        partner_slug text,role text,email text, is_guest boolean DEFAULT false,
        onboarding_complete boolean DEFAULT true, created_at timestamptz DEFAULT now());
      CREATE TABLE store_purchases(user_id uuid,status text,currency text,created_at timestamptz);
      CREATE TABLE lobby_members(user_id uuid,lobby_id int,joined_at timestamptz);
      CREATE TABLE lobbies(id int,host_user_id uuid,mode text);
      CREATE TABLE matches(id int, status text, is_dev boolean,started_at timestamptz,ended_at timestamptz);
      CREATE TABLE match_players(user_id uuid, match_id int);
      CREATE TABLE analytics.events(ts timestamptz,event text,distinct_id text,user_id uuid,anon_distinct_id text,
        source text, session_id text,browser text,props jsonb,host text,country text,path text,referring_domain text);
      CREATE FUNCTION analytics.seo_traffic_category_v1(text) RETURNS text AS $$
        SELECT coalesce($1,'regular')
      $$ LANGUAGE sql;
      CREATE TABLE partner_daily_stats(day date,partner text,total_users int,new_users int,active_users int,
        active_7d int,active_30d int,matches int,updated_at timestamptz);
      INSERT INTO partner_daily_stats VALUES
        ((now() AT TIME ZONE 'Asia/Tbilisi')::date-2,'table-derby',7,1,3,4,6,8,now());`);
    const member = randomUUID(),
      staff = randomUUID();
    await tx`INSERT INTO users(id,email) VALUES (${member},'member@example.org'),(${staff},'staff@example.org')`;
    // PostgreSQL now() is constant for this transaction. Keep the reference
    // tiles' implicit georgiaToday() calls on that day even across midnight.
    const [{ now }] = await tx`SELECT now() AS now`;
    const today = georgiaToday(now);
    // Node 20.10 cannot mock Date with node:test. Pin only zero-argument
    // construction in this standalone fixture, leaving elapsed-time clocks live.
    globalThis.Date = new Proxy(SystemDate, {
      construct(target, args, newTarget) {
        return Reflect.construct(target, args.length ? args : [now.getTime()], newTarget);
      },
    });
    assert.equal(new Date().getTime(), now.getTime());
    const day = (n, h = '09:00:00') => addDays(today, n) + 'T' + h + '+04:00';
    const rows = [];
    function add(event, ts, distinct_id = 'guest', properties = {}, extra = {}) {
      rows.push({
        ts,
        event,
        distinct_id,
        source: 'web',
        session_id: null,
        browser: 'Safari',
        user_id: null,
        anon_distinct_id: null,
        host: 'quizball.io',
        country: 'GE',
        path: '/en/football-quiz',
        referring_domain: 'test.example',
        props: tx.json(properties),
        ...extra,
      });
    }
    const google = { $search_engine: 'google' };
    for (const [d, h] of [
      [-31, '23:59:59'],
      [-30, '00:00:00'],
      [-2, '23:59:59'],
      [-1, '00:00:00'],
    ])
      add('$pageview', day(d, h), 'guest', google);
    add('$identify', day(0), member, {}, { user_id: member, anon_distinct_id: 'guest' });
    add('$identify', day(-2), staff, {}, { user_id: staff, anon_distinct_id: 'team' });
    add('$pageview', day(-1), 'team', google);
    add('$pageview', day(-1), 'bot', { ...google, $raw_user_agent: 'crawler' });
    add('$pageview', day(-1), 'ai', { $raw_user_agent: 'ai_search' });
    for (let i = 0; i < 28; i++) {
      const slug = 'quiz' + i;
      add('$pageview', day(0), slug, google, { path: '/es/quiz-de-futbol/' + slug, country: 'C' + i });
      add('campaign_quiz_page_view', day(-3), slug, { quiz_type: 'campaign', quiz_slug: slug });
    }
    // Null and literal None must rank and aggregate together, including
    // unique visitors where summing separately would count a person twice.
    for (const [i, slug] of [null, 'None', 'None'].entries()) {
      add('campaign_quiz_page_view', day(-4), 'source' + i, { quiz_type: 'campaign', quiz_slug: slug });
      add('$pageview', day(-4), 'shared-ai', { $raw_user_agent: 'ai_search' }, { referring_domain: slug });
    }
    for (const [i, slug] of [
      null,
      'Zebra',
      'alpha',
      'Žodis',
      ...Array.from({ length: 24 }, (_, n) => 'tie' + n),
    ].entries()) {
      add('quiz_complete', day(-5), 'tie' + i, { quiz_type: 'campaign', quiz_slug: slug });
    }
    add('account_created', day(-4), 'no-slug', { source: 'campaign_quiz', campaign_conversion_id: 'set' });
    const props = {
      method: 'google',
      quiz_type: 'campaign',
      quiz_slug: 'quiz0',
      source: 'campaign_quiz',
      environment: 'prod',
      campaign_conversion_id: 'set',
    };
    const sequence = [
      'campaign_quiz_hub_view',
      'campaign_quiz_hub_click',
      'campaign_quiz_page_view',
      'quiz_start',
      'quiz_complete',
      'signup_click',
      'auth_started',
      'account_created',
      'onboarding_completed',
      'match_started',
    ];
    sequence.forEach((kind, i) => add(kind, day(-1, '10:00:0' + i), i >= 7 ? member : 'guest', props));
    for (const v of [1, 2, 3, 5, 'invalid'])
      add('$web_vitals', day(0), 'v', {
        $web_vitals_LCP_value: v,
        $web_vitals_CLS_value: v === 'invalid' ? v : v / 100,
        $web_vitals_INP_value: v,
      });
    add('$web_vitals', day(0), 'v', { $web_vitals_LCP_value: 'invalid' }, { path: '/ka' });
    add('api_error', day(0), 'p', { status: '503', endpoint: '/example' });
    await tx`INSERT INTO matches VALUES (1,'completed',false,now(),now()+interval '10 minutes')`;
    await tx`INSERT INTO match_players VALUES (${member},1)`;
    await tx`INSERT INTO store_purchases VALUES
      (${member},'completed','coins',${day(-2, '11:00:00')}),
      (${member},'completed','coins',${day(-2, '23:59:59')}),
      (${member},'completed','coins',${day(-1, '00:00:01')})`;
    await tx`INSERT INTO lobby_members VALUES (${member},1,now())`;
    await tx`INSERT INTO lobbies VALUES (1,${staff},'friendly')`;
    add('friend_lobby_invite_sent', day(-1), 'guest');
    add('friend_lobby_invite_sent', day(-2), 'other');
    add('friend_lobby_invite_accepted', day(-1), 'other');
    add('purchase_cancelled', day(-1), 'guest');
    add('matchmaking_started', now.toISOString(), 'guest');
    add('matchmaking_human_found', now.toISOString(), 'guest');
    const ai = randomUUID();
    await tx`INSERT INTO users(id,is_ai) VALUES (${ai},true)`;
    for (let i = 0; i < 7; i++) add('auth_started', day(-1), 'browser' + i);
    for (const player of ['team', 'guest', ai, ai.toUpperCase()]) {
      add('mobile_verification_failed', day(-1), player);
      add('ranked_queue_join_ignored', day(-2), player, { reason: 'existing_session' });
      add('socket_reconnected', day(-1), player);
    }
    for (const kind of ['store_viewed', 'purchase_modal_opened', 'item_purchased']) add(kind, day(-2), 'shop');
    add('store_viewed', day(-2), 'timeout');
    add('purchase_modal_opened', day(-1, '09:00:00.000001'), 'timeout');
    for (let i = 0; i < 17; i++) add('api_error', day(-1), 'u', { endpoint: '/route' + i });
    for (const reason of ['failed', 'busy', 'failed'])
      add('partner_request_refused', day(-1), 'user', {
        reason,
        partner_slug: 'freecroco',
        partner_environment: 'production',
      });
    // The full 17 minutes belong to the Tbilisi day on which this session started.
    add('game_loaded', day(-2, '23:50:00'), member, {}, { session_id: 'overnight' });
    add('game_loaded', day(-1, '00:07:00'), member, {}, { session_id: 'overnight' });
    for (const [session_id, who, at] of [
      ['a', 'anon', '00:00:00'],
      ['a', member, '04:00:00'],
      ['b', member, '05:00:00'],
      ['b', member, '05:11:00'],
      ['c', 'other', '00:03:00'],
    ])
      add('game_loaded', day(-1, at), who, {}, { session_id });
    await tx`INSERT INTO analytics.events ${tx(rows)}`;
    const ctx = { hasAnonCol: true, internal: ['staff@example.org'] };
    const data = await project(tx, ctx);
    assert.equal(data.today, today);
    const actual = compute(data, process.env.HQ_SSH_HOST);
    const expected = await reference(tx, ctx, Object.keys(actual));
    assert.deepEqual(Object.keys(actual).sort(), [...snapshotIds].sort());
    for (const id of Object.keys(expected)) {
      assert.ok(expected[id].length, id + ' was empty');
      assert.deepEqual(actual[id], expected[id], id);
      assert.deepEqual(Object.keys(actual[id][0]), Object.keys(expected[id][0]), id);
    }
    const earlier = addDays(data.today, -2);
    const later = addDays(data.today, -1);
    assert.deepEqual(actual['12287525'], [
      { d: earlier, users: 1, median_min: 17, avg_min: 17, p90_min: 17 },
      { d: later, users: 2, median_min: 65.5, avg_min: 65.5, p90_min: 118 },
    ]);
    assert.deepEqual(
      actual['8967888'].filter((r) => r.purchased || r.cancelled),
      [
        { day: earlier, purchased: 2, cancelled: 0 },
        { day: later, purchased: 1, cancelled: 1 },
      ],
    );
    assert.equal(actual['10512461'].find((r) => r.day === addDays(data.today, -4)).None, 3);
    assert.equal(
      actual['11456298'].reduce((n, r) => n + r.None, 0),
      1,
    );

    // These cases differ: a synced schema with no rows still has a
    // calendar, but an installation without the table has no Derby tiles.
    await tx`ALTER TABLE partner_daily_stats RENAME TO unavailable_stats`;
    const missing = await project(tx, ctx);
    const withoutDerby = compute(missing, process.env.HQ_SSH_HOST);
    const derbyIds = Object.keys(actual).filter((id) => id.startsWith('td-'));
    const absent = await reference(tx, ctx, derbyIds);
    for (const id of Object.keys(actual)) assert.deepEqual(withoutDerby[id], absent[id] ?? actual[id], id);
    await tx`CREATE TABLE partner_daily_stats (LIKE unavailable_stats)`;
    const empty = compute(await project(tx, ctx), process.env.HQ_SSH_HOST);
    const emptyExpected = await reference(tx, ctx, derbyIds);
    for (const id of derbyIds) assert.deepEqual(empty[id], emptyExpected[id], id);
    console.log(
      'All',
      snapshotIds.length,
      'charts match PostgreSQL including label collisions and optional Derby data',
    );
  });
} finally {
  globalThis.Date = SystemDate;
  await db.end();
}

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL: a badges test clone with the item earn tables and 20261205140000_season3_unlock_events
 * applied, e.g.
 *   BADGES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test_items
 * The unlock feed: what writes an event (new earned items, badge grades, titles) and what never does (already held,
 * purchases, shadow badges, flag off); the claim (revoked records, superseded grades, two devices, stale claims) and
 * seen. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.BADGES_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.BADGES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_badges_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local badges test database required');

const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { badgesRepo } = await import('../../src/modules/badges/badges.repo.js');
const { grantEarnedItemInTx, roadRef, resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { failNextUnlockWriteForTests, setUnlocksEnabledForTests } = await import('../../src/modules/unlocks/unlocks.record.js');
const { resetUnlockRepairForTests } = await import('../../src/modules/unlocks/unlocks.repair.js');
const { claimUnlocks, markUnlocksSeen, pendingUnlockCount } = await import('../../src/modules/unlocks/unlocks.service.js');

const tag = randomUUID().slice(0, 8);
const newUser = async (coins = 0) => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, coins, avatar_customization) VALUES (${id}, ${`un-${id.slice(0, 8)}`}, false, ${coins}, ${db.sql.json({ skin: 'skin_male_white' })})`;
  return id;
};
const product = async (slug: string, metadata: Record<string, unknown>, price = 100000) => {
  const [row] = await db.sql<Array<{ id: string }>>`
    INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
    VALUES (${slug}, 'cosmetic', ${db.sql.json({ en: `Test ${slug}` })}, '{"en":"x"}', ${price}, 'coins', ${db.sql.json(metadata as never)}, true, 1)
    ON CONFLICT (slug) DO UPDATE SET metadata = EXCLUDED.metadata RETURNING id`;
  return row!.id;
};
const roadBall = (n: number) => product(`zm_ball_unl_${tag}_${n}`, { game: 'zone_match', slot: 'ball', itemId: `unl_${tag}_${n}`, rarity: 'rare', acquire: 'earn', earn: { source: 'road', level: n, season: 3 } });
const own = (u: string, p: string) => db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${u}, ${p}, 1) ON CONFLICT DO NOTHING`;
const earn = (u: string, p: string, ref = roadRef(3)) => db.sql.begin((tx) => grantEarnedItemInTx(tx as never, u, p, ref));
const upsert = (u: string, badgeKey: string, grade: number, scopeKey = '') =>
  db.sql.begin((tx) => badgesRepo.upsertGrant(tx as never, { userId: u, badgeKey, scopeKey, grade, ruleVersion: 1, sourceRef: `t:${randomUUID()}` }));
const events = (u: string) => db.sql<Array<{ id: string; kind: string; ref: string; claimed_at: Date | null; seen_at: Date | null; claim_token: string | null }>>`
  SELECT id, kind, ref, claimed_at, seen_at, claim_token FROM unlock_events WHERE user_id = ${u} ORDER BY created_at, id`;
const refs = async (u: string) => (await events(u)).map((e) => `${e.kind}:${e.ref}`);
/** Badge and title events only (the clone's catalogue has items some badge grades earn). */
const honours = async (u: string) => (await refs(u)).filter((r) => !r.startsWith('item:'));

describe.skipIf(!url)('Season 3 unlock feed on real Postgres', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await db.sql`INSERT INTO seasons (number, status, starts_at) SELECT 3, 'open', now() WHERE NOT EXISTS (SELECT 1 FROM seasons WHERE status = 'open')`;
  });
  beforeEach(() => {
    setUnlocksEnabledForTests(true);
    setBadgesModeForTests('on');
    config.SEASON3_ITEMS_ENABLED = true;
    resetEarnCachesForTests();
    resetUnlockRepairForTests();
  });
  afterAll(async () => {
    setUnlocksEnabledForTests(null);
    setBadgesModeForTests(null);
    config.SEASON3_ITEMS_ENABLED = false;
    await db.sql.end({ timeout: 5 });
  });

  describe('writes', () => {
    it('an earned item not held before writes one event; a retry or another source of the same item writes none', async () => {
      const u = await newUser();
      const ball = await roadBall(1);
      expect(await earn(u, ball)).toBe(true);
      expect(await earn(u, ball)).toBe(false);
      expect(await earn(u, ball, 'grant:00000000-0000-4000-8000-000000000001')).toBe(false);
      expect(await refs(u)).toEqual([`item:${ball}`]);
      const { events: claimed } = await claimUnlocks(u);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({
        kind: 'item', ref: ball,
        display: { slug: `zm_ball_unl_${tag}_1`, slot: 'ball', itemId: `unl_${tag}_1`, rarity: 'rare', source: 'road:s3' },
        entry: { key: `p:zm_ball_unl_${tag}_1`, kind: 'item', slot: 'ball', owned: true, rarity: 'rare', path: { source: 'road', level: 1, season: 3 } },
      });
    });

    it('an item already held (bought, the pass) keeps its earn receipt but writes no event', async () => {
      const u = await newUser();
      const ball = await roadBall(2);
      await own(u, ball);
      expect(await earn(u, ball)).toBe(false);
      expect((await db.sql`SELECT 1 FROM item_grant_receipts WHERE user_id = ${u} AND product_id = ${ball}`).length).toBe(1);
      expect(await refs(u)).toEqual([]);
    });

    it('a coin purchase writes no event', async () => {
      const u = await newUser(50_000);
      await product(`zm_ball_unl_sold_${tag}`, { game: 'zone_match', slot: 'ball', itemId: `unl_sold_${tag}`, rarity: 'common', acquire: 'buy' }, 1500);
      await storeService.purchaseWithCoins(u, `zm_ball_unl_sold_${tag}`, { requestId: randomUUID() });
      expect((await db.sql`SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${u} AND p.slug = ${`zm_ball_unl_sold_${tag}`}`).length).toBe(1);
      expect(await refs(u)).toEqual([]);
    });

    it('a badge writes one event per grade, and its title once when the grade first reaches it', async () => {
      const u = await newUser();
      await upsert(u, 'perfect_match', 1);
      await upsert(u, 'perfect_match', 2);
      await upsert(u, 'perfect_match', 2);
      await upsert(u, 'perfect_match', 3);
      const grant = (await db.sql<Array<{ id: string }>>`SELECT id FROM badge_grants WHERE user_id = ${u} AND badge_key = 'perfect_match'`)[0]!.id;
      expect(await honours(u)).toEqual(['badge:perfect_match::g1', 'badge:perfect_match::g2', `title:perfectionist:grant:${grant}`, 'badge:perfect_match::g3']);
    });

    it('a grade jump announces every title it crosses once; a later grade does not repeat them', async () => {
      const u = await newUser();
      await upsert(u, 'cabinet', 2);
      await upsert(u, 'cabinet', 3);
      const grant = (await db.sql<Array<{ id: string }>>`SELECT id FROM badge_grants WHERE user_id = ${u} AND badge_key = 'cabinet'`)[0]!.id;
      // Cabinet is a meta badge but still a medal; first_xi + matchday_squad at the jump, icon at grade 3.
      expect((await honours(u)).sort()).toEqual([
        'badge:cabinet::g2', 'badge:cabinet::g3',
        `title:first_xi:grant:${grant}`, `title:icon:grant:${grant}`, `title:matchday_squad:grant:${grant}`,
      ].sort());
    });

    it('title-only and Professor grants announce their titles, never a medal', async () => {
      const u = await newUser();
      await upsert(u, 'road_title', 1, 'S3');
      await upsert(u, 'professor', 1);
      expect((await honours(u)).map((r) => r.split(':')[0] + ':' + r.split(':')[1]).sort()).toEqual(['title:season_regular', 'title:the_professor']);
      const { events: claimed } = await claimUnlocks(u);
      expect(claimed.map((e) => e.entry.title?.id).sort()).toEqual(['season_regular', 'the_professor']);
      expect(claimed.find((e) => e.entry.title?.id === 'season_regular')).toMatchObject({ display: { titleId: 'season_regular', titleRef: expect.stringMatching(/^grant:/) }, entry: { title: { params: { season: '3' } } } });
    });

    it('shadow mode writes nothing, items a shadow grade earns included (grants written then are never announced)', async () => {
      const u = await newUser();
      setBadgesModeForTests('shadow');
      await upsert(u, 'comeback', 2);
      const badgeItem = await product(`zm_ball_unl_badge_${tag}`, { game: 'zone_match', slot: 'ball', itemId: `unl_badge_${tag}`, rarity: 'epic', acquire: 'earn', earn: { source: 'badge', badge: 'bug_hunter', grade: 1 } });
      resetEarnCachesForTests();
      await upsert(u, 'bug_hunter', 1);
      expect((await db.sql`SELECT 1 FROM user_inventory WHERE user_id = ${u} AND product_id = ${badgeItem}`).length).toBe(1);
      expect(await refs(u)).toEqual([]);
      setBadgesModeForTests('on');
      await upsert(u, 'comeback', 3);
      expect(await honours(u)).toEqual(['badge:comeback::g3']);
    });

    it('flag off: no writes, and the endpoints answer disabled', async () => {
      const u = await newUser();
      setUnlocksEnabledForTests(false);
      await upsert(u, 'perfect_match', 1);
      expect(await earn(u, await roadBall(3))).toBe(true);
      expect(await refs(u)).toEqual([]);
      expect(await claimUnlocks(u)).toMatchObject({ enabled: false, claimToken: null, events: [] });
      expect(await pendingUnlockCount(u)).toEqual({ enabled: false, count: 0 });
      expect(await markUnlocksSeen(u, [randomUUID()], randomUUID())).toEqual({ enabled: false, seen: 0 });
    });
  });

  describe('claim and seen', () => {
    it('a revoked grant, a lowered-out grade or a removed item is never handed out', async () => {
      const u = await newUser();
      await upsert(u, 'perfect_match', 1);
      const ball = await roadBall(4);
      await earn(u, ball);
      await db.sql`UPDATE badge_grants SET revoked_at = now() WHERE user_id = ${u}`;
      await db.sql`DELETE FROM user_inventory WHERE user_id = ${u} AND product_id = ${ball}`;
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 0 });
      expect((await claimUnlocks(u)).events).toEqual([]);
      expect((await events(u)).every((e) => e.claimed_at === null)).toBe(true);
    });

    it('a newer grade waiting hides the older unseen ones; a stale ack for an older grade never hides a newer one', async () => {
      const u = await newUser();
      await upsert(u, 'comeback', 1);
      const first = await claimUnlocks(u);
      expect(first.events.map((e) => e.ref)).toEqual(['comeback::g1']);
      await upsert(u, 'comeback', 2);
      // The old device acknowledges grade 1 after grade 2 arrived.
      expect(await markUnlocksSeen(u, [first.events[0]!.id], first.claimToken!)).toEqual({ enabled: true, seen: 1 });
      const second = await claimUnlocks(u);
      expect(second.events.map((e) => `${e.kind}:${e.ref.split(':')[0]}`)).toEqual(['badge:comeback', 'title:never_over']);
      expect(second.events[0]).toMatchObject({ display: { badge: 'comeback', grade: 2 }, entry: { kind: 'badge', badge: { badge: 'comeback', grade: 2 } } });
      const v = await newUser();
      await upsert(v, 'perfect_match', 1);
      await upsert(v, 'perfect_match', 2);
      await upsert(v, 'perfect_match', 3);
      expect((await claimUnlocks(v)).events.filter((e) => e.kind !== 'item').map((e) => e.ref.replace(/grant:.*/, 'grant'))).toEqual(['perfectionist:grant', 'perfect_match::g3']);
    });

    it('oldest first, at most the limit; the rest stay for the next claim', async () => {
      const u = await newUser();
      const balls = [];
      for (let n = 10; n < 17; n += 1) balls.push(await roadBall(n));
      for (const b of balls) await earn(u, b);
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 7 });
      const a = await claimUnlocks(u);
      expect(a.events.map((e) => e.ref)).toEqual(balls.slice(0, 5));
      const b = await claimUnlocks(u);
      expect(b.events.map((e) => e.ref)).toEqual(balls.slice(5));
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 0 });
    });

    it('two devices claiming at once get disjoint sets', async () => {
      const u = await newUser();
      for (let n = 20; n < 28; n += 1) await earn(u, await roadBall(n));
      for (let round = 0; round < 3; round += 1) {
        await db.sql`UPDATE unlock_events SET claimed_at = NULL WHERE user_id = ${u}`;
        const [x, y] = await Promise.all([claimUnlocks(u), claimUnlocks(u)]);
        const ids = [...x.events, ...y.events].map((e) => e.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.length).toBeLessThanOrEqual(8);
        expect(ids.length).toBeGreaterThanOrEqual(5);
      }
    });

    it('a fresh claim is not handed out again; one older than two minutes is', async () => {
      const u = await newUser();
      await upsert(u, 'perfect_match', 1);
      const [first] = (await claimUnlocks(u)).events;
      expect((await claimUnlocks(u)).events).toEqual([]);
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 0 });
      await db.sql`UPDATE unlock_events SET claimed_at = now() - interval '3 minutes' WHERE id = ${first!.id}`;
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 1 });
      expect((await claimUnlocks(u)).events.map((e) => e.id)).toEqual([first!.id]);
      // An injected window: a claim just made counts as stale under a zero window.
      expect((await claimUnlocks(u, { staleMs: 0 })).events.map((e) => e.id)).toEqual([first!.id]);
    });

    it("seen marks only the member's own claimed events", async () => {
      const a = await newUser();
      const b = await newUser();
      await upsert(a, 'perfect_match', 1);
      await upsert(a, 'comeback', 1);
      const claim = await claimUnlocks(a, { limit: 1 });
      const [claimed] = claim.events;
      const token = claim.claimToken!;
      const unclaimed = (await events(a)).find((e) => e.id !== claimed!.id)!;
      expect(await markUnlocksSeen(b, [claimed!.id], token)).toEqual({ enabled: true, seen: 0 });
      expect(await markUnlocksSeen(a, [unclaimed.id], token)).toEqual({ enabled: true, seen: 0 });
      expect(await markUnlocksSeen(a, [claimed!.id], randomUUID())).toEqual({ enabled: true, seen: 0 });
      expect(await markUnlocksSeen(a, [claimed!.id, claimed!.id], token)).toEqual({ enabled: true, seen: 1 });
      expect(await markUnlocksSeen(a, [claimed!.id], token)).toEqual({ enabled: true, seen: 0 });
      await db.sql`UPDATE unlock_events SET claimed_at = now() - interval '3 minutes' WHERE id = ${claimed!.id}`;
      expect((await claimUnlocks(a)).events.map((e) => e.id)).toEqual([unclaimed.id]);
    });

    it('items are held back while Season 3 items are off, badges and titles while badges are hidden', async () => {
      const u = await newUser();
      await earn(u, await roadBall(30));
      await upsert(u, 'perfect_match', 1);
      config.SEASON3_ITEMS_ENABLED = false;
      expect((await claimUnlocks(u)).events.map((e) => e.kind)).toEqual(['badge']);
      config.SEASON3_ITEMS_ENABLED = true;
      setBadgesModeForTests('shadow');
      expect((await claimUnlocks(u)).events.map((e) => e.kind)).toEqual(['item']);
    });

    it('a claim carries a token and its expiry; across expiry only the device holding the current claim can ack', async () => {
      const u = await newUser();
      await upsert(u, 'perfect_match', 1);
      const a = await claimUnlocks(u);
      expect(a.claimToken).toMatch(/^[0-9a-f-]{36}$/);
      expect(a.expiresInMs).toBe(120_000);
      expect(Math.abs(Date.parse(a.expiresAt!) - Date.now() - 120_000)).toBeLessThan(10_000);
      const id = a.events.find((e) => e.kind === 'badge')!.id;
      // Device A goes quiet past the window; device B takes the unlock over.
      await db.sql`UPDATE unlock_events SET claimed_at = now() - interval '3 minutes' WHERE id = ${id}`;
      const b = await claimUnlocks(u);
      expect(b.events.map((e) => e.id)).toContain(id);
      expect(b.claimToken).not.toBe(a.claimToken);
      expect(await markUnlocksSeen(u, [id], a.claimToken!)).toEqual({ enabled: true, seen: 0 });
      expect((await events(u)).find((e) => e.id === id)!.seen_at).toBeNull();
      expect(await markUnlocksSeen(u, [id], b.claimToken!)).toEqual({ enabled: true, seen: 1 });
    });

    it('an expired lease marks nothing under its token, even when no other device has claimed the unlock since', async () => {
      const u = await newUser();
      await upsert(u, 'perfect_match', 1);
      const claim = await claimUnlocks(u);
      const ids = claim.events.map((e) => e.id);
      await db.sql`UPDATE unlock_events SET claimed_at = now() - interval '3 minutes' WHERE id = ANY(${ids}::uuid[])`;
      expect(await markUnlocksSeen(u, ids, claim.claimToken!)).toEqual({ enabled: true, seen: 0 });
      const rows = await events(u);
      expect(rows.every((e) => e.seen_at === null && e.claim_token === claim.claimToken)).toBe(true);
      // Just inside the window the same token still acknowledges.
      await db.sql`UPDATE unlock_events SET claimed_at = now() - interval '110 seconds' WHERE id = ANY(${ids}::uuid[])`;
      expect(await markUnlocksSeen(u, ids, claim.claimToken!)).toEqual({ enabled: true, seen: ids.length });
    });

    it('an acknowledged badge grade marks its grant seen for the badge strip, never a grant that rose since', async () => {
      const u = await newUser();
      await upsert(u, 'comeback', 1);
      const one = await claimUnlocks(u);
      const g1 = one.events.find((e) => e.kind === 'badge')!;
      await upsert(u, 'comeback', 2);
      await markUnlocksSeen(u, [g1.id], one.claimToken!);
      const seenAt = async () => (await db.sql<Array<{ seen_at: Date | null }>>`SELECT seen_at FROM badge_grants WHERE user_id = ${u} AND badge_key = 'comeback'`)[0]!.seen_at;
      expect(await seenAt()).toBeNull();
      const two = await claimUnlocks(u);
      const g2 = two.events.find((e) => e.kind === 'badge')!;
      expect(g2.display.grade).toBe(2);
      await markUnlocksSeen(u, [g2.id], two.claimToken!);
      expect(await seenAt()).not.toBeNull();
      // The strip's own read now skips it, as /badges/me/seen would have.
      expect((await badgesRepo.recentUnseen(u, 10)).filter((g) => g.badge_key === 'comeback')).toEqual([]);
    });

    it('a failed announcement write is repaired by the next feed read; history before the feed or the window is not', async () => {
      const u = await newUser();
      await pendingUnlockCount(u);
      const ball = await roadBall(40);
      failNextUnlockWriteForTests();
      expect(await earn(u, ball)).toBe(true);
      failNextUnlockWriteForTests();
      await upsert(u, 'perfect_match', 2);
      expect(await refs(u)).toEqual([]);
      // Grants long ago (before the feed's start, outside the window) are never announced by the repair.
      const old = await roadBall(41);
      await db.sql`INSERT INTO item_grant_receipts (user_id, product_id, source_ref, granted_at) VALUES (${u}, ${old}, 'road:s3', '2020-01-01')`;
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity, acquired_at) VALUES (${u}, ${old}, 1, '2020-01-01')`;
      // The count's repair runs at most once a minute per member; a claim always repairs.
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 0 });
      resetUnlockRepairForTests();
      expect(await pendingUnlockCount(u)).toEqual({ enabled: true, count: 3 });
      const grant = (await db.sql<Array<{ id: string }>>`SELECT id FROM badge_grants WHERE user_id = ${u} AND badge_key = 'perfect_match'`)[0]!.id;
      expect((await refs(u)).sort()).toEqual([`badge:perfect_match::g2`, `item:${ball}`, `title:perfectionist:grant:${grant}`].sort());
      // Idempotent: a second repair (the claim's) writes nothing more, and the repaired events play.
      const claim = await claimUnlocks(u);
      expect(await refs(u)).toHaveLength(3);
      expect(claim.events.map((e) => e.kind)).toEqual(['item', 'badge', 'title']);

      // The claim path repairs without waiting for the count's minute.
      failNextUnlockWriteForTests();
      await upsert(u, 'perfect_match', 3);
      expect((await claimUnlocks(u)).events.filter((e) => e.kind !== 'item').map((e) => e.ref)).toEqual(['perfect_match::g3']);
    });

    it("a finalized account deletion removes the account's events", async () => {
      const u = await newUser();
      await upsert(u, 'perfect_match', 1);
      await db.sql`UPDATE users SET is_deleted = true WHERE id = ${u}`;
      expect(await events(u)).toEqual([]);
    });
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL: a badges test clone with the unlock feed applied, e.g.
 *   BADGES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test_items
 * Perfect Ten from Tenable's online tables: fact → counter → grant → one unlock event per new grade (and the title at
 * Silver), once per different list; who earns nothing; shadow mode; flag off; what a settlement costs. Invented data.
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
const { recordRoomBadgeFacts } = await import('../../src/modules/badges/badges.facts.js');
const { setUnlocksEnabledForTests } = await import('../../src/modules/unlocks/unlocks.record.js');

const tag = randomUUID().slice(0, 8);
const newUser = async (opts: { ai?: boolean; guest?: boolean; partner?: boolean } = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_ai, ai_kind, is_guest, partner_slug, avatar_customization)
    VALUES (${id}, ${`pt-${id.slice(0, 8)}`}, ${opts.ai ?? false}, ${opts.ai ? 'persistent' : null}, ${opts.guest ?? false},
            ${opts.partner ? 'invented-partner' : null}, ${db.sql.json({ skin: 'skin_male_white' })})`;
  return id;
};

/** A completed Tenable online table (version 2) between these seats. */
const newMatch = async (seats: Array<{ userId: string; ai?: boolean; guest?: boolean }>, origin: 'queue' | null = 'queue') => {
  const id = randomUUID();
  const now = new Date();
  await db.sql`
    INSERT INTO room_matches (id, game, engine_version, status, state, result, origin, started_at, ended_at)
    VALUES (${id}, 'tenable', 2, 'completed', '{}'::jsonb, '{}'::jsonb, ${origin}, ${now}, ${now})`;
  for (const [seat, s] of seats.entries()) {
    await db.sql`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, is_guest, active) VALUES (${id}, ${s.userId}, ${seat}, ${seat}, true, ${s.guest ?? false}, false)`;
  }
  return { id, seats: seats.map((s, seat) => ({ user_id: s.userId, seat, admitted: true, is_guest: s.guest ?? false, is_ai: s.ai ?? false })) };
};

type Facts = Parameters<typeof recordRoomBadgeFacts>[3];
const perfectTen = (seat: number, lists: string[]): Facts => [{ seat, perfect: false, comeback: false, specialist: [], perfectTen: lists.map((l) => `${tag}-${l}`) }];

/** Counts every statement the writer sends (the transaction and each savepoint inside it). */
function counting(tx: unknown, counter: { n: number }): never {
  const wrap = (q: object): object => new Proxy(q, {
    apply(target, self, args) {
      counter.n += 1;
      return Reflect.apply(target as never, self, args);
    },
    get(target, key, receiver) {
      if (key === 'savepoint') return (fn: (sp: unknown) => Promise<unknown>) => (target as { savepoint: typeof fn & ((f: typeof fn) => Promise<unknown>) }).savepoint((sp: unknown) => fn(wrap(sp as object)));
      return Reflect.get(target, key, receiver);
    },
  });
  return wrap(tx as object) as never;
}

const record = (m: Awaited<ReturnType<typeof newMatch>>, f: Facts, counter?: { n: number }) =>
  db.sql.begin((tx) => recordRoomBadgeFacts(counter ? counting(tx, counter) : (tx as never), m.id, m.seats, f));
const grant = async (userId: string) =>
  (await db.sql<Array<{ id: string; grade: number }>>`SELECT id, grade FROM badge_grants WHERE user_id = ${userId} AND badge_key = 'perfect_ten'`)[0] ?? null;
const honours = async (userId: string) =>
  (await db.sql<Array<{ kind: string; ref: string }>>`SELECT kind, ref FROM unlock_events WHERE user_id = ${userId} AND kind <> 'item' ORDER BY created_at, id`).map((e) => `${e.kind}:${e.ref.replace(/grant:.*/, 'grant')}`);
const receipt = async (matchId: string) => (await db.sql`SELECT 1 FROM badge_match_receipts WHERE match_id = ${matchId}`).length === 1;

describe.skipIf(!url)('Perfect Ten facts on real Postgres', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await db.sql`INSERT INTO seasons (number, status, starts_at) SELECT 3, 'open', now() WHERE NOT EXISTS (SELECT 1 FROM seasons WHERE status = 'open')`;
  });
  beforeEach(() => {
    setBadgesModeForTests('on');
    setUnlocksEnabledForTests(true);
    config.SEASON3_ITEMS_ENABLED = true;
  });
  afterAll(async () => {
    setBadgesModeForTests(null);
    setUnlocksEnabledForTests(null);
    config.SEASON3_ITEMS_ENABLED = false;
    await db.sql.end({ timeout: 5 });
  });

  it('a list found alone grants Bronze with one unlock event; the same list again counts nothing; five different lists reach Silver and its title', async () => {
    const [a, bot] = [await newUser(), await newUser({ ai: true })];
    const first = await record(await newMatch([{ userId: a }, { userId: bot, ai: true }]), perfectTen(0, ['l1']));
    expect(first?.map((c) => [c.badgeKey, c.grade, c.isNew])).toContainEqual(['perfect_ten', 1, true]);
    expect((await grant(a))?.grade).toBe(1);
    expect(await honours(a)).toEqual(['badge:perfect_ten::g1']);

    const m = await newMatch([{ userId: a }, { userId: bot, ai: true }]);
    expect(await record(m, perfectTen(0, ['l1']))).toEqual([]);
    expect(await record(m, perfectTen(0, ['l2']))).toEqual([]);
    const [counter] = await db.sql<Array<{ count: number }>>`SELECT count FROM badge_counters WHERE user_id = ${a} AND badge_key = 'perfect_ten'`;
    expect(counter!.count).toBe(1);

    // Two lists in one match count twice; then two more matches.
    await record(await newMatch([{ userId: a }, { userId: bot, ai: true }]), perfectTen(0, ['l2', 'l3']));
    await record(await newMatch([{ userId: a }, { userId: bot, ai: true }]), perfectTen(0, ['l4']));
    expect((await grant(a))?.grade).toBe(1);
    await record(await newMatch([{ userId: a }, { userId: bot, ai: true }]), perfectTen(0, ['l5']));
    expect((await grant(a))?.grade).toBe(2);
    expect(await honours(a)).toEqual(['badge:perfect_ten::g1', 'badge:perfect_ten::g2', 'title:perfect_ten:grant']);
    const facts = await db.sql<Array<{ source_ref: string }>>`SELECT source_ref FROM badge_facts WHERE user_id = ${a} AND badge_key = 'perfect_ten' ORDER BY source_ref`;
    expect(facts.map((f) => f.source_ref)).toEqual(['l1', 'l2', 'l3', 'l4', 'l5'].map((l) => `tenable_list:${tag}-${l}`));
  });

  it('bots, guests, partner accounts and friend rooms earn nothing', async () => {
    const [bot, guest, partner, a, b] = [await newUser({ ai: true }), await newUser({ guest: true }), await newUser({ partner: true }), await newUser(), await newUser()];
    await record(await newMatch([{ userId: guest, guest: true }, { userId: bot, ai: true }]), [...perfectTen(0, ['g']), ...perfectTen(1, ['g'])]);
    await record(await newMatch([{ userId: partner }, { userId: bot, ai: true }]), perfectTen(0, ['p']));
    await record(await newMatch([{ userId: a }, { userId: b }], null), perfectTen(0, ['f']));
    for (const u of [bot, guest, partner, a]) expect(await grant(u)).toBeNull();
  });

  it('shadow mode writes the grant and no unlock event; flag off writes nothing at all', async () => {
    const [a, b, bot] = [await newUser(), await newUser(), await newUser({ ai: true })];
    setBadgesModeForTests('shadow');
    await record(await newMatch([{ userId: a }, { userId: bot, ai: true }]), perfectTen(0, ['s1']));
    expect((await grant(a))?.grade).toBe(1);
    expect(await honours(a)).toEqual([]);

    setBadgesModeForTests('off');
    const off = await newMatch([{ userId: b }, { userId: bot, ai: true }]);
    const counter = { n: 0 };
    expect(await record(off, perfectTen(0, ['o1']), counter)).toEqual([]);
    expect(counter.n).toBe(0);
    expect(await receipt(off.id)).toBe(false);
    expect(await grant(b)).toBeNull();
  });

  it('a settlement with nothing to credit costs one write (the receipt); evidence-less matches the same', async () => {
    const [a, bot] = [await newUser(), await newUser({ ai: true })];
    for (const facts of [[], null] as Facts[]) {
      const m = await newMatch([{ userId: a }, { userId: bot, ai: true }]);
      const counter = { n: 0 };
      expect(await record(m, facts, counter)).toEqual([]);
      expect(counter.n).toBe(1);
      expect(await receipt(m.id)).toBe(true);
    }
  });

  it('a failing fact write never breaks the settlement: logged, no receipt (the sweep retries), the transaction goes on', async () => {
    const [a, bot] = [await newUser(), await newUser({ ai: true })];
    const m = await newMatch([{ userId: a }, { userId: bot, ai: true }]);
    const after = await db.sql.begin(async (tx) => {
      // A NUL byte is not storable in text: the fact insert fails inside the savepoint.
      const out = await recordRoomBadgeFacts(tx as never, m.id, m.seats, [{ seat: 0, perfect: false, comeback: false, specialist: [], perfectTen: ['bad\u0000list'] }]);
      const [row] = await (tx as unknown as typeof db.sql)<Array<{ ok: number }>>`SELECT 1 AS ok`;
      return { out, ok: row!.ok };
    });
    expect(after).toEqual({ out: null, ok: 1 });
    expect(await receipt(m.id)).toBe(false);
    expect(await grant(a)).toBeNull();
  });
});

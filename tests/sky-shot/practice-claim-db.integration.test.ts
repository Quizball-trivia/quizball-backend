import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a local clone with every migration applied), the same switch as the rewards tests:
 *   REWARDS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_rewards_test
 * A visitor's practice Longshot becoming a new account's first streak day: once, for a new account only, never the
 * score, and nothing paid twice when the member then plays the day. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const rewards = await import('../../src/modules/rewards/rewards.service.js');
const { claimPracticeLongshot } = await import('../../src/modules/sky-shot/sky-shot.claim.js');

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

const newMember = async (opts: { createdHoursAgo?: number; guest?: boolean } = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_guest, coins, created_at)
    VALUES (${id}, ${`pc-${id.slice(0, 8)}`}, ${opts.guest ?? false}, 0, now() - make_interval(hours => ${opts.createdHoursAgo ?? 0}))`;
  return id;
};
/** A practice session and the hash its token is known by. */
const newSession = async () => {
  const token = randomBytes(32).toString('hex');
  const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO guest_sessions (token_hash, locale) VALUES (${hashOf(token)}, 'en') RETURNING id`;
  return { id: row!.id, hash: hashOf(token) };
};
const kicks = (points: number[]) => points.map((pts) => ({ aid: pts > 0 ? 'a' : null, tier: pts > 0 ? 1 : null, pts, left: 0 }));
/** A practice run of a live day, finished `hoursAgo` (its day closes `closesInHours` from now). */
const practiceRun = async (guestId: string, opts: { hoursAgo?: number; closesInHours?: number; points?: number[]; done?: boolean; day?: string } = {}) => {
  const done = opts.done ?? true;
  const res = kicks(opts.points ?? [10, 20, 30, 0, 50, 60, 70]);
  const [row] = await db.sql<Array<{ id: string }>>`
    INSERT INTO sky_shot_runs (guest_id, day, ranked, content_version, state, done, score, speed, completed_at, closes_at, created_at)
    VALUES (${guestId}, ${opts.day ?? '2026-06-01'}, false, 1, ${db.sql.json({ v: 2, res, done } as never)}, ${done},
            ${done ? res.reduce((sum, kick) => sum + kick.pts, 0) : null}, ${done ? 0 : null},
            ${done ? db.sql`now() - make_interval(secs => ${(opts.hoursAgo ?? 0) * 3600}) - interval '1 minute'` : null},
            now() + make_interval(secs => ${(opts.closesInHours ?? 6) * 3600}),
            now() - make_interval(secs => ${(opts.hoursAgo ?? 0) * 3600}) - interval '4 minutes')
    RETURNING id`;
  return row!.id;
};
const coinsOf = async (id: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins);
const streakDays = async (id: string) => db.sql<Array<{ finish_source: string; finish_ref: string }>>`SELECT finish_source, finish_ref FROM streak_days WHERE user_id = ${id}`;
const finishes = async (id: string) => db.sql<Array<{ source: string; ref: string; outcome: string; good: boolean }>>`SELECT source, ref, outcome, good FROM reward_finishes WHERE user_id = ${id}`;

describe.skipIf(!url)('A practice Longshot starts a new account’s streak', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(() => rewards.setRewardsEnabledForTests(true));

  it('counts the practice run as the new account’s Longshot of that day, once', async () => {
    const member = await newMember();
    const session = await newSession();
    const run = await practiceRun(session.id);
    expect(await claimPracticeLongshot(member, session.hash)).toBe(run);
    expect(await finishes(member)).toEqual([{ source: 'sky_shot', ref: run, outcome: 'counted', good: false }]);
    expect(await streakDays(member)).toEqual([{ finish_source: 'sky_shot', finish_ref: run }]);
    const [day] = await db.sql<Array<{ number: number }>>`SELECT number FROM reward_matchdays WHERE user_id = ${member}`;
    expect(day?.number).toBe(1);
    // The run itself is untouched: still the guest's, still off the board.
    const [row] = await db.sql<Array<{ user_id: string | null; ranked: boolean }>>`SELECT user_id, ranked FROM sky_shot_runs WHERE id = ${run}`;
    expect(row).toEqual({ user_id: null, ranked: false });

    // A second ask changes nothing, and the member's own run of the day pays nothing the claim already paid.
    const paid = await coinsOf(member);
    expect(await claimPracticeLongshot(member, session.hash)).toBeNull();
    const again = await rewards.recordFinish({ userId: member, source: 'sky_shot', ref: randomUUID(), game: 'sky_shot', kind: 'daily', minPlayMs: 0, finishedAt: new Date(), good: true, played: true });
    expect(again?.coins).toBe(0);
    expect(await coinsOf(member)).toBe(paid);
    expect(await streakDays(member)).toHaveLength(1);
  });

  it('a perfect practice run counts as played, never as a good result (it could have been replayed)', async () => {
    const member = await newMember();
    const session = await newSession();
    await practiceRun(session.id, { points: [10, 20, 30, 40, 50, 60, 70] });
    expect(await claimPracticeLongshot(member, session.hash)).not.toBeNull();
    expect((await finishes(member))[0]).toMatchObject({ outcome: 'counted', good: false });
  });

  it('a database failure is an error, not a "nothing to add"', async () => {
    const member = await newMember();
    const session = await newSession();
    await practiceRun(session.id);
    // Somebody else holds the account row for longer than the claim will wait for it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM users WHERE id = ${member} FOR UPDATE`;
      locked();
      await held;
    });
    await isLocked;
    await expect(claimPracticeLongshot(member, session.hash)).rejects.toThrow(/lock timeout/);
    release();
    await holder;
    // Nothing was written, so the same ask succeeds afterwards.
    expect(await finishes(member)).toHaveLength(0);
    expect(await claimPracticeLongshot(member, session.hash)).not.toBeNull();
  });

  it('one practice run goes to one account only', async () => {
    const session = await newSession();
    await practiceRun(session.id);
    const [first, second] = [await newMember(), await newMember()];
    const results = await Promise.all([claimPracticeLongshot(first, session.hash), claimPracticeLongshot(second, session.hash)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await streakDays(first)).length + (await streakDays(second)).length).toBe(1);
  });

  it('only for a new account without a Longshot of its own', async () => {
    const session = await newSession();
    await practiceRun(session.id);
    const old = await newMember({ createdHoursAgo: 30 });
    expect(await claimPracticeLongshot(old, session.hash)).toBeNull();
    const guest = await newMember({ guest: true });
    expect(await claimPracticeLongshot(guest, session.hash)).toBeNull();
    const played = await newMember();
    await rewards.recordFinish({ userId: played, source: 'sky_shot', ref: randomUUID(), game: 'sky_shot', kind: 'daily', minPlayMs: 0, finishedAt: new Date(), good: false, played: true });
    expect(await claimPracticeLongshot(played, session.hash)).toBeNull();
    expect(await streakDays(old)).toHaveLength(0);
    // The run is still there for the account it belongs with.
    expect(await claimPracticeLongshot(await newMember(), session.hash)).not.toBeNull();
  });

  it('one account takes one run, and only a run played before the account existed', async () => {
    const [first, second] = [await newSession(), await newSession()];
    const older = await practiceRun(first.id, { hoursAgo: 3, day: '2026-05-31' });
    const newer = await practiceRun(second.id, { hoursAgo: 1 });
    const member = await newMember();
    expect(await claimPracticeLongshot(member, second.hash)).toBe(newer);
    // The other session's run stays where it is: the account has its Longshot.
    expect(await claimPracticeLongshot(member, first.hash)).toBeNull();
    expect((await finishes(member)).map((f) => f.ref)).toEqual([newer]);
    expect(older).not.toBe(newer);

    // A run played after the account was made (signed out in that tab) is not the visitor's first play.
    const early = await newMember({ createdHoursAgo: 5 });
    const late = await newSession();
    await practiceRun(late.id, { hoursAgo: 1 });
    expect(await claimPracticeLongshot(early, late.hash)).toBeNull();
    expect(await finishes(early)).toHaveLength(0);
  });

  it('only a finished run of a day that was live, played within the last day', async () => {
    const cases: Array<Parameters<typeof practiceRun>[1]> = [
      { done: false },
      { points: [10, 20, 30] },
      { hoursAgo: 30 },
      // An archive day: it had closed before the run was finished (long before, and only just).
      { hoursAgo: 2, closesInHours: -5 },
      { hoursAgo: 1, closesInHours: -1.05 },
    ];
    for (const opts of cases) {
      const session = await newSession();
      await practiceRun(session.id, opts);
      const member = await newMember();
      expect(await claimPracticeLongshot(member, session.hash), JSON.stringify(opts)).toBeNull();
      expect(await finishes(member)).toHaveLength(0);
    }
  });

  it('an unknown session, or rewards switched off, is a plain no', async () => {
    const member = await newMember();
    expect(await claimPracticeLongshot(member, hashOf(randomBytes(32).toString('hex')))).toBeNull();
    const session = await newSession();
    await practiceRun(session.id);
    rewards.setRewardsEnabledForTests(false);
    expect(await claimPracticeLongshot(member, session.hash)).toBeNull();
    expect(await finishes(member)).toHaveLength(0);
  });
});

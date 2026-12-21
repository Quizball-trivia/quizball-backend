import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL: a dedicated schema clone (it opens and closes seasons, so it must not be shared with suites
 * that need "the" open season), with 20261201100020 (season frames) and 20261205170000…170020 applied, e.g.
 *   SEASON_CLOSE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_season_close_test
 * The season-close job: who is paid (placed human peaks only), what (stamp, season_tier grant + frame per game, coins
 * by the best peak), and that it is idempotent, resumable, read-only in a dry run and refused with its switches off.
 * Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.SEASON_CLOSE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.SEASON_CLOSE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_season_close_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local season-close test database required');

const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
const { setUnlocksEnabledForTests } = await import('../../src/modules/unlocks/unlocks.record.js');
const { SeasonCloseRefused, runSeasonClose } = await import('../../src/modules/season-close/season-close.service.js');
const gridRank = await import('../../src/modules/football-grid/football-grid.rank.js');
const { rankSettleService } = await import('../../src/modules/rank/rank.settle.js');
const { claimGuestRankTx } = await import('../../src/modules/rank/rank.claim.js');
const { guestTokenHash, linkGuestInTx } = await import('../../src/modules/guest/guest-journey.repo.js');

const TIERS = ['academy', 'youth_prospect', 'reserve', 'bench', 'rotation', 'starting11', 'key_player', 'captain', 'world_class', 'legend', 'goat'];

interface UserOpts { ai?: boolean; guest?: boolean; seed?: boolean; banned?: boolean; deleted?: boolean; pendingDeletion?: boolean; partner?: boolean; coins?: number; debtMinor?: number }
const newUser = async (o: UserOpts = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_ai, ai_kind, is_guest, is_seed, is_banned, is_deleted, deleted_at, pending_deletion_at, partner_slug, coins)
    VALUES (${id}, ${`sc-${id.slice(0, 8)}`}, ${o.ai ?? false}, ${o.ai ? 'persistent' : null}, ${o.guest ?? false}, ${o.seed ?? false}, ${o.banned ?? false},
            ${o.deleted ?? false}, ${o.deleted ? new Date() : null}, ${o.pendingDeletion ? new Date() : null}, ${o.partner ? 'freecroco' : null}, ${o.coins ?? 0})`;
  // The debt column's trigger only fires on a coin change: set it directly, as a reversal does.
  if (o.debtMinor) await db.sql`UPDATE users SET coin_debt_minor = ${o.debtMinor} WHERE id = ${id}`;
  return id;
};
const newSeason = async (status: 'open' | 'closed' = 'closed') => {
  const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT COALESCE(max(number), 100)::int + 1 AS n FROM seasons`;
  const [row] = await db.sql<Array<{ id: number; number: number }>>`
    INSERT INTO seasons (number, status, starts_at, ends_at) VALUES (${n}, ${status}, now() - interval '60 days', ${status === 'closed' ? new Date() : null}) RETURNING id, number`;
  return row!;
};
const rate = (userId: string, game: string, seasonId: number, r: { rp: number; peak: number; placement?: number; kind?: 'user' | 'guest' | 'bot' }) => db.sql`
  INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games, wins, draws, losses, peak_rp)
  VALUES (${r.kind ?? 'user'}, ${userId}, ${game}, ${seasonId}, 1000, ${r.rp}, ${r.placement ?? 3}, 10, 6, 0, 4, ${r.peak})`;
const placed = async (season: { id: number }, game: string, peak: number, rp = peak, o: UserOpts = {}) => {
  const u = await newUser(o);
  await rate(u, game, season.id, { rp, peak });
  return u;
};
const close = (season: { number: number }, extra: Partial<Parameters<typeof runSeasonClose>[0]> = {}) =>
  runSeasonClose({ seasonNumber: season.number, apply: true, waitMs: 0, pollMs: 1, settle: async () => undefined, ...extra });
const receipts = (season: { id: number }, u: string) => db.sql<Array<{ reward_key: string; kind: string; ref: string | null; coins: number; wallet_delta_minor: string; debt_repaid_minor: string; detail: Record<string, unknown> }>>`
  SELECT reward_key, kind, ref, coins, wallet_delta_minor, debt_repaid_minor, detail FROM season_close_receipts WHERE season_id = ${season.id} AND user_id = ${u} ORDER BY reward_key`;
const grants = (u: string) => db.sql<Array<{ id: string; scope_key: string; grade: number }>>`
  SELECT id, scope_key, grade FROM badge_grants WHERE user_id = ${u} AND badge_key = 'season_tier' ORDER BY scope_key`;
const frames = (u: string) => db.sql<Array<{ slug: string; quantity: number }>>`
  SELECT p.slug, ui.quantity FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${u} AND p.slug LIKE 'avatar\\_frame\\_season\\_%' ORDER BY p.slug`;
const coinsOf = async (u: string) => (await db.sql<Array<{ coins: number; debt: string }>>`SELECT coins, coin_debt_minor AS debt FROM users WHERE id = ${u}`)[0]!;
/** Rows in every table a close writes, and the coins of all users: equal before and after = nothing written. */
const footprint = async () => (await db.sql<Array<{ f: string }>>`
  SELECT concat_ws(',', (SELECT count(*) FROM badge_grants), (SELECT count(*) FROM badge_grade_history), (SELECT count(*) FROM item_grant_receipts),
    (SELECT count(*) FROM user_inventory), (SELECT count(*) FROM unlock_events), (SELECT count(*) FROM store_transaction_logs),
    (SELECT count(*) FROM store_coin_debts), (SELECT COALESCE(sum(coins), 0) FROM users), (SELECT count(*) FROM season_close_runs),
    (SELECT count(*) FROM season_close_placements), (SELECT count(*) FROM season_close_receipts),
    (SELECT string_agg(id || status, ',' ORDER BY id) FROM seasons)) AS f`)[0]!.f;

describe.skipIf(!url)('Season close on real Postgres', { timeout: 60_000 }, () => {
  const savedGames = [...config.SEASON3_RANKED_GAMES];
  beforeAll(async () => {
    // The season frames earn by season_tier (20261202100010 §3, which needs the full catalogue: applied here alone).
    await db.sql`
      UPDATE store_products SET metadata = metadata || jsonb_build_object('acquire', 'earn', 'rarity', CASE WHEN k.n >= 9 THEN 'legendary' WHEN k.n >= 5 THEN 'epic' ELSE 'rare' END,
        'earn', jsonb_build_object('source', 'season_tier', 'tier', k.tier, 'store', false))
      FROM unnest(${TIERS}::text[]) WITH ORDINALITY AS k(tier, n) WHERE store_products.slug = 'avatar_frame_season_' || k.tier`;
    await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE status = 'open'`;
  });
  beforeEach(() => {
    config.SEASON3_RANKED_GAMES = ['tenable', 'darts501'];
    config.SEASON3_REWARDS_ENABLED = true;
    config.SEASON3_ITEMS_ENABLED = true;
    setBadgesModeForTests('on');
    setUnlocksEnabledForTests(true);
    resetEarnCachesForTests();
  });
  afterAll(async () => {
    config.SEASON3_RANKED_GAMES = savedGames;
    config.SEASON3_REWARDS_ENABLED = false;
    config.SEASON3_ITEMS_ENABLED = false;
    setBadgesModeForTests(null);
    setUnlocksEnabledForTests(null);
    await db.sql.end({ timeout: 5 });
  });

  it('refuses with any switch off and writes nothing', async () => {
    const season = await newSeason();
    await placed(season, 'tenable', 1150);
    const before = await footprint();
    const offs: Array<() => void> = [
      () => { config.SEASON3_RANKED_GAMES = []; },
      () => { config.SEASON3_REWARDS_ENABLED = false; },
      () => { config.SEASON3_ITEMS_ENABLED = false; },
      () => setBadgesModeForTests('off'),
    ];
    for (const off of offs) {
      config.SEASON3_RANKED_GAMES = ['tenable'];
      config.SEASON3_REWARDS_ENABLED = true;
      config.SEASON3_ITEMS_ENABLED = true;
      setBadgesModeForTests('on');
      off();
      await expect(close(season)).rejects.toMatchObject({ code: 'flags_off' });
      await expect(runSeasonClose({ seasonNumber: season.number, apply: false })).rejects.toBeInstanceOf(SeasonCloseRefused);
    }
    expect(await footprint()).toBe(before);
  });

  it('dry run reports what it would grant and writes nothing, for a closed season and an open one named with endNow', async () => {
    const season = await newSeason();
    await placed(season, 'tenable', 1950, 1750);
    await placed(season, 'darts501', 1025);
    const before = await footprint();
    const report = await runSeasonClose({ seasonNumber: season.number, apply: false });
    expect(report).toMatchObject({ mode: 'dry_run', preview: true, placements: 2, accounts: 2, rewards: { recipients: 2, stamps: 2, tierGrants: 2, frames: { newlyOwned: 2, alreadyOwned: 0 }, coins: { total: 5_500 } } });
    expect(report.byTier.GOAT).toEqual({ placements: 1, best: 1 });
    expect(report.byTier.Bench).toEqual({ placements: 1, best: 1 });
    expect(report.rewards.coins.byBand).toEqual({ top: { accounts: 1, coins: 5_000 }, placed: { accounts: 1, coins: 500 } });

    const open = await newSeason('open');
    await placed(open, 'tenable', 1200);
    const before2 = await footprint();
    await expect(runSeasonClose({ seasonNumber: open.number, apply: false })).rejects.toMatchObject({ code: 'season_open' });
    const preview = await runSeasonClose({ seasonNumber: open.number, apply: false, endNow: true });
    expect(preview).toMatchObject({ preview: true, season: { status: 'open' }, accounts: 1 });
    expect(await footprint()).toBe(before2);
    await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${open.id}`;
    expect(before).not.toBe('');
  });

  it('an open season is closed only with endNow, then drained, frozen and paid', async () => {
    const season = await newSeason('open');
    const u = await placed(season, 'tenable', 1200);
    await expect(close(season)).rejects.toMatchObject({ code: 'season_open' });
    expect((await db.sql`SELECT status FROM seasons WHERE id = ${season.id}`)[0]!.status).toBe('open');
    const report = await close(season, { endNow: true });
    expect(report).toMatchObject({ season: { closedNow: true, status: 'closed' }, completed: true, rewards: { recipients: 1 } });
    const [row] = await db.sql<Array<{ status: string; ended: boolean }>>`SELECT status, ends_at IS NOT NULL AS ended FROM seasons WHERE id = ${season.id}`;
    expect(row).toEqual({ status: 'closed', ended: true });
    expect((await grants(u)).map((g) => [g.scope_key, g.grade])).toEqual([[`S${season.number}:tenable`, 6]]);
  });

  it('GOAT: grade 11 stamp, the GOAT frame (one unlock event), the top coins band', async () => {
    const season = await newSeason();
    const u = await placed(season, 'tenable', 1950, 1750);
    const report = await close(season);
    expect(report.byTier.GOAT).toEqual({ placements: 1, best: 1 });
    const [g] = await grants(u);
    expect(g).toMatchObject({ scope_key: `S${season.number}:tenable`, grade: 11 });
    expect(await frames(u)).toEqual([{ slug: 'avatar_frame_season_goat', quantity: 1 }]);
    const [itemReceipt] = await db.sql<Array<{ source_ref: string }>>`
      SELECT r.source_ref FROM item_grant_receipts r JOIN store_products p ON p.id = r.product_id WHERE r.user_id = ${u} AND p.slug = 'avatar_frame_season_goat'`;
    expect(itemReceipt!.source_ref).toBe(`grant:${g!.id}`);
    expect((await db.sql`SELECT kind FROM unlock_events WHERE user_id = ${u}`).map((r) => r.kind)).toEqual(['item']);
    expect((await coinsOf(u)).coins).toBe(5_000);
    const r = await receipts(season, u);
    expect(r.map((x) => x.reward_key)).toEqual(['coins', 'item:tenable', 'stamp', 'tier:tenable']);
    expect(r.find((x) => x.kind === 'stamp')!.detail).toMatchObject({ game: 'tenable', grade: 11, tier: 'GOAT', peakRp: 1950, finalRp: 1750 });
  });

  it('pays by the season peak, not the final RP; several games: a stamp + frame each, coins once by the best', async () => {
    const season = await newSeason();
    const u = await newUser();
    await rate(u, 'tenable', season.id, { rp: 1050, peak: 1430 }); // final Bench, peak Captain (8)
    await rate(u, 'darts501', season.id, { rp: 1110, peak: 1115 }); // Rotation (5)
    await close(season);
    expect((await grants(u)).map((g) => [g.scope_key, g.grade])).toEqual([[`S${season.number}:darts501`, 5], [`S${season.number}:tenable`, 8]]);
    expect((await frames(u)).map((f) => f.slug)).toEqual(['avatar_frame_season_captain', 'avatar_frame_season_rotation']);
    expect((await coinsOf(u)).coins).toBe(2_000);
    const stamp = (await receipts(season, u)).find((x) => x.reward_key === 'stamp')!;
    expect(stamp.detail).toMatchObject({ game: 'tenable', grade: 8, finalRp: 1050 });
  });

  it('pays nobody unplaced, and no bot, guest, seed, partner, banned or deleted account', async () => {
    const season = await newSeason();
    const unplaced = await newUser();
    await rate(unplaced, 'tenable', season.id, { rp: 0, peak: 0, placement: 2 });
    const bot = await newUser({ ai: true });
    await rate(bot, 'tenable', season.id, { rp: 2000, peak: 2000, kind: 'bot' });
    const aiAsUser = await placed(season, 'tenable', 2000, 2000, { ai: true });
    const guest = await newUser({ guest: true });
    await rate(guest, 'tenable', season.id, { rp: 2000, peak: 2000, kind: 'guest' });
    const others = await Promise.all([{ seed: true }, { partner: true }, { banned: true }, { deleted: true }, { pendingDeletion: true }].map((o) => placed(season, 'tenable', 2000, 2000, o)));
    const offGame = await newUser();
    await rate(offGame, 'not_a_ranked_game', season.id, { rp: 2000, peak: 2000 });
    const member = await placed(season, 'tenable', 850);
    const report = await close(season);
    expect(report).toMatchObject({ placements: 1, accounts: 1, rewards: { recipients: 1 } });
    for (const u of [unplaced, bot, aiAsUser, guest, ...others, offGame]) {
      expect(await receipts(season, u)).toEqual([]);
      expect(await grants(u)).toEqual([]);
      expect((await coinsOf(u)).coins).toBe(0);
    }
    expect((await coinsOf(member)).coins).toBe(500);
  });

  it('refuses to snapshot while an admitted match has no settled result; drains once it settles', async () => {
    const season = await newSeason();
    const u = await placed(season, 'tenable', 1150);
    const matchId = randomUUID();
    await db.sql`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
      VALUES ('zone', ${matchId}, 'tenable', ${season.id}, 'test', 1, '[]'::jsonb, ARRAY[${u}]::uuid[])`;
    const settle = vi.fn(async () => undefined);
    await expect(close(season, { settle })).rejects.toMatchObject({ code: 'not_drained' });
    expect(settle).toHaveBeenCalled();
    expect((await db.sql`SELECT 1 FROM season_close_runs WHERE season_id = ${season.id}`).length).toBe(0);
    await db.sql`INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome) VALUES ('zone', ${matchId}, 'tenable', ARRAY[${u}]::uuid[], '{"kind":"result"}'::jsonb)`;
    await expect(close(season)).rejects.toMatchObject({ code: 'not_drained' });
    // The reconciler settles it while the job waits.
    const report = await close(season, { waitMs: 5_000, settle: async () => db.sql`UPDATE rated_outcomes SET settled_at = now() WHERE match_id = ${matchId}` });
    expect(report).toMatchObject({ completed: true, rewards: { recipients: 1 } });
  });

  it('an interrupted close resumes where it stopped; a rerun writes nothing', async () => {
    const season = await newSeason();
    const users = [];
    for (let i = 0; i < 4; i++) users.push(await placed(season, 'tenable', 1200 + i * 300));
    await expect(close(season, { failAfter: 2 })).rejects.toThrow('interrupted');
    const paid = await db.sql<Array<{ user_id: string; n: number }>>`
      SELECT user_id, count(*)::int AS n FROM season_close_receipts WHERE season_id = ${season.id} GROUP BY user_id`;
    expect(paid.map((p) => p.n)).toEqual([4, 4]);
    // The recipient that failed mid-way kept nothing (its grant rolled back with it).
    const failed = users.filter((u) => !paid.some((p) => p.user_id === u));
    expect(failed).toHaveLength(2);
    for (const u of failed) expect(await grants(u)).toEqual([]);
    const [{ completed }] = await db.sql<Array<{ completed: boolean }>>`SELECT completed_at IS NOT NULL AS completed FROM season_close_runs WHERE season_id = ${season.id}`;
    expect(completed).toBe(false);

    const resumed = await close(season);
    expect(resumed).toMatchObject({ completed: true, remaining: 0, rewards: { recipients: 2, stamps: 2, tierGrants: 2 } });
    expect((await db.sql`SELECT 1 FROM season_close_receipts WHERE season_id = ${season.id}`).length).toBe(16);

    const before = await footprint();
    const rerun = await close(season);
    expect(rerun).toMatchObject({ completed: true, rewards: { recipients: 0, stamps: 0, tierGrants: 0, frames: { newlyOwned: 0, alreadyOwned: 0 }, coins: { total: 0 } } });
    expect(await footprint()).toBe(before);
    const dry = await runSeasonClose({ seasonNumber: season.number, apply: false });
    expect(dry).toMatchObject({ preview: false, completed: true, rewards: { recipients: 0 } });
  });

  it('a later rating change does not move a frozen snapshot; limit stops a run early', async () => {
    const season = await newSeason();
    const a = await placed(season, 'tenable', 1150);
    const b = await placed(season, 'tenable', 1150);
    const first = await close(season, { limit: 1 });
    expect(first).toMatchObject({ completed: false, remaining: 1, rewards: { recipients: 1 } });
    await db.sql`UPDATE game_ratings SET peak_rp = 2500 WHERE season_id = ${season.id}`;
    await close(season);
    expect([...(await grants(a)), ...(await grants(b))].map((g) => g.grade)).toEqual([5, 5]);
  });

  it('coin debt takes its share first; the receipt and the log show the real wallet movement', async () => {
    const season = await newSeason();
    const u = await placed(season, 'tenable', 1430, 1430, { coins: 100, debtMinor: 150_000 }); // Captain: 2,000
    await close(season);
    expect(await coinsOf(u)).toEqual({ coins: 600, debt: '0' });
    const coins = (await receipts(season, u)).find((x) => x.kind === 'coins')!;
    expect({ coins: coins.coins, wallet: Number(coins.wallet_delta_minor), debt: Number(coins.debt_repaid_minor) }).toEqual({ coins: 2_000, wallet: 50_000, debt: 150_000 });
    const [log] = await db.sql<Array<{ coins_delta: number; coins_delta_minor: string; reason: string; metadata: Record<string, unknown> }>>`
      SELECT coins_delta, coins_delta_minor, reason, CASE WHEN jsonb_typeof(metadata) = 'string' THEN (metadata #>> '{}')::jsonb ELSE metadata END AS metadata
      FROM store_transaction_logs WHERE user_id = ${u}`;
    expect(log).toMatchObject({ coins_delta: 500, coins_delta_minor: '50000', reason: 'season_close_reward', metadata: { awarded: 2_000, coinsToDebt: 1_500, band: 'third' } });
    expect((await db.sql`SELECT amount_minor FROM store_coin_debts WHERE user_id = ${u} AND reason = 'repaid'`).map((r) => Number(r.amount_minor))).toEqual([-150_000]);
  });

  it('a frame already owned keeps its earn receipt but adds nothing and announces nothing', async () => {
    const season = await newSeason();
    const owner = await placed(season, 'tenable', 1430);
    const fresh = await placed(season, 'tenable', 1430);
    const [captain] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'avatar_frame_season_captain'`;
    await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${owner}, ${captain!.id}, 1)`;
    const report = await close(season);
    expect(report.rewards.frames).toEqual({ newlyOwned: 1, alreadyOwned: 1 });
    expect(await frames(owner)).toEqual([{ slug: 'avatar_frame_season_captain', quantity: 1 }]);
    expect((await db.sql`SELECT source_ref FROM item_grant_receipts WHERE user_id = ${owner} AND product_id = ${captain!.id}`).length).toBe(1);
    expect(await db.sql`SELECT kind FROM unlock_events WHERE user_id = ${owner}`).toEqual([]);
    expect((await db.sql`SELECT kind FROM unlock_events WHERE user_id = ${fresh}`).map((r) => r.kind)).toEqual(['item']);
    expect((await receipts(season, owner)).find((x) => x.kind === 'item')!.detail).toMatchObject({ slug: 'avatar_frame_season_captain', alreadyOwned: true });
  });

  it('badges in shadow: everything is granted, nothing is announced', async () => {
    setBadgesModeForTests('shadow');
    const season = await newSeason();
    const u = await placed(season, 'darts501', 1575);
    await close(season);
    expect((await grants(u)).map((g) => g.grade)).toEqual([9]);
    expect((await frames(u)).map((f) => f.slug)).toEqual(['avatar_frame_season_world_class']);
    expect(await db.sql`SELECT 1 FROM unlock_events WHERE user_id = ${u}`).toEqual([]);
  });

  /* ── live matches across the close (Tic Tac Toe pins its season at the series start) ── */

  const RELEASE = '00000000-0000-4000-8000-00000c105e01';
  const BOARD = '00000000-0000-4000-8000-00000c105e02';
  const gridContent = async () => {
    await db.sql`
      INSERT INTO football_grid_content_releases (id, version, status, relationship_snapshot, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at)
      VALUES (${RELEASE}, 970001, 'published', '{}', 1, 1, ${'c'.repeat(64)}, 'season-close-test', now(), now()) ON CONFLICT (id) DO NOTHING`;
    await db.sql`
      INSERT INTO football_grid_criteria (id, release_id, criterion_key, family, subtype, label_en, label_ka, difficulty, familiarity_score)
      SELECT ('00000000-0000-4000-8000-00000c1051' || lpad(i::text, 2, '0'))::uuid, ${RELEASE}, 'sc-' || i, CASE WHEN i <= 3 THEN 'club' ELSE 'country' END,
             'invented', 'Invented ' || i, 'Invented ' || i, 'easy', 100 FROM generate_series(1, 6) i
      ON CONFLICT (id) DO NOTHING`;
    await db.sql`
      INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at)
      VALUES (${BOARD}, ${RELEASE}, 1,
        ARRAY['00000000-0000-4000-8000-00000c105101', '00000000-0000-4000-8000-00000c105102', '00000000-0000-4000-8000-00000c105103']::uuid[],
        ARRAY['00000000-0000-4000-8000-00000c105104', '00000000-0000-4000-8000-00000c105105', '00000000-0000-4000-8000-00000c105106']::uuid[],
        'easy', 50, ${'d'.repeat(64)}, 'season-close-test', now()) ON CONFLICT (id) DO NOTHING`;
  };
  /** A queue (random) Tic Tac Toe series with its first game running between two members, started as the server does. */
  const startGridSeries = async (a: string, b: string) => {
    const series = randomUUID();
    const match = randomUUID();
    await db.sql.begin(async (tx) => {
      const q = tx as unknown as typeof db.sql;
      await q`INSERT INTO football_grid_series (id, origin, next_opener_seat, format) VALUES (${series}, 'random', 1, 'bo3')`;
      await gridRank.pinGridRankSeasonTx(tx as never, series, 'random', [{ userId: a }, { userId: b }]);
      await q`INSERT INTO matches (id, mode, status, game_variant) VALUES (${match}, 'friendly', 'active', 'football_grid')`;
      await q`
        INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id, series_id)
        VALUES (${match}, ${randomUUID()}, ${BOARD}, ${RELEASE}, ${RELEASE}, 1, ${'d'.repeat(64)}, 'active', 'turn', 'random', ${a}, ${series})`;
      await q`INSERT INTO football_grid_participants (match_id, user_id, seat) VALUES (${match}, ${a}, 1), (${match}, ${b}, 2)`;
    });
    return { series, match };
  };
  /** The deciding game ends and settles (football-grid-settlement's rated part): the contest in the season it resolves. */
  const settleGridSeries = async (g: { series: string; match: string }, winner: string, loser: string) =>
    db.sql.begin(async (tx) => {
      const q = tx as unknown as typeof db.sql;
      await q`UPDATE football_grid_series SET status = 'closed', winner_user_id = ${winner}, closed_at = now() WHERE id = ${g.series}`;
      await q`UPDATE matches SET status = 'completed' WHERE id = ${g.match}`;
      const seasonId = await gridRank.gridRatedSeason(tx as never, 'random', g.match);
      if (seasonId === null) return null;
      const seat = (user_id: string) => ({ user_id, is_bot: false, is_guest: false, claim_count: 4, answer_turn_count: 6 });
      await gridRank.recordGridContestTx(tx as never, {
        seasonId, matchId: g.match, participants: [seat(winner), seat(loser)], winnerUserId: winner, forfeit: false,
        durationMs: 300_000, endedAt: new Date().toISOString(), withheld: new Set(), held: new Set(),
      });
      return seasonId;
    });
  const admissionSeason = async (series: string) =>
    (await db.sql<Array<{ season_id: number }>>`SELECT season_id FROM rated_admissions WHERE source = 'grid' AND match_id = ${series}`)[0]?.season_id ?? null;

  it('Tic Tac Toe: a series started before the close and finished after it settles in the closing season; the close waits for it', async () => {
    config.SEASON3_RANKED_GAMES = ['tenable', 'football_grid'];
    await gridContent();
    const season = await newSeason('open');
    let next: { id: number } | null = null;
    try {
      const [a, b] = [await newUser(), await newUser()];
      const g = await startGridSeries(a, b);
      expect((await db.sql`SELECT rank_season_id FROM football_grid_series WHERE id = ${g.series}`)[0]!.rank_season_id).toBe(season.id);
      const paid = await placed(season, 'tenable', 1150);

      // The close stops admission at once, then sees the running series and refuses to freeze without it.
      const err = await close(season, { endNow: true }).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as InstanceType<typeof SeasonCloseRefused>);
      expect(err).toMatchObject({ code: 'not_drained' });
      expect(err.message).toContain(`grid-series:${g.series}`);
      expect(err.message).toContain(`Season #${season.number} IS NOW CLOSED`);
      expect(err.message).toContain(`--season ${season.number} --apply`);
      expect((await db.sql`SELECT 1 FROM season_close_runs WHERE season_id = ${season.id}`).length).toBe(0);

      // The next season opens before the series ends: the series still settles in the season it started in.
      next = await newSeason('open');
      let passes = 0;
      const report = await close(season, {
        waitMs: 10_000,
        settle: async () => {
          passes += 1;
          if (passes === 2) expect(await settleGridSeries(g, a, b)).toBe(season.id);
          await rankSettleService.reconcile(100);
        },
      });
      expect(passes).toBeGreaterThanOrEqual(2);
      expect(report.pending).toMatchObject({ noOutcome: 0, unsettled: 0, gridSeries: 0 });
      expect(await admissionSeason(g.series)).toBe(season.id);
      expect((await db.sql`SELECT season_id FROM rating_changes WHERE source = 'grid' AND match_id = ${g.series} ORDER BY rated_user_id`).map((r) => r.season_id))
        .toEqual([season.id, season.id]);
      expect(await db.sql`SELECT 1 FROM game_ratings WHERE game_key = 'football_grid' AND season_id = ${next.id} AND subject_id IN (${a}, ${b})`).toEqual([]);
      expect((await receipts(season, paid)).length).toBeGreaterThan(0);

    } finally {
      if (next) await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${next.id} AND status = 'open'`;
    }
  });

  const seriesState = async (series: string) =>
    (await db.sql<Array<{ season_id: number | null; evaluated: boolean }>>`
      SELECT rank_season_id AS season_id, rank_evaluated_at IS NOT NULL AS evaluated FROM football_grid_series WHERE id = ${series}`)[0]!;

  it('Tic Tac Toe: the ranked decision made at the series start holds at settlement, whatever the switch and season are then', async () => {
    await gridContent();
    const [a, b] = [await newUser(), await newUser()];
    const opened: number[] = [];
    try {
      // Pinned: the switch is turned off before it ends; it is still rated in its season.
      config.SEASON3_RANKED_GAMES = ['football_grid'];
      const s1 = await newSeason('open');
      opened.push(s1.id);
      const pinned = await startGridSeries(a, b);
      expect(await seriesState(pinned.series)).toEqual({ season_id: s1.id, evaluated: true });
      config.SEASON3_RANKED_GAMES = ['tenable'];
      expect(await settleGridSeries(pinned, a, b)).toBe(s1.id);
      expect(await admissionSeason(pinned.series)).toBe(s1.id);

      // Evaluated with no season open (between seasons): unrated, even once a season has opened and the switch is on.
      config.SEASON3_RANKED_GAMES = ['football_grid'];
      await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${s1.id}`;
      const between = await startGridSeries(a, b);
      expect(await seriesState(between.series)).toEqual({ season_id: null, evaluated: true });
      const s2 = await newSeason('open');
      opened.push(s2.id);
      expect(await settleGridSeries(between, a, b)).toBeNull();
      expect(await admissionSeason(between.series)).toBeNull();

      // Never evaluated (started with the switch off, or before this code): the rule from before at settlement.
      config.SEASON3_RANKED_GAMES = ['tenable'];
      const legacyOn = await startGridSeries(a, b);
      const legacyOff = await startGridSeries(a, b);
      expect(await seriesState(legacyOn.series)).toEqual({ season_id: null, evaluated: false });
      expect(await settleGridSeries(legacyOff, a, b)).toBeNull();
      config.SEASON3_RANKED_GAMES = ['football_grid'];
      expect(await settleGridSeries(legacyOn, a, b)).toBe(s2.id);
    } finally {
      await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id IN ${db.sql(opened)} AND status = 'open'`;
    }
  });

  it('Tic Tac Toe with its rank switch off at the start: no write, no query, and nothing for the close to wait on', async () => {
    config.SEASON3_RANKED_GAMES = ['tenable'];
    await gridContent();
    const season = await newSeason('open');
    try {
      const untouched = new Proxy(() => undefined, { get: () => { throw new Error('queried'); }, apply: () => { throw new Error('queried'); } });
      await gridRank.pinGridRankSeasonTx(untouched as never, randomUUID(), 'random', []);
      config.SEASON3_RANKED_GAMES = ['football_grid'];
      await gridRank.pinGridRankSeasonTx(untouched as never, randomUUID(), 'private', []);
      expect(await gridRank.gridRatedSeason(untouched as never, 'challenge', randomUUID())).toBeNull();
      config.SEASON3_RANKED_GAMES = ['tenable'];

      const [a, b] = [await newUser(), await newUser()];
      const g = await startGridSeries(a, b);
      expect(await seriesState(g.series)).toEqual({ season_id: null, evaluated: false });
      await placed(season, 'tenable', 1150);
      const report = await close(season, { endNow: true });
      expect(report.completed).toBe(true);
      expect(report.pending.gridSeries).toBe(0);
      expect(await settleGridSeries(g, a, b)).toBeNull();
      expect(await admissionSeason(g.series)).toBeNull();
    } finally {
      await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${season.id} AND status = 'open'`;
    }
  });

  it('the drain reads every pending set at once and needs two empty reads in a row: a result appearing between them stops the freeze', async () => {
    config.SEASON3_RANKED_GAMES = ['tenable', 'football_grid'];
    await gridContent();
    const season = await newSeason('open');
    const [a, b] = [await newUser(), await newUser()];
    const g = await startGridSeries(a, b);
    await placed(season, 'tenable', 1150);
    // A Grid series entering the rank queue: running, then admitted with its result unsettled, then settled.
    const { pendingFor } = await import('../../src/modules/season-close/season-close.service.js');
    expect(await pendingFor(season.id)).toMatchObject({ noOutcome: 0, unsettled: 0, gridSeries: 1 });
    // Settled without its contest (the rank write failed; the settlement worker still owes it): the close waits for it.
    await db.sql`UPDATE football_grid_series SET status = 'closed', closed_at = now() WHERE id = ${g.series}`;
    await db.sql`
      INSERT INTO football_grid_settlement_outbox (match_id, terminal_state_version, reward_schedule_version, payload, status)
      VALUES (${g.match}, 1, 1, '{"rankContest":{}}', 'completed')`;
    expect(await pendingFor(season.id)).toMatchObject({ noOutcome: 0, unsettled: 0, gridSeries: 1 });
    await db.sql`UPDATE football_grid_settlement_outbox SET payload = '{}' WHERE match_id = ${g.match}`;
    expect(await pendingFor(season.id)).toMatchObject({ noOutcome: 0, unsettled: 0, gridSeries: 0 });
    await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${season.id}`;
    await settleGridSeries(g, a, b);
    expect(await pendingFor(season.id)).toMatchObject({ noOutcome: 0, unsettled: 1, gridSeries: 0 });
    await rankSettleService.reconcile(100);
    expect(await pendingFor(season.id)).toMatchObject({ noOutcome: 0, unsettled: 0, gridSeries: 0 });

    // Something lands between the first empty read and the second: not frozen.
    const late = randomUUID();
    const err = await close(season, {
      afterEmptyRead: async () => {
        await db.sql`
          INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
          VALUES ('room', ${late}, 'tenable', ${season.id}, 'test', 1, ${db.sql.json([{ userId: a, kind: 'user', mmr: 1000 }])}, ${[a]}::uuid[])
          ON CONFLICT DO NOTHING`;
      },
    }).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as InstanceType<typeof SeasonCloseRefused>);
    expect(err).toMatchObject({ code: 'not_drained' });
    expect(err.message).toContain(`room:${late}`);
    expect((await db.sql`SELECT 1 FROM season_close_runs WHERE season_id = ${season.id}`).length).toBe(0);
    await db.sql`DELETE FROM rated_admissions WHERE source = 'room' AND match_id = ${late}`;
    expect((await close(season)).completed).toBe(true);
  });

  it('a ranked result the close itself settles is counted for Matchday and the Road at once', async () => {
    config.SEASON3_RANKED_GAMES = ['tenable', 'football_grid'];
    await db.sql`INSERT INTO reward_activation (id, activated_at, heartbeat_at) VALUES (true, '2026-01-01', now()) ON CONFLICT (id) DO NOTHING`;
    await gridContent();
    const season = await newSeason('open');
    const [a, b] = [await newUser(), await newUser()];
    const g = await startGridSeries(a, b);
    await placed(season, 'tenable', 1150);
    await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${season.id}`;
    await settleGridSeries(g, a, b);
    // The default settle: the rank reconciler, then the rewards count of what it settled.
    expect((await close(season, { settle: undefined })).completed).toBe(true);
    const finishes = await db.sql<Array<{ user_id: string }>>`
      SELECT user_id FROM reward_finishes WHERE source = 'rank:grid' AND ref = ${g.series} ORDER BY user_id`;
    expect(finishes.map((f) => f.user_id)).toEqual([a, b].sort());
  });

  /* ── guest ranks claimed at sign-up ── */

  const guestSignup = async (season: { id: number }, linkedAt: Date, peak: number, linkType: 'signup' | 'existing_member' = 'signup') => {
    const guest = await newUser({ guest: true });
    const member = await newUser();
    await rate(guest, 'tenable', season.id, { rp: peak, peak, kind: 'guest' });
    await db.sql`
      INSERT INTO guest_journeys (guest_id, created_at, guest_user_id, linked_user_id, linked_at, link_type)
      VALUES (${randomUUID()}, ${new Date(linkedAt.getTime() - 3_600_000)}, ${guest}, ${member}, ${linkedAt}, ${linkType})`;
    return { guest, member };
  };
  const endsAt = async (season: { id: number }) => (await db.sql<Array<{ ends_at: Date }>>`SELECT ends_at FROM seasons WHERE id = ${season.id}`)[0]!.ends_at;

  it('a sign-up before the season ended whose guest rank was never claimed is repaired before the freeze and paid', async () => {
    const season = await newSeason();
    const end = await endsAt(season);
    const { guest, member } = await guestSignup(season, new Date(end.getTime() - 3_600_000), 1460);
    const report = await close(season);
    expect(report.completed).toBe(true);
    expect((await db.sql`SELECT member_user_id FROM rank_claims WHERE guest_user_id = ${guest}`)[0]!.member_user_id).toBe(member);
    expect((await grants(member)).map((g) => g.grade)).toEqual([8]);
    expect((await receipts(season, member)).find((r) => r.kind === 'coins')!.coins).toBe(2_000);
    expect(await receipts(season, guest)).toEqual([]);
  });

  it('refuses to freeze while such a claim cannot be repaired, and lists it', async () => {
    const season = await newSeason();
    const end = await endsAt(season);
    const { guest, member } = await guestSignup(season, new Date(end.getTime() - 60_000), 900);
    const err = await close(season, { claim: async () => false }).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as InstanceType<typeof SeasonCloseRefused>);
    expect(err).toMatchObject({ code: 'unclaimed' });
    expect(err.message).toContain(`${guest} → ${member}`);
    expect(err.message).toContain(`Season #${season.number} IS NOW CLOSED`);
    expect((await db.sql`SELECT 1 FROM season_close_runs WHERE season_id = ${season.id}`).length).toBe(0);
    // Repaired (here by the default claim): the next run freezes and pays.
    expect((await close(season)).completed).toBe(true);
    expect((await receipts(season, member)).length).toBeGreaterThan(0);
  });

  it('a sign-up after the season ended is not paid, even when the rank moves to the account before the freeze', async () => {
    const season = await newSeason();
    const end = await endsAt(season);
    const later = await guestSignup(season, new Date(end.getTime() + 60_000), 1460);
    // The default reconciler runs while draining and claims the guest's rank for the account.
    const report = await close(season, { settle: undefined });
    expect(report.completed).toBe(true);
    expect((await db.sql`SELECT member_user_id FROM rank_claims WHERE guest_user_id = ${later.guest}`)[0]!.member_user_id).toBe(later.member);
    expect((await db.sql`SELECT subject_id FROM game_ratings WHERE season_id = ${season.id} AND game_key = 'tenable' AND subject_id IN (${later.guest}, ${later.member})`).map((r) => r.subject_id))
      .toEqual([later.member]);
    expect(await receipts(season, later.member)).toEqual([]);
    expect(await grants(later.member)).toEqual([]);
    expect((await close(season)).rewards.recipients).toBe(0);
  });

  it('a claim in flight when the freeze starts commits first and is paid (its link was before the end)', async () => {
    const season = await newSeason();
    const end = await endsAt(season);
    // An existing account (the close's own claim repair does not pick it): only the freeze lock orders it.
    const { guest, member } = await guestSignup(season, new Date(end.getTime() - 60_000), 1460, 'existing_member');
    await db.sql`UPDATE users SET created_at = now() - interval '30 days' WHERE id = ${member}`;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const inflight = db.sql.begin(async (tx) => {
      const ok = await claimGuestRankTx(tx as never, guest, member, 'existing_member');
      await gate;
      return ok;
    });
    const until = async (q: () => PromiseLike<readonly unknown[]>) => {
      for (let i = 0; i < 500; i++) {
        if ((await q()).length > 0) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('lock state never reached');
    };
    await until(() => db.sql`SELECT 1 FROM pg_locks WHERE relation = 'rank_claims'::regclass AND mode = 'RowExclusiveLock' AND granted`);
    const closing = close(season);
    await until(() => db.sql`SELECT 1 FROM pg_locks WHERE relation = 'rank_claims'::regclass AND mode = 'ShareLock' AND NOT granted`);
    expect((await db.sql`SELECT 1 FROM season_close_runs WHERE season_id = ${season.id}`).length).toBe(0);
    release();
    expect(await inflight).toBe(true);
    expect((await closing).completed).toBe(true);
    expect((await grants(member)).map((g) => g.grade)).toEqual([8]);
    expect(await receipts(season, guest)).toEqual([]);
  });

  /* ── the guest link itself (guest-journey.repo linkGuestInTx) ── */

  /** A guest session with a rated guest in `season`, and a brand-new account to link it to. */
  const guestSession = async (season: { id: number }, peak: number) => {
    const guest = await newUser({ guest: true });
    const member = await newUser();
    await rate(guest, 'tenable', season.id, { rp: peak, peak, kind: 'guest' });
    const token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const [session] = await db.sql<Array<{ id: string }>>`INSERT INTO guest_sessions (token_hash, locale) VALUES (${guestTokenHash(token)!}, 'en') RETURNING id`;
    await db.sql`INSERT INTO user_identities (user_id, provider, subject) VALUES (${guest}, 'guest', ${session!.id})`;
    return { guest, member, session: session!.id, hash: guestTokenHash(token)! };
  };
  /** The link as the sign-up runs it, with every statement it sends recorded, and the transaction's start. */
  const link = (g: { hash: string; member: string }) => db.sql.begin(async (tx) => {
    const sent: string[] = [];
    const counted = new Proxy(tx, {
      get: (t, k) => (k === 'unsafe' ? (q: string, p?: unknown[]) => { sent.push(q); return t.unsafe(q, p as never); } : Reflect.get(t, k)),
      apply: (t, self, args) => { sent.push(String((args[0] as string[])[0])); return Reflect.apply(t as never, self, args); },
    });
    const journey = await linkGuestInTx(counted as never, g.hash, g.member, true);
    const [{ started }] = await tx<Array<{ started: Date }>>`SELECT now() AS started`;
    return { journey, sent, started };
  });
  const claimOf = async (guest: string) => (await db.sql<Array<{ member_user_id: string; link_clock_at: Date | null }>>`
    SELECT member_user_id, link_clock_at FROM rank_claims WHERE guest_user_id = ${guest}`)[0] ?? null;

  it('the legacy link with no ranked game and rewards off: the statements and the row of the build before Season 3', async () => {
    config.SEASON3_RANKED_GAMES = [];
    config.SEASON3_REWARDS_ENABLED = false;
    const season = await newSeason();
    const g = await guestSession(season, 1460);
    const { journey, sent, started } = await link(g);
    expect(journey).toMatchObject({ linked_user_id: g.member, link_type: 'signup', guest_user_id: g.guest });
    // linked_at = now(): the transaction's start.
    expect(new Date(journey!.linked_at!).getTime()).toBe(started.getTime());
    expect(sent.map((q) => q.replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' '))).toEqual([
      'SELECT id FROM', 'INSERT INTO guest_journeys', 'SELECT * FROM', 'SELECT id FROM', 'UPDATE guest_journeys SET', 'UPDATE guest_sessions SET', 'INSERT INTO guest_journey_events',
    ]);
    expect(sent.join('\n')).not.toMatch(/rank|reward|clock_timestamp|rating/i);
    expect(await claimOf(g.guest)).toBeNull();
    expect((await db.sql`SELECT subject_id FROM game_ratings WHERE season_id = ${season.id}`).map((r) => r.subject_id)).toEqual([g.guest]);
  });

  it('with a ranked game configured the link claims the rank and stamps its wall clock; linked_at stays the transaction start', async () => {
    const season = await newSeason();
    const g = await guestSession(season, 1460);
    const { journey, started } = await link(g);
    expect(new Date(journey!.linked_at!).getTime()).toBe(started.getTime());
    const claim = await claimOf(g.guest);
    expect(claim?.member_user_id).toBe(g.member);
    expect(claim!.link_clock_at!.getTime()).toBeGreaterThanOrEqual(started.getTime());
    expect((await db.sql`SELECT subject_id FROM game_ratings WHERE season_id = ${season.id}`).map((r) => r.subject_id)).toEqual([g.member]);
  });

  it('a sign-up that began before the season ended but wrote its link after it (waiting on the session lock) is not paid', async () => {
    const season = await newSeason('open');
    const g = await guestSession(season, 1460);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => { locked = resolve; });
    const locker = db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM guest_sessions WHERE id = ${g.session} FOR UPDATE`;
      locked();
      await gate;
    });
    await holding;
    const signup = link(g);
    for (let i = 0; ; i++) {
      const waiting = await db.sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM guest_sessions%FOR UPDATE%'`;
      if (waiting.length > 0) break;
      if (i > 500) throw new Error('the sign-up never waited');
      await new Promise((r) => setTimeout(r, 10));
    }
    // The season ends (the close's first step) while the sign-up waits.
    await db.sql`UPDATE seasons SET status = 'closed', ends_at = clock_timestamp() WHERE id = ${season.id}`;
    await new Promise((r) => setTimeout(r, 20));
    release();
    await locker;
    const { journey, started } = await signup;
    const end = await endsAt(season);
    expect(started.getTime()).toBeLessThan(end.getTime());
    expect(new Date(journey!.linked_at!).getTime()).toBeLessThan(end.getTime());
    const claim = await claimOf(g.guest);
    expect(claim!.link_clock_at!.getTime()).toBeGreaterThan(end.getTime());
    expect((await close(season)).completed).toBe(true);
    expect(await receipts(season, g.member)).toEqual([]);
    expect(await grants(g.member)).toEqual([]);
  });

  it('no ranked game configured: no claim and no query, at the link and in the reconciler', async () => {
    config.SEASON3_RANKED_GAMES = [];
    const untouched = new Proxy(() => undefined, { get: () => { throw new Error('queried'); }, apply: () => { throw new Error('queried'); } });
    expect(await claimGuestRankTx(untouched as never, randomUUID(), randomUUID(), 'signup')).toBe(false);
    const season = await newSeason();
    const s = await guestSignup(season, new Date(Date.now() - 60_000), 900);
    await rankSettleService.reconcile(100);
    expect(await claimOf(s.guest)).toBeNull();
    config.SEASON3_RANKED_GAMES = ['tenable'];
    await rankSettleService.reconcile(100);
    expect((await claimOf(s.guest))?.member_user_id).toBe(s.member);
  });

  /* ── options ── */

  it('malformed options are refused before anything is written', async () => {
    const season = await newSeason('open');
    try {
      await placed(season, 'tenable', 1150);
      const before = await footprint();
      for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: Number.NaN }, { limit: 1.5 }, { waitMs: -1 }, { waitMs: Number.NaN }, { pollMs: 0 }, { seasonNumber: Number.NaN }]) {
        await expect(close(season, { endNow: true, ...bad })).rejects.toMatchObject({ code: 'bad_option' });
      }
      expect(await footprint()).toBe(before);
    } finally {
      await db.sql`UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${season.id} AND status = 'open'`;
    }
  });
});

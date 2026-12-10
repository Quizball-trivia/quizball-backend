/**
 * A localized batch end to end against the test DB: created STAGED it is invisible (not on the board, no search hit, no
 * reservation even with its profile forced active) while its names stay reserved; activation refuses without a
 * completed burn-in, then makes it selectable; deactivation hides it again; rollback by receipt deletes exactly it.
 * Skips when the DB is unavailable or lacks the staged migrations. The steps share one batch and run in order; a step
 * selected alone skips because the batch it needs was not created.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  checkStagedBatch, createLocaleBatch, exportReceipt, LocaleCollisionError,
} from '../../scripts/persistent-bot-roster/create-locales.js';
import type { SqlLike } from '../../scripts/persistent-bot-roster/db-types.js';
import { activateBatch, deactivateBatch, memberDigest, rollbackBatch } from '../../scripts/persistent-bot-roster/locale-batch.js';
import type { LocalePatterns } from '../../scripts/persistent-bot-roster/locale-patterns.js';
import { generateLocaleRoster } from '../../scripts/persistent-bot-roster/locale-roster.js';
import type { RosterPatterns } from '../../scripts/persistent-bot-roster/patterns.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/persistent-bot-roster');
const base = JSON.parse(readFileSync(path.join(dir, 'patterns.json'), 'utf8')) as RosterPatterns;
const locale = JSON.parse(readFileSync(path.join(dir, 'locale-patterns.json'), 'utf8')) as LocalePatterns;

const BATCH = `test-locale-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const tag = Math.random().toString(36).slice(2, 7);
const bots = generateLocaleRoster({ seed: 777, base, locale, quotas: { BR: 3, TR: 3 } })
  .map((b, i) => ({
    ...b,
    nickname: `${b.nickname.slice(0, 13)}_${tag}`,
    // Two store parts and a free jersey: the bot must own exactly the two.
    ...(i === 2 ? { avatarCustomization: { hair: 'hair_hamsik', jersey: 'jersey_blue', skin: 'skin_male_white', glasses: 'glasses_aviator' } } : {}),
  }));

let sql: postgres.Sql;
let ready = false;
let ids: string[] = [];
let repos: {
  users: typeof import('../../src/modules/users/users.repo.js').usersRepo;
  ranked: typeof import('../../src/modules/ranked/ranked.repo.js').rankedRepo;
  bots: typeof import('../../src/modules/synthetic-bots/synthetic-bots.repo.js').syntheticBotsRepo;
  roster: typeof import('../../src/modules/synthetic-bots/roster.js');
};

beforeAll(async () => {
  sql = (await import('../../src/db/index.js')).sql as unknown as postgres.Sql;
  repos = {
    users: (await import('../../src/modules/users/users.repo.js')).usersRepo,
    ranked: (await import('../../src/modules/ranked/ranked.repo.js')).rankedRepo,
    bots: (await import('../../src/modules/synthetic-bots/synthetic-bots.repo.js')).syntheticBotsRepo,
    roster: await import('../../src/modules/synthetic-bots/roster.js'),
  };
  try {
    const [c] = await sql<{ staged: boolean; reserved: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_ai_kind_check'
                       AND pg_get_constraintdef(oid) LIKE '%staged%') AS staged,
             to_regclass('public.uq_users_lower_nickname_reserved') IS NOT NULL AS reserved`;
    ready = Boolean(c?.staged && c.reserved);
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (ready && ids.length > 0) {
    await sql`DELETE FROM synthetic_bot_reservations WHERE bot_user_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM bot_model_params WHERE note = ${`persistent-bot-burnin:batch:${BATCH}`}`;
  }
});

const mayStart = (userId: string) =>
  sql.begin((tx) => repos.roster.assertRosterBotMayStartInTx(tx as never, userId)) as Promise<void>;
const onBoard = async (userId: string) =>
  (await repos.ranked.listLeaderboard(5000, 0)).some((entry) => entry.userId === userId);

const reserve = (botUserId: string) => repos.bots.acquireReservation({
  botUserId, lobbyId: randomUUID(), holder: 'locale-lifecycle-test', expiresAt: new Date(Date.now() + 60_000),
});

describe('localized batch lifecycle', { timeout: 30_000 }, () => {
  it('creates the batch staged and hidden, with names reserved', async (ctx) => {
    if (!ready) ctx.skip();
    ids = await createLocaleBatch(sql as unknown as SqlLike, bots, BATCH, 'test-digest');
    expect(ids).toHaveLength(bots.length);
    expect(await checkStagedBatch(sql as unknown as SqlLike, BATCH, bots.length)).toEqual([]);
    await expect(createLocaleBatch(sql as unknown as SqlLike, bots.map((b) => ({ ...b, nickname: `${b.nickname}x` })), BATCH, 'other'))
      .rejects.toThrow(/already has/);

    const owned = await sql<{ slug: string; acquired_at: Date; created_at: Date }[]>`
      SELECT p.slug, i.acquired_at, u.created_at FROM user_inventory i
      JOIN store_products p ON p.id = i.product_id JOIN users u ON u.id = i.user_id WHERE i.user_id = ${ids[2]!}`;
    expect(owned.map((o) => o.slug).sort()).toEqual(['avatar_glasses_aviator', 'avatar_hair_hamsik']);
    for (const o of owned) expect(o.acquired_at.getTime()).toBeGreaterThan(o.created_at.getTime());
    const [{ n: purchases }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM store_purchases WHERE user_id = ANY(${ids}::uuid[])`;
    expect(purchases).toBe(0);

    // A name stored decomposed (e + combining accent) is taken for its composed, upper-cased spelling too.
    // A worn paid part the catalog cannot sell would be worn without being owned: the batch is refused.
    const unsellable = { ...bots[0]!, nickname: `unsold_${tag}`, avatarCustomization: { hair: 'hair_not_in_catalog' } };
    await expect(createLocaleBatch(sql as unknown as SqlLike, [unsellable], `${BATCH}-unsold`, 'unsold'))
      .rejects.toThrow(/No store product for worn paid part\(s\): hair:hair_not_in_catalog/);
    // Nor one the store has retired: it can no longer be bought.
    const retiredPart = `hair_retired_${tag}`;
    await sql`
      INSERT INTO store_products (slug, type, price_cents, is_active, metadata)
      VALUES (${`avatar_${retiredPart}`}, 'avatar', 100, false,
              ${sql.json({ slot: 'hair', avatarPartId: retiredPart, assetUrl: '/avatars/retired.png' })})`;
    try {
      const retired = { ...bots[0]!, nickname: `retired_${tag}`, avatarCustomization: { hair: retiredPart } };
      await expect(createLocaleBatch(sql as unknown as SqlLike, [retired], `${BATCH}-retired`, 'retired'))
        .rejects.toThrow(new RegExp(`No store product for worn paid part\\(s\\): hair:${retiredPart}`));
    } finally {
      await sql`DELETE FROM store_products WHERE slug = ${`avatar_${retiredPart}`}`;
    }

    const human = randomUUID();
    await sql`INSERT INTO users (id, nickname, onboarding_complete) VALUES (${human}, ${`Jose\u0301_${tag}`}, true)`;
    try {
      const twin = { ...bots[0]!, nickname: `JOS\u00c9_${tag}` };
      await expect(createLocaleBatch(sql as unknown as SqlLike, [twin], `${BATCH}-nfc`, 'nfc')).rejects.toThrow(LocaleCollisionError);
    } finally {
      await sql`DELETE FROM users WHERE id = ${human}`;
    }

    await sql`UPDATE ranked_profiles SET placement_status = 'placed', rp = 1200 WHERE user_id = ${ids[0]!}`;
    expect(await onBoard(ids[0]!)).toBe(false);
    expect(await repos.users.searchByNickname(bots[0]!.nickname, randomUUID())).toEqual([]);
    expect(await repos.users.isNicknameTaken(bots[0]!.nickname.toUpperCase())).toBe(true);
    expect((await repos.users.findTakenLowerNicknames([bots[1]!.nickname])).size).toBe(1);
    expect(await repos.users.findClaimableByNickname(bots[0]!.nickname)).toBeNull();

    const { usersService } = await import('../../src/modules/users/users.service.js');
    const { friendsService } = await import('../../src/modules/friends/friends.service.js');
    await expect(usersService.getPublicProfile(ids[0]!, randomUUID())).rejects.toThrow(/not found/i);
    await expect(usersService.assertPublicUserVisible(ids[0]!)).rejects.toThrow(/not found/i);
    await expect(friendsService.createRequest(randomUUID(), ids[0]!)).rejects.toThrow(/not found/i);

    await sql`UPDATE synthetic_player_profiles SET status = 'active' WHERE user_id = ${ids[1]!}`;
    expect(await reserve(ids[1]!)).toBeNull();
    await sql`UPDATE synthetic_player_profiles SET status = 'resting' WHERE user_id = ${ids[1]!}`;
  });

  it('refuses a human claiming a staged name at the index', async (ctx) => {
    if (!ready || ids.length === 0) ctx.skip();
    await expect(sql`
      INSERT INTO users (id, nickname, is_ai, onboarding_complete) VALUES (${randomUUID()}, ${bots[2]!.nickname.toLowerCase()}, false, true)
    `).rejects.toThrow(/uq_users_lower_nickname_reserved|duplicate key/);
  });

  it('activates only after a completed burn-in, then the bots are live', async (ctx) => {
    if (!ready || ids.length === 0) ctx.skip();
    await expect(activateBatch(sql as unknown as SqlLike, BATCH)).rejects.toThrow(/no completed localized burn-in/);
    await expect(deactivateBatch(sql as unknown as SqlLike, BATCH)).rejects.toThrow(/no completed localized burn-in/);
    await sql`
      INSERT INTO bot_model_params (params, active, note)
      VALUES (${sql.json({ kind: 'burnin-marker', status: 'complete', memberDigest: memberDigest([...ids, randomUUID()]) })}, false,
              ${`persistent-bot-burnin:batch:${BATCH}`})`;
    await expect(activateBatch(sql as unknown as SqlLike, BATCH)).rejects.toThrow(/different members/);
    await sql`UPDATE bot_model_params SET params = params || ${sql.json({ memberDigest: memberDigest(ids) })}
              WHERE note = ${`persistent-bot-burnin:batch:${BATCH}`}`;
    // A player who took a staged name spelled with a decomposed accent blocks activation until the bot is renamed.
    const accented = `Jos\u00e9_${tag}x`;
    await sql`UPDATE users SET nickname = ${accented} WHERE id = ${ids[3]!}`;
    const lookalike = randomUUID();
    await sql`INSERT INTO users (id, nickname, onboarding_complete) VALUES (${lookalike}, ${`Jose\u0301_${tag}x`}, true)`;
    try {
      await expect(activateBatch(sql as unknown as SqlLike, BATCH)).rejects.toThrow(/look identical to other accounts/);
    } finally {
      await sql`DELETE FROM users WHERE id = ${lookalike}`;
    }
    expect(await activateBatch(sql as unknown as SqlLike, BATCH)).toBe(bots.length);
    expect(await onBoard(ids[0]!)).toBe(true);
    expect(await repos.users.findClaimableByNickname(bots[0]!.nickname)).not.toBeNull();
    const { usersService } = await import('../../src/modules/users/users.service.js');
    await expect(usersService.assertPublicUserVisible(ids[0]!)).resolves.toBeUndefined();
    const reservation = await reserve(ids[1]!);
    expect(reservation?.bot_user_id).toBe(ids[1]);
    await sql`DELETE FROM synthetic_bot_reservations WHERE bot_user_id = ${ids[1]!}`;
    // A reservation that started before the bot was rested, and waited on deactivation's user lock, must see it rested.
    let waiting: Promise<unknown> = Promise.resolve(null);
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM users WHERE id = ${ids[1]!} FOR UPDATE`;
        await tx`UPDATE synthetic_player_profiles SET status = 'resting' WHERE user_id = ${ids[1]!}`;
        const [{ pid }] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        waiting = reserve(ids[1]!);
        waiting.catch(() => {});
        let blocked = 0;
        for (let i = 0; i < 250 && blocked === 0; i++) {
          await new Promise((r) => setTimeout(r, 20));
          [{ n: blocked }] = await tx<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${pid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR SHARE%'`;
        }
        expect(blocked).toBe(1);
      });
      expect(await waiting).toBeNull();
    } finally {
      await waiting.catch(() => {});
      await sql`DELETE FROM synthetic_bot_reservations WHERE bot_user_id = ${ids[1]!}`;
      await sql`UPDATE synthetic_player_profiles SET status = 'active' WHERE user_id = ${ids[1]!}`;
    }
    // Activating again is harmless: the same members, all persistent, and today's used quota is kept.
    await sql`
      UPDATE synthetic_player_profiles SET matches_today = 3,
        matches_day = (now() AT TIME ZONE synthetic_bot_zone(schedule) - interval '7 hours')::date
      WHERE user_id = ${ids[0]!}`;
    const quota = () => sql<{ matches_today: number; matches_day: string }[]>`
      SELECT matches_today, matches_day::text FROM synthetic_player_profiles WHERE user_id = ${ids[0]!}`;
    const before = await quota();
    expect(await activateBatch(sql as unknown as SqlLike, BATCH)).toBe(bots.length);
    expect(await quota()).toEqual(before);
    expect(before[0]!.matches_today).toBe(3);
  });

  it('refuses rollback while live; deactivates; rollback deletes exactly the receipt', async (ctx) => {
    if (!ready || ids.length === 0) ctx.skip();
    const receipt = await exportReceipt(sql as unknown as SqlLike, BATCH);
    expect([...receipt.userIds].sort()).toEqual([...ids].sort());
    expect(receipt.manifestDigest).toBe('test-digest');
    await expect(rollbackBatch(sql as unknown as SqlLike, receipt)).rejects.toThrow(/deactivate first/);
    const reservation = await reserve(ids[1]!);
    expect(reservation?.bot_user_id).toBe(ids[1]);
    const deactivate = () => deactivateBatch(sql as unknown as SqlLike, BATCH);
    expect(await deactivate()).toEqual({ bots: bots.length, busy: 1, hidden: 0, keptVisible: 0 });
    expect(await reserve(ids[2]!)).toBeNull();
    expect(await onBoard(ids[0]!)).toBe(true);
    await sql`DELETE FROM synthetic_bot_reservations WHERE bot_user_id = ${ids[1]!}`;

    // An activation that lands after the resting commit is not silently overridden: deactivation fails, a rerun finishes.
    const racing = deactivateBatch(sql as unknown as SqlLike, BATCH, {
      afterRest: async () => { expect(await activateBatch(sql as unknown as SqlLike, BATCH)).toBe(bots.length); },
    });
    await expect(racing).rejects.toThrow(/re-activated during deactivation/);
    await expect(mayStart(ids[1]!)).resolves.toBeUndefined();

    // A bot a player befriended stays visible (resting, like a player who stopped); the rest are hidden again.
    const human = randomUUID();
    await sql`INSERT INTO users (id, nickname, onboarding_complete) VALUES (${human}, ${`friend_${tag}`}, true)`;
    const [low, high] = [human, ids[0]!].sort();
    await sql`INSERT INTO friendships (user_low_id, user_high_id) VALUES (${low!}, ${high!})`;
    try {
      // A mini-game worker that picked a bot before it rested cannot start a round once it has; players still can.
      const restedThenStart = deactivateBatch(sql as unknown as SqlLike, BATCH, {
        afterRest: async () => {
          await expect(mayStart(ids[1]!)).rejects.toThrow(/no longer playing/);
          await expect(mayStart(human)).resolves.toBeUndefined();
        },
      });
      expect(await restedThenStart).toEqual({ bots: bots.length, busy: 0, hidden: bots.length - 1, keptVisible: 1 });
      expect(await onBoard(ids[0]!)).toBe(true);
      expect(await onBoard(ids[1]!)).toBe(false);
      expect(await reserve(ids[0]!)).toBeNull();
      await expect(rollbackBatch(sql as unknown as SqlLike, receipt)).rejects.toThrow(/deactivate first/);
    } finally {
      await sql`DELETE FROM users WHERE id = ${human}`;
    }
    expect(await deactivate()).toEqual({ bots: bots.length, busy: 0, hidden: bots.length, keptVisible: 0 });
    expect(await onBoard(ids[0]!)).toBe(false);
    // A request that reaches the insert after the bot was hidden is refused there, not stored.
    const asker = randomUUID();
    await sql`INSERT INTO users (id, nickname, onboarding_complete) VALUES (${asker}, ${`asker_${tag}`}, true)`;
    try {
      const { friendsRepo } = await import('../../src/modules/friends/friends.repo.js');
      expect(await friendsRepo.createFriendRequest(asker, ids[0]!)).toBeNull();
    } finally {
      await sql`DELETE FROM users WHERE id = ${asker}`;
    }
    expect(await reserve(ids[1]!)).toBeNull();
    // The marker belongs to the whole batch: a receipt missing members, or listing none, deletes nothing.
    const partial = { ...receipt, userIds: receipt.userIds.slice(0, 1), count: 1 };
    await expect(rollbackBatch(sql as unknown as SqlLike, partial)).rejects.toThrow(/partial rollback/);
    await expect(rollbackBatch(sql as unknown as SqlLike, { ...receipt, userIds: [], count: 0 })).rejects.toThrow(/Not a locale-roster receipt/);
    const result = await rollbackBatch(sql as unknown as SqlLike, receipt);
    expect(result.users).toBe(bots.length);
    const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM users WHERE id = ANY(${ids}::uuid[])`;
    expect(n).toBe(0);
    ids = [];
  });
});

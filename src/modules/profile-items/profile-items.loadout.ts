import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/errors.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { badgesVisible } from '../badges/badges.definitions.js';
import { earnedRecords, earnedRefs, effectivePins, ownedTitles, type OwnedTitle } from '../badges/badges.compose.js';
import { frameKindOf, nameCategories, seasonFrameOfGrade, type FrameKind } from '../badges/badges.flair.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';

/**
 * The identity part of the profile loadout (docs/season3/BADGES-TITLES-FRAMES-BUILD-PLAN.md §2, §5): the frame (and the
 * stamp of an earned one), the earned title, the 3 pinned badges in order, the home stadium (ITEM-RARITY §4.2). The frame itself stays in
 * users.avatar_customization.frame, which every surface already carries; this write sets it with jsonb_set under the
 * member's row lock, so an avatar save from an old tab can't race it (that save keeps a stored non-WL frame).
 */

export interface FrameStampOption { ref: string; params: Record<string, string | number> }
export interface OwnedFrame { item: string; kind: FrameKind; stamps: FrameStampOption[] }

export interface IdentityLoadout {
  /** SEASON3_ITEMS_ENABLED: store frames can be equipped and are shown. */
  enabled: boolean;
  /** SEASON3_BADGES_ENABLED = on: titles, pins and stamps are shown and can be set. */
  badgesEnabled: boolean;
  frame: { equipped: { item: string; kind: FrameKind; stampRef: string | null } | null; owned: OwnedFrame[] };
  title: { equipped: OwnedTitle | null; owned: OwnedTitle[] };
  pins: string[];
  /** Home stadium itemIds (bought or earned); `equipped` only while still owned, null = the free default. */
  stadium: { equipped: string | null; owned: string[] };
}

const refSchema = z.string().min(3).max(80).regex(/^(grant|event|legacy|wlreceipt):[A-Za-z0-9_-]+$/);
const frameIdSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/);
const stadiumIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const identityLoadoutBodySchema = z
  .object({
    frame: frameIdSchema.nullable().optional(),
    frameStamp: refSchema.nullable().optional(),
    title: z.object({ id: z.string().min(1).max(64), ref: refSchema }).strict().nullable().optional(),
    pins: z.array(refSchema).max(3).optional(),
    stadium: stadiumIdSchema.nullable().optional(),
  })
  .strict()
  .refine((b) => b.frame !== undefined || b.frameStamp !== undefined || b.title !== undefined || b.pins !== undefined || b.stadium !== undefined, {
    message: 'Nothing to change',
  });
export type IdentityLoadoutBody = z.infer<typeof identityLoadoutBodySchema>;

type Q = TransactionSql | typeof sql;
const db = (q?: Q) => (q ?? sql) as typeof sql;

/** Frames the member owns (store frames: profile cosmetics; Weekend League / season frames: reward avatar items) and, for earned ones, every stamp that granted them, newest first. */
async function ownedFrames(userId: string, q?: Q): Promise<OwnedFrame[]> {
  const rows = await db(q)<Array<{ item: string }>>`
    SELECT DISTINCT COALESCE(CASE WHEN p.type = 'avatar' THEN p.metadata->>'avatarPartId' END, p.metadata->>'itemId') AS item
    FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
    WHERE ui.user_id = ${userId} AND p.metadata->>'slot' = 'frame'
      AND (p.type = 'avatar' OR (p.type = 'cosmetic' AND p.metadata->>'game' = 'profile'))`;
  const receipts = await db(q)<Array<{ id: string; week_key: string | null; human_rank: number | null; items: Array<{ avatarPartId?: string }> }>>`
    SELECT id, week_key::text AS week_key, human_rank, items FROM wl_reward_receipts
    WHERE user_id = ${userId} AND status = 'granted' ORDER BY granted_at DESC NULLS LAST`;
  const seasons = await db(q)<Array<{ id: string; scope_key: string; grade: number }>>`
    SELECT id, scope_key, grade FROM badge_grants WHERE user_id = ${userId} AND badge_key = 'season_tier' AND revoked_at IS NULL ORDER BY granted_at DESC`;
  return rows.filter((r) => r.item).map(({ item }) => {
    const kind = frameKindOf(item);
    const stamps: FrameStampOption[] =
      kind === 'wl'
        ? receipts.filter((r) => (r.items ?? []).some((i) => i.avatarPartId === item)).map((r) => ({ ref: `wlreceipt:${r.id}`, params: { date: r.week_key ?? '', place: r.human_rank ?? 0 } }))
        : kind === 'season'
          ? seasons.filter((g) => seasonFrameOfGrade(g.grade) === item).map((g) => ({ ref: `grant:${g.id}`, params: { season: g.scope_key.split(':')[0]?.replace(/^S/, '') ?? '', game: g.scope_key.split(':')[1] ?? '', tier: g.grade } }))
          : [];
    return { item, kind, stamps };
  });
}

/** Home stadiums the member owns (profile cosmetics, bought or earned), as itemIds. */
async function ownedStadiums(userId: string, q?: Q): Promise<string[]> {
  const rows = await db(q)<Array<{ item: string }>>`
    SELECT DISTINCT p.metadata->>'itemId' AS item
    FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
    WHERE ui.user_id = ${userId} AND p.type = 'cosmetic' AND p.metadata->>'game' = 'profile' AND p.metadata->>'slot' = 'stadium'
    ORDER BY 1`;
  return rows.map((r) => r.item).filter(Boolean);
}

export async function getIdentityLoadout(userId: string): Promise<IdentityLoadout> {
  const itemsOn = isSeason3ItemsEnabled();
  const badgesOn = badgesVisible();
  if (!itemsOn && !badgesOn) {
    return { enabled: false, badgesEnabled: false, frame: { equipped: null, owned: [] }, title: { equipped: null, owned: [] }, pins: [], stadium: { equipped: null, owned: [] } };
  }
  const [row] = await sql<Array<{ frame: string | null; title_id: string | null; title_ref: string | null; pinned_badges: string[] | null; frame_item: string | null; frame_stamp_ref: string | null; stadium_item: string | null }>>`
    SELECT u.avatar_customization->>'frame' AS frame, l.title_id, l.title_ref, l.pinned_badges, l.frame_item, l.frame_stamp_ref, l.stadium_item
    FROM users u LEFT JOIN user_profile_loadouts l ON l.user_id = u.id WHERE u.id = ${userId}`;
  const frames = (await ownedFrames(userId)).filter((f) => f.kind !== 'store' || itemsOn);
  const stadiums = itemsOn ? await ownedStadiums(userId) : [];
  const equippedFrame = row?.frame ? frames.find((f) => f.item === row.frame) ?? null : null;
  const records = badgesOn ? await earnedRecords(userId, { capture: true }) : null;
  const titles = records ? ownedTitles(records) : [];
  await nameCategories(titles.map((t) => t.params));
  const equippedTitle = row?.title_id ? titles.find((t) => t.id === row.title_id && t.ref === row.title_ref) ?? null : null;
  const refs = records ? earnedRefs(records) : new Set<string>();
  return {
    enabled: itemsOn,
    badgesEnabled: badgesOn,
    frame: {
      equipped: equippedFrame
        ? { item: equippedFrame.item, kind: equippedFrame.kind, stampRef: badgesOn && row?.frame_item === row?.frame && equippedFrame.stamps.some((s) => s.ref === row?.frame_stamp_ref) ? row!.frame_stamp_ref : null }
        : null,
      owned: frames.map((f) => (badgesOn ? f : { ...f, stamps: [] })),
    },
    title: { equipped: equippedTitle, owned: titles },
    pins: records ? effectivePins(row?.pinned_badges ?? null, records).filter((r) => refs.has(r)) : [],
    stadium: { equipped: row?.stadium_item && stadiums.includes(row.stadium_item) ? row.stadium_item : null, owned: stadiums },
  };
}

const refuse = (message: string, code: 'invalid_pin' | 'stamp_mismatch') =>
  new AppError(message, 400, code === 'invalid_pin' ? ErrorCode.INVALID_PIN : ErrorCode.STAMP_MISMATCH);

/**
 * One transaction: the member's row (FOR NO KEY UPDATE, the lock every badge and reward writer takes first), then the
 * loadout row (created if missing), then the checks against what is owned now, then the writes.
 */
export async function setIdentityLoadout(userId: string, body: IdentityLoadoutBody): Promise<IdentityLoadout> {
  const itemsOn = isSeason3ItemsEnabled();
  const badgesOn = badgesVisible();
  if ((body.frame !== undefined || body.frameStamp !== undefined) && !itemsOn) {
    throw new AppError('Frames are switched off', 403, ErrorCode.FEATURE_DISABLED);
  }
  if (body.stadium !== undefined && !itemsOn) {
    throw new AppError('Stadiums are switched off', 403, ErrorCode.FEATURE_DISABLED);
  }
  if ((body.title !== undefined || body.pins !== undefined) && !badgesOn) {
    throw new AppError('Badges are switched off', 403, ErrorCode.FEATURE_DISABLED);
  }
  await sql.begin(async (rawTx) => {
    const tx = db(rawTx);
    const [user] = await tx<Array<{ frame: string | null }>>`
      SELECT avatar_customization->>'frame' AS frame FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
    if (!user) throw new AppError('User not found', 404, ErrorCode.NOT_FOUND);
    await tx`INSERT INTO user_profile_loadouts (user_id) VALUES (${userId}) ON CONFLICT DO NOTHING`;
    const [loadout] = await tx<Array<{ frame_item: string | null; frame_stamp_ref: string | null }>>`
      SELECT frame_item, frame_stamp_ref FROM user_profile_loadouts WHERE user_id = ${userId} FOR UPDATE`;

    if (body.frame !== undefined || body.frameStamp !== undefined) {
      const item = body.frame !== undefined ? body.frame : user.frame;
      if (item === null) {
        if (body.frameStamp) throw refuse('A stamp needs a frame', 'stamp_mismatch');
        await tx`UPDATE users SET avatar_customization = COALESCE(avatar_customization, '{}'::jsonb) - 'frame', updated_at = now() WHERE id = ${userId}`;
        await tx`UPDATE user_profile_loadouts SET frame_item = NULL, frame_stamp_ref = NULL, updated_at = now() WHERE user_id = ${userId}`;
      } else {
        const owned = (await ownedFrames(userId, rawTx)).find((f) => f.item === item);
        if (!owned) throw new AppError('You do not own this item', 400, ErrorCode.NOT_OWNED, { slot: 'frame', itemId: item });
        let stamp: string | null = null;
        if (owned.kind !== 'store') {
          if (body.frameStamp) {
            if (!owned.stamps.some((s) => s.ref === body.frameStamp)) throw refuse('This stamp is not from this frame', 'stamp_mismatch');
            stamp = body.frameStamp;
          } else if (loadout?.frame_item === item && item === user.frame && owned.stamps.some((s) => s.ref === loadout.frame_stamp_ref)) {
            stamp = loadout.frame_stamp_ref;
          } else {
            // Written at equip time, so every reader shows the same stamp: the newest that granted this frame.
            stamp = owned.stamps[0]?.ref ?? null;
          }
        } else if (body.frameStamp) {
          throw refuse('Store frames have no stamp', 'stamp_mismatch');
        }
        await tx`
          UPDATE users SET avatar_customization = jsonb_set(COALESCE(avatar_customization, '{}'::jsonb), '{frame}', to_jsonb(${item}::text)), updated_at = now()
          WHERE id = ${userId}`;
        await tx`UPDATE user_profile_loadouts SET frame_item = ${item}, frame_stamp_ref = ${stamp}, updated_at = now() WHERE user_id = ${userId}`;
      }
    }

    if (body.title !== undefined || body.pins !== undefined) {
      const records = await earnedRecords(userId, { q: rawTx });
      if (body.title !== undefined) {
        if (body.title === null) {
          await tx`UPDATE user_profile_loadouts SET title_id = NULL, title_ref = NULL, updated_at = now() WHERE user_id = ${userId}`;
        } else {
          const title = body.title;
          if (!ownedTitles(records).some((t) => t.id === title.id && t.ref === title.ref)) {
            throw new AppError('You have not earned this title', 400, ErrorCode.NOT_OWNED, { slot: 'title', itemId: title.id });
          }
          await tx`UPDATE user_profile_loadouts SET title_id = ${title.id}, title_ref = ${title.ref}, updated_at = now() WHERE user_id = ${userId}`;
        }
      }
      if (body.pins !== undefined) {
        const refs = earnedRefs(records);
        if (new Set(body.pins).size !== body.pins.length || body.pins.some((p) => !refs.has(p))) throw refuse('Pins must be distinct badges you hold', 'invalid_pin');
        await tx`UPDATE user_profile_loadouts SET pinned_badges = ${body.pins}::text[], updated_at = now() WHERE user_id = ${userId}`;
      }
    }

    if (body.stadium !== undefined) {
      const stadium = body.stadium;
      if (stadium !== null && !(await ownedStadiums(userId, rawTx)).includes(stadium)) {
        throw new AppError('You do not own this item', 400, ErrorCode.NOT_OWNED, { slot: 'stadium', itemId: stadium });
      }
      await tx`UPDATE user_profile_loadouts SET stadium_item = ${stadium}, updated_at = now() WHERE user_id = ${userId}`;
    }
  });
  return getIdentityLoadout(userId);
}

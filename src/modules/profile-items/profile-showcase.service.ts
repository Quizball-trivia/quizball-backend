import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/errors.js';
import { usersRepo } from '../users/users.repo.js';
import { usersService } from '../users/users.service.js';
import { sql } from '../../db/index.js';
import { DEFAULT_PIN } from '../badges/badges.compose.js';
import { playStatsFor, type PlayStats } from '../play-time/play-time.service.js';
import {
  buildCollection,
  COLLECTION_SLOTS,
  filterEntries,
  resolveShowcase,
  summarize,
  type CollectionEntry,
  type CollectionSummary,
} from './collection.js';
import {
  assertProfileEnabled,
  canView,
  isProfileEnabled,
  profileSettings,
  writeProfileSettings,
  type ProfileSettings,
  type ProfileSettingsBody,
  type Visibility,
} from './profile-privacy.js';

/**
 * The Season 3 profile reads (changelog 4b27): a member's Collection (+ Showcase) and play-time Stats, each behind the
 * member's own visibility choice, checked on every request; the member's settings. A member's collection is built at
 * most once a minute per server (it holds nothing per viewer); what the viewer owns is read per request.
 */

export const collectionQuerySchema = z.object({
  slot: z.enum(COLLECTION_SLOTS).optional(),
  filter: z.enum(['all', 'rare', 'earned']).default('all'),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
  limit: z.coerce.number().int().min(0).max(60).default(48),
});
export type CollectionQuery = z.infer<typeof collectionQuerySchema>;

export interface CollectionResponse {
  visibility: Visibility;
  visible: boolean;
  summary: CollectionSummary | null;
  showcase: CollectionEntry[];
  /** The member's own picks (own profile only; null = the default rarest). */
  picked: string[] | null;
  items: CollectionEntry[];
  nextOffset: number | null;
}

export interface PlayStatsResponse extends Partial<PlayStats> {
  visibility: Visibility;
  visible: boolean;
}

const BUILT_MS = 60_000;
const BUILT_MAX = 300;
const built = new Map<string, { at: number; entries: CollectionEntry[] }>();
export const resetCollectionCacheForTests = (): void => built.clear();

/** Own reads keep it 10 s (a purchase shows soon); others' a minute; `fresh` (validating a write) rebuilds. */
const OWN_MS = 10_000;

async function entriesOf(userId: string, isAi: boolean, opts: { fresh?: boolean; own?: boolean } = {}): Promise<CollectionEntry[]> {
  const hit = built.get(userId);
  if (!opts.fresh && hit && Date.now() - hit.at < (opts.own ? OWN_MS : BUILT_MS)) return hit.entries;
  const entries = await buildCollection(userId, { isAi });
  if (built.size >= BUILT_MAX) built.delete(built.keys().next().value!);
  built.set(userId, { at: Date.now(), entries });
  return entries;
}

/** The profile owner as the viewer may see them: a visible member (no guests, partners, inactive accounts). */
async function target(viewerId: string, userId: string): Promise<{ isAi: boolean; banned: boolean }> {
  if (viewerId !== userId) await usersService.assertPublicUserVisible(userId);
  const user = await usersRepo.getById(userId);
  if (!user) throw new AppError('User not found', 404, ErrorCode.NOT_FOUND);
  return { isAi: Boolean(user.is_ai), banned: Boolean(user.is_banned) };
}

async function viewerOwned(viewerId: string, entries: readonly CollectionEntry[]): Promise<Set<string>> {
  const slugs = entries.filter((e) => e.kind === 'item').map((e) => e.key.slice(2));
  if (slugs.length === 0) return new Set();
  const rows = await sql<Array<{ slug: string }>>`
    SELECT p.slug FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
    WHERE ui.user_id = ${viewerId} AND p.slug = ANY(${slugs}::text[])`;
  return new Set(rows.map((r) => `p:${r.slug}`));
}

const hidden = (visibility: Visibility): CollectionResponse => ({ visibility, visible: false, summary: null, showcase: [], picked: null, items: [], nextOffset: null });

export async function collectionFor(viewerId: string, rawUserId: string, query: CollectionQuery): Promise<CollectionResponse> {
  assertProfileEnabled();
  const userId = rawUserId.toLowerCase();
  const who = await target(viewerId, userId);
  const settings = await profileSettings(userId);
  const own = viewerId === userId;
  if (who.banned && !own) return hidden(settings.collectionVisibility);
  if (!(await canView(viewerId, userId, settings.collectionVisibility))) return hidden(settings.collectionVisibility);
  const entries = await entriesOf(userId, who.isAi, { own });
  const page = filterEntries(entries, query.filter, query.slot ?? null);
  const items = page.slice(query.offset, query.offset + query.limit);
  const showcase = resolveShowcase(entries, settings.showcase);
  const mine = own ? null : await viewerOwned(viewerId, [...items, ...showcase]);
  const mark = (e: CollectionEntry): CollectionEntry => (e.kind === 'item' ? { ...e, viewerOwns: own || mine!.has(e.key) } : e);
  return {
    visibility: settings.collectionVisibility,
    visible: true,
    summary: summarize(entries),
    showcase: showcase.map(mark),
    picked: own ? settings.showcase : null,
    items: items.map(mark),
    nextOffset: query.offset + query.limit < page.length && query.limit > 0 ? query.offset + query.limit : null,
  };
}

export async function playStatsResponse(viewerId: string, rawUserId: string): Promise<PlayStatsResponse> {
  assertProfileEnabled();
  const userId = rawUserId.toLowerCase();
  const who = await target(viewerId, userId);
  const settings = await profileSettings(userId);
  const own = viewerId === userId;
  if ((who.banned && !own) || !(await canView(viewerId, userId, settings.statsVisibility))) {
    return { visibility: settings.statsVisibility, visible: false };
  }
  return { visibility: settings.statsVisibility, visible: true, ...(await playStatsFor(userId)) };
}

export async function getProfileSettings(userId: string): Promise<ProfileSettings> {
  assertProfileEnabled();
  return profileSettings(userId);
}

/** Saves visibility and/or the showcase; showcase keys must be things the member owns now (duplicates refused). */
export async function setProfileSettings(userId: string, body: ProfileSettingsBody): Promise<ProfileSettings> {
  assertProfileEnabled();
  if (body.showcase) {
    if (new Set(body.showcase).size !== body.showcase.length) throw new AppError('Showcase items must be distinct', 400, ErrorCode.VALIDATION_ERROR);
    const user = await usersRepo.getById(userId);
    const keys = new Set((await entriesOf(userId, Boolean(user?.is_ai), { fresh: true })).map((e) => e.key));
    const missing = body.showcase.find((k) => !keys.has(k));
    if (missing) throw new AppError('You do not own this item', 400, ErrorCode.NOT_OWNED, { slot: 'showcase', itemId: missing });
  }
  await writeProfileSettings(userId, body.showcase && body.showcase.length === 0 ? { ...body, showcase: null } : body);
  return profileSettings(userId);
}

/**
 * The public badge cabinet (GET /users/:id/badges) follows the Collection's visibility: a viewer who may not see the
 * Collection gets only the 3 pinned badges (already public on every profile), no count. Off with the flag.
 */
export async function cabinetHiddenFrom(viewerId: string, rawUserId: string): Promise<{ pins: string[] } | null> {
  if (!isProfileEnabled()) return null;
  const userId = rawUserId.toLowerCase();
  if (viewerId === userId) return null;
  const settings = await profileSettings(userId);
  if (await canView(viewerId, userId, settings.collectionVisibility)) return null;
  const [row] = await sql<Array<{ pinned_badges: string[] | null }>>`SELECT pinned_badges FROM user_profile_loadouts WHERE user_id = ${userId}`;
  return { pins: row?.pinned_badges ?? [DEFAULT_PIN] };
}

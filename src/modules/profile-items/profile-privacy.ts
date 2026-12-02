import { z } from 'zod';
import { config } from '../../core/config.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { friendsRepo } from '../friends/friends.repo.js';

/**
 * Who may see a member's Collection (with the Showcase) and play-time Stats (changelog 4b27). Each is Everyone (the
 * default), Friends or Only me, chosen by the member; checked on every request, never cached per viewer. The member
 * always sees their own.
 */

export const VISIBILITIES = ['everyone', 'friends', 'only_me'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export interface ProfileSettings {
  collectionVisibility: Visibility;
  statsVisibility: Visibility;
  /** Collection keys picked to show first, in order (null: the rarest, chosen by the server). */
  showcase: string[] | null;
}

export const DEFAULT_SETTINGS: ProfileSettings = { collectionVisibility: 'everyone', statsVisibility: 'everyone', showcase: null };

export const SHOWCASE_MAX = 5;
export const showcaseKeySchema = z.string().min(3).max(160).regex(/^(p:[a-z0-9_]+|t:[a-z0-9_]+\|(grant|event|legacy):[A-Za-z0-9_-]+|b:(grant|event|legacy):[A-Za-z0-9_-]+)$/);

export const profileSettingsBodySchema = z
  .object({
    collectionVisibility: z.enum(VISIBILITIES).optional(),
    statsVisibility: z.enum(VISIBILITIES).optional(),
    showcase: z.array(showcaseKeySchema).max(SHOWCASE_MAX).nullable().optional(),
  })
  .strict()
  .refine((b) => b.collectionVisibility !== undefined || b.statsVisibility !== undefined || b.showcase !== undefined, { message: 'Nothing to change' });
export type ProfileSettingsBody = z.infer<typeof profileSettingsBodySchema>;

export const isProfileEnabled = (): boolean => config.SEASON3_PROFILE_ENABLED;

export function assertProfileEnabled(): void {
  if (!isProfileEnabled()) throw new AppError('The Season 3 profile is switched off', 403, ErrorCode.FEATURE_DISABLED);
}

const asVisibility = (v: unknown): Visibility => ((VISIBILITIES as readonly unknown[]).includes(v) ? (v as Visibility) : 'everyone');

export async function profileSettings(userId: string): Promise<ProfileSettings> {
  const [row] = await sql<Array<{ collection_visibility: string; stats_visibility: string; showcase: string[] | null }>>`
    SELECT collection_visibility, stats_visibility, showcase FROM user_profile_loadouts WHERE user_id = ${userId}`;
  if (!row) return { ...DEFAULT_SETTINGS };
  return { collectionVisibility: asVisibility(row.collection_visibility), statsVisibility: asVisibility(row.stats_visibility), showcase: row.showcase };
}

/** Can `viewerId` see what `ownerId` shows under `visibility`? */
export async function canView(viewerId: string | null, ownerId: string, visibility: Visibility): Promise<boolean> {
  if (viewerId === ownerId) return true;
  if (visibility === 'everyone') return true;
  if (visibility === 'only_me' || !viewerId) return false;
  return friendsRepo.friendshipExists(viewerId, ownerId);
}

/** Writes only the given fields (a new row starts from the defaults). The showcase is checked by the caller. */
export async function writeProfileSettings(userId: string, body: ProfileSettingsBody): Promise<void> {
  const has = (k: keyof ProfileSettingsBody) => body[k] !== undefined;
  await sql`
    INSERT INTO user_profile_loadouts (user_id, collection_visibility, stats_visibility, showcase, updated_at)
    VALUES (${userId}, ${body.collectionVisibility ?? 'everyone'}, ${body.statsVisibility ?? 'everyone'}, ${body.showcase ?? null}::text[], now())
    ON CONFLICT (user_id) DO UPDATE SET
      collection_visibility = CASE WHEN ${has('collectionVisibility')}::boolean THEN EXCLUDED.collection_visibility ELSE user_profile_loadouts.collection_visibility END,
      stats_visibility = CASE WHEN ${has('statsVisibility')}::boolean THEN EXCLUDED.stats_visibility ELSE user_profile_loadouts.stats_visibility END,
      showcase = CASE WHEN ${has('showcase')}::boolean THEN EXCLUDED.showcase ELSE user_profile_loadouts.showcase END,
      updated_at = now()`;
}

import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { claimBodySchema, seenBodySchema } from './unlocks.schemas.js';

const nameSchema = z.record(z.string());

const unlockEntrySchema = z.object({
  key: z.string(),
  kind: z.enum(['item', 'title', 'badge']),
  slot: z.enum(['frame', 'jersey', 'kit', 'ball', 'celebration', 'card_animation', 'tifo', 'stadium', 'title', 'badge', 'style']),
  owned: z.boolean(),
  part: z.string().optional(),
  itemId: z.string().optional(),
  name: nameSchema.optional(),
  rarity: z.enum(['starter', 'common', 'rare', 'epic', 'legendary', 'iconic']).nullable(),
  earnedOnly: z.boolean(),
  acquire: z.enum(['buy', 'earn', 'both']).optional(),
  path: z.object({
    source: z.enum(['badge', 'road', 'season_tier', 'event', 'ranked_wins']),
    badge: z.string().optional(),
    wins: z.number().int().optional(),
    grade: z.number().int().optional(),
    target: z.number().int().nullable(),
    level: z.number().int().optional(),
    season: z.number().int().optional(),
    tier: z.string().optional(),
    event: z.string().optional(),
    place: z.number().int().optional(),
  }).nullable().optional(),
  title: z.object({ id: z.string(), seal: z.enum(['bronze', 'silver', 'gold', 'animated']), params: z.record(z.string()) }).optional(),
  badge: z.object({ ref: z.string(), badge: z.string(), family: z.string(), grade: z.number().int(), params: z.record(z.string()) }).optional(),
});

export const unlockEventSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['item', 'badge', 'title']),
  ref: z.string(),
  createdAt: z.string(),
  display: z.object({
    slug: z.string().optional(),
    slot: z.string().optional(),
    itemId: z.string().optional(),
    rarity: z.string().nullable().optional(),
    name: nameSchema.optional(),
    source: z.string().nullable().optional(),
    badge: z.string().optional(),
    grade: z.number().int().optional(),
    scope: z.string().optional(),
    titleId: z.string().optional(),
    titleRef: z.string().optional(),
  }),
  entry: unlockEntrySchema,
});

export const unlockClaimResponseSchema = z.object({
  enabled: z.boolean(),
  claimToken: z.string().uuid().nullable(),
  expiresAt: z.string().nullable(),
  expiresInMs: z.number().int(),
  events: z.array(unlockEventSchema),
});
export const unlockPendingResponseSchema = z.object({ enabled: z.boolean(), count: z.number().int() });
export const unlockSeenResponseSchema = z.object({ enabled: z.boolean(), seen: z.number().int() });

const common = { tags: ['Unlocks'], security: [{ bearerAuth: [] }] };
const errors = {
  401: { description: 'Not signed in', schema: errorResponseSchema },
  403: { description: 'Guests have no unlocks', schema: errorResponseSchema },
};

export function registerUnlocksOpenApi(registry: OpenAPIRegistry): void {
  registerEndpoint(registry, {
    ...common, method: 'get', path: '/api/v1/unlocks/pending-count',
    summary: 'How many unseen unlocks wait for the caller (capped at 20)',
    responses: { 200: { description: 'Count ({ enabled: false, count: 0 } while switched off)', schema: unlockPendingResponseSchema }, ...errors },
  });
  registerEndpoint(registry, {
    ...common, method: 'post', path: '/api/v1/unlocks/claim',
    summary: 'Claims up to `limit` (default 5) unseen unlocks for this device, oldest first; a claim older than 2 minutes may be taken again',
    body: claimBodySchema,
    responses: {
      200: { description: 'The claimed unlocks with this claim\'s token and expiry ({ enabled: false, events: [] } while switched off)', schema: unlockClaimResponseSchema },
      422: { description: 'Invalid body', schema: errorResponseSchema },
      ...errors,
    },
  });
  registerEndpoint(registry, {
    ...common, method: 'post', path: '/api/v1/unlocks/seen',
    summary: "Marks the caller's unlocks seen that this claim token still holds while its 2-minute lease runs (other members' ids, rows another device has claimed since and expired leases change nothing)",
    body: seenBodySchema,
    responses: {
      200: { description: 'How many were marked now', schema: unlockSeenResponseSchema },
      422: { description: 'Invalid body', schema: errorResponseSchema },
      ...errors,
    },
  });
}

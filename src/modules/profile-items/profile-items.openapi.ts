import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { cardAnimationBodySchema } from './profile-items.service.js';
import { zoneQuoteParamsSchema } from '../zone-items/zone-items.service.js';
import { zoneQuoteResponseSchema } from '../zone-items/zone-items.openapi.js';
import { badgeSummarySchema } from '../badges/badges.schemas.js';
import { userIdParamSchema } from '../users/users.schemas.js';
import { COLLECTION_SLOTS } from './collection.js';
import { profileSettingsBodySchema } from './profile-privacy.js';
import { collectionQuerySchema } from './profile-showcase.service.js';

export const cardAnimationLockerResponseSchema = z.object({
  enabled: z.boolean(),
  owned: z.array(z.string()),
  default: z.string(),
  equipped: z.string(),
  on: z.boolean(),
});

export function registerProfileItemsOpenApi(registry: OpenAPIRegistry): void {
  registry.register('CardAnimationLockerResponse', cardAnimationLockerResponseSchema);
  const common = {
    401: { description: 'Not signed in', schema: errorResponseSchema },
    403: { description: 'Not a member account (CAPABILITY_REQUIRED)', schema: errorResponseSchema },
  };
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/profile-items/card-animations',
    summary: "The caller's card animations: owned, picked, and the Animate-my-card switch",
    tags: ['Profile items'],
    security: [{ bearerAuth: [] }],
    responses: { 200: { description: 'Card animations', schema: cardAnimationLockerResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'put',
    path: '/api/v1/profile-items/card-animations',
    summary: 'Pick a card animation (null = the free default) and/or switch it on or off',
    tags: ['Profile items'],
    security: [{ bearerAuth: [] }],
    body: cardAnimationBodySchema,
    responses: {
      200: { description: 'Card animations after the change', schema: cardAnimationLockerResponseSchema },
      400: { description: 'Animation not owned (not_owned) or invalid body', schema: errorResponseSchema },
      ...common,
      // 403 also: feature_disabled when SEASON3_ITEMS_ENABLED is off.
    },
  });
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/profile-items/quote/{slug}',
    summary: 'What a profile item costs this account now (bundles: 25 % off the items not owned yet)',
    tags: ['Profile items'],
    security: [{ bearerAuth: [] }],
    pathParams: zoneQuoteParamsSchema,
    responses: {
      200: { description: 'Quote', schema: zoneQuoteResponseSchema },
      404: { description: 'Not a game item on sale, or items switched off', schema: errorResponseSchema },
      409: { description: 'A bundle item is off sale (item_unavailable)', schema: errorResponseSchema },
      ...common,
    },
  });
}

const visibility = z.enum(['everyone', 'friends', 'only_me']);
const rarity = z.enum(['starter', 'common', 'rare', 'epic', 'legendary', 'iconic']);
export const collectionEntrySchema = z.object({
  key: z.string(),
  kind: z.enum(['item', 'title', 'badge']),
  slot: z.enum(COLLECTION_SLOTS),
  part: z.string().optional(),
  itemId: z.string().optional(),
  name: z.record(z.string(), z.string()).optional(),
  rarity: rarity.nullable(),
  earnedOnly: z.boolean(),
  acquire: z.enum(['buy', 'earn', 'both']).optional(),
  ownedShare: z.object({ pct: z.number(), below: z.boolean(), owners: z.number().int() }).nullable().optional(),
  serial: z.object({ no: z.number().int(), of: z.number().int().nullable(), season: z.number().int().nullable() }).nullable().optional(),
  path: z.object({
    source: z.enum(['badge', 'road', 'season_tier', 'event']),
    badge: z.string().optional(),
    grade: z.number().int().optional(),
    target: z.number().int().nullable(),
    level: z.number().int().optional(),
    season: z.number().int().optional(),
    tier: z.string().optional(),
    event: z.string().optional(),
    place: z.number().int().optional(),
  }).nullable().optional(),
  price: z.number().int().nullable().optional(),
  title: z.object({ id: z.string(), seal: z.enum(['bronze', 'silver', 'gold', 'animated']), params: z.record(z.string(), z.string()) }).optional(),
  badge: badgeSummarySchema.optional(),
  viewerOwns: z.boolean().optional(),
});
export const collectionResponseSchema = z.object({
  visibility,
  visible: z.boolean(),
  summary: z.object({
    items: z.number().int(),
    earnedOnly: z.number().int(),
    badges: z.number().int(),
    bySlot: z.record(z.string(), z.number().int()),
  }).nullable(),
  showcase: z.array(collectionEntrySchema),
  picked: z.array(z.string()).nullable(),
  items: z.array(collectionEntrySchema),
  nextOffset: z.number().int().nullable(),
});
export const playStatsResponseSchema = z.object({
  visibility,
  visible: z.boolean(),
  rulesVersion: z.number().int().optional(),
  computedAt: z.string().nullable().optional(),
  pending: z.boolean().optional(),
  since: z.string().nullable().optional(),
  totals: z.object({ ms: z.number(), recentMs: z.number(), plays: z.number().int() }).optional(),
  mostPlayed: z.string().nullable().optional(),
  games: z.array(z.object({
    game: z.string(),
    ms: z.number(),
    recentMs: z.number(),
    plays: z.number().int(),
    wins: z.number().int(),
    decided: z.number().int(),
    lastPlayedAt: z.string(),
    bestTier: z.string().nullable(),
  })).optional(),
});
export const profileSettingsResponseSchema = z.object({
  collectionVisibility: visibility,
  statsVisibility: visibility,
  showcase: z.array(z.string()).nullable(),
});

export function registerProfileShowcaseOpenApi(registry: OpenAPIRegistry): void {
  registry.register('CollectionEntry', collectionEntrySchema);
  registry.register('CollectionResponse', collectionResponseSchema);
  registry.register('PlayStatsResponse', playStatsResponseSchema);
  registry.register('ProfileSettingsResponse', profileSettingsResponseSchema);
  const auth = {
    401: { description: 'Not signed in', schema: errorResponseSchema },
    403: { description: 'Season 3 profile switched off (feature_disabled)', schema: errorResponseSchema },
  };
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/users/{userId}/collection',
    summary: "A player's Collection (what they own) and Showcase, when their visibility lets the caller see it",
    tags: ['Users'],
    security: [{ bearerAuth: [] }],
    pathParams: userIdParamSchema,
    query: collectionQuerySchema,
    responses: { 200: { description: 'Collection (visible: false = hidden by the owner)', schema: collectionResponseSchema }, 404: { description: 'No such visible player', schema: errorResponseSchema }, ...auth },
  });
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/users/{userId}/play-stats',
    summary: "A player's hours per game (lifetime, last two weeks), plays, wins, best tier, when their visibility lets the caller see it",
    tags: ['Users'],
    security: [{ bearerAuth: [] }],
    pathParams: userIdParamSchema,
    responses: { 200: { description: 'Play stats (visible: false = hidden by the owner)', schema: playStatsResponseSchema }, 404: { description: 'No such visible player', schema: errorResponseSchema }, ...auth },
  });
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/profile-items/profile-settings',
    summary: "The caller's Collection / Stats visibility and Showcase picks",
    tags: ['Profile items'],
    security: [{ bearerAuth: [] }],
    responses: { 200: { description: 'Settings', schema: profileSettingsResponseSchema }, ...auth },
  });
  registerEndpoint(registry, {
    method: 'put',
    path: '/api/v1/profile-items/profile-settings',
    summary: 'Set Collection / Stats visibility (everyone | friends | only_me) and/or the Showcase (≤ 5 owned keys; null or [] = the rarest)',
    tags: ['Profile items'],
    security: [{ bearerAuth: [] }],
    body: profileSettingsBodySchema,
    responses: {
      200: { description: 'Settings after the change', schema: profileSettingsResponseSchema },
      400: { description: 'A showcase key not owned (not_owned) or repeated', schema: errorResponseSchema },
      ...auth,
    },
  });
}

import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { identityLoadoutBodySchema } from '../profile-items/profile-items.loadout.js';
import { badgeSummarySchema, flairSchema } from './badges.schemas.js';

const seal = z.enum(['bronze', 'silver', 'gold', 'animated']);
const ownedTitleSchema = z.object({ id: z.string(), ref: z.string(), seal, params: z.record(z.string()), validUntil: z.string().nullable() });
const frameKind = z.enum(['store', 'wl', 'season']);

export const identityLoadoutResponseSchema = z.object({
  enabled: z.boolean(),
  badgesEnabled: z.boolean(),
  frame: z.object({
    equipped: z.object({ item: z.string(), kind: frameKind, stampRef: z.string().nullable() }).nullable(),
    owned: z.array(z.object({ item: z.string(), kind: frameKind, stamps: z.array(z.object({ ref: z.string(), params: z.record(z.union([z.string(), z.number()])) })) })),
  }),
  title: z.object({ equipped: ownedTitleSchema.nullable(), owned: z.array(ownedTitleSchema) }),
  pins: z.array(z.string()),
  stadium: z.object({ equipped: z.string().nullable(), owned: z.array(z.string()) }),
});

const cabinetBadgeSchema = z.object({
  ref: z.string().nullable(),
  badge: z.string(),
  family: z.string(),
  grade: z.number().int(),
  maxGrade: z.number().int(),
  params: z.record(z.string()),
  earnedAt: z.string().nullable(),
  editions: z.array(z.object({ ref: z.string(), at: z.string().nullable(), params: z.record(z.string()) })),
  progress: z.object({ value: z.number(), target: z.number() }).nullable(),
  locked: z.boolean(),
  unseen: z.boolean(),
});

export const cabinetResponseSchema = z.object({
  enabled: z.boolean(),
  badges: z.array(cabinetBadgeSchema),
  coming: z.array(z.string()),
  tier: z.object({ grade: z.number().int(), count: z.number().int(), next: z.number().int().nullable() }),
  streak: z.object({ current: z.number().int(), best: z.number().int() }),
  almostThere: z.array(cabinetBadgeSchema),
  titles: z.object({ owned: z.array(ownedTitleSchema), locked: z.array(z.object({ id: z.string(), seal })) }),
  pins: z.array(z.string()),
});

export const newBadgesResponseSchema = z.object({
  badges: z.array(z.object({ ref: z.string(), badge: z.string(), scope: z.string(), params: z.record(z.string()), grade: z.number().int(), at: z.string() })),
});

export const publicBadgesResponseSchema = z.object({
  badges: z.array(badgeSummarySchema),
  tier: z.object({ grade: z.number().int(), count: z.number().int() }),
});

export function registerBadgesOpenApi(registry: OpenAPIRegistry): void {
  registry.register('Flair', flairSchema);
  registry.register('IdentityLoadoutResponse', identityLoadoutResponseSchema);
  registry.register('BadgeCabinetResponse', cabinetResponseSchema);
  registry.register('NewBadgesResponse', newBadgesResponseSchema);
  registry.register('PublicBadgesResponse', publicBadgesResponseSchema);
  const common = {
    401: { description: 'Not signed in', schema: errorResponseSchema },
    403: { description: 'Not a member account, or switched off (feature_disabled)', schema: errorResponseSchema },
  };
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/profile-items/loadout', tags: ['Profile items'], security: [{ bearerAuth: [] }],
    summary: "The caller's frame (+ stamp), earned title, pinned badges and home stadium, and what they own",
    responses: { 200: { description: 'Identity loadout', schema: identityLoadoutResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'put', path: '/api/v1/profile-items/loadout', tags: ['Profile items'], security: [{ bearerAuth: [] }],
    summary: 'Equip a frame (+ stamp), an earned title, up to 3 pinned badges and a home stadium (owned / earned only)',
    body: identityLoadoutBodySchema,
    responses: {
      200: { description: 'Identity loadout after the change', schema: identityLoadoutResponseSchema },
      400: { description: 'not_owned, invalid_pin, stamp_mismatch, or an invalid body', schema: errorResponseSchema },
      ...common,
    },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/badges/me', tags: ['Badges'], security: [{ bearerAuth: [] }],
    summary: "The caller's badge cabinet: earned and locked badges with progress, cabinet tier, streaks, titles, pins",
    responses: { 200: { description: 'Cabinet', schema: cabinetResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/badges/me/new', tags: ['Badges'], security: [{ bearerAuth: [] }],
    summary: 'Badges granted or raised in the last 10 minutes and not seen yet (the unlock strip)',
    responses: { 200: { description: 'New badges', schema: newBadgesResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'post', path: '/api/v1/badges/me/seen', tags: ['Badges'], security: [{ bearerAuth: [] }],
    summary: 'Mark badges seen',
    body: z.object({ refs: z.array(z.string()).min(1).max(100) }),
    responses: { 204: { description: 'Marked' }, ...common },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/users/{userId}/badges', tags: ['Badges'], security: [{ bearerAuth: [] }],
    summary: "A player's earned badges and cabinet tier",
    pathParams: z.object({ userId: z.string().uuid() }),
    responses: { 200: { description: 'Earned badges', schema: publicBadgesResponseSchema }, 404: { description: 'Not a public player', schema: errorResponseSchema }, ...common },
  });
}

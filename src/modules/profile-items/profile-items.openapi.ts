import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { cardAnimationBodySchema } from './profile-items.service.js';
import { zoneQuoteParamsSchema } from '../zone-items/zone-items.service.js';
import { zoneQuoteResponseSchema } from '../zone-items/zone-items.openapi.js';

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

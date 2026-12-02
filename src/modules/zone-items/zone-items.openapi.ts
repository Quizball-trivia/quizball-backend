import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { storeProductTypeSchema } from '../store/store.schemas.js';
import { ZONE_MATCH_HELPLINE_IDS } from '../store/store.types.js';
import { zoneLoadoutBodySchema, zoneQuoteParamsSchema } from './zone-items.service.js';

const slots = z.object({ celebration: z.string(), ball: z.string(), tifo: z.string() });

export const zoneLockerResponseSchema = z.object({
  enabled: z.boolean(),
  helplines: z.record(z.enum(ZONE_MATCH_HELPLINE_IDS), z.number().int().nonnegative()),
  owned: z.object({ celebration: z.array(z.string()), ball: z.array(z.string()), tifo: z.array(z.string()) }),
  defaults: slots,
  equipped: slots,
  starterGiftGranted: z.boolean(),
});

export const zoneQuoteResponseSchema = z.object({
  slug: z.string(),
  type: storeProductTypeSchema,
  listPrice: z.number().int(),
  price: z.number().int().nonnegative(),
  worth: z.number().int().nonnegative(),
  owned: z.boolean(),
  grants: z.array(z.object({ slug: z.string(), quantity: z.number().int().positive() })),
});

export function registerZoneItemsOpenApi(registry: OpenAPIRegistry): void {
  registry.register('ZoneLockerResponse', zoneLockerResponseSchema);
  registry.register('ZoneQuoteResponse', zoneQuoteResponseSchema);
  const common = {
    401: { description: 'Not signed in (guests too: they carry no member token)', schema: errorResponseSchema },
    403: { description: 'Not a member account (CAPABILITY_REQUIRED)', schema: errorResponseSchema },
  };
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/zone-match/locker',
    summary: "The caller's Quiz Match items (grants the starter helplines once when items are on)",
    tags: ['Zone match'],
    security: [{ bearerAuth: [] }],
    responses: { 200: { description: 'Locker', schema: zoneLockerResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'put',
    path: '/api/v1/zone-match/loadout',
    summary: 'Equip Quiz Match cosmetics (only the given slots; null = the free default)',
    tags: ['Zone match'],
    security: [{ bearerAuth: [] }],
    body: zoneLoadoutBodySchema,
    responses: {
      200: { description: 'Locker after the change', schema: zoneLockerResponseSchema },
      400: { description: 'Item not owned (not_owned) or invalid body', schema: errorResponseSchema },
      ...common,
      // 403 also: feature_disabled when SEASON3_ITEMS_ENABLED is off.
    },
  });
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/zone-match/quote/{slug}',
    summary: 'What a Quiz Match item costs this account now (bundles: 25 % off the items not owned yet)',
    tags: ['Zone match'],
    security: [{ bearerAuth: [] }],
    pathParams: zoneQuoteParamsSchema,
    responses: {
      200: { description: 'Quote', schema: zoneQuoteResponseSchema },
      404: { description: 'Not a game item on sale, or items switched off', schema: errorResponseSchema },
      409: { description: 'A pack/bundle item is off sale (item_unavailable)', schema: errorResponseSchema },
      ...common,
    },
  });
}

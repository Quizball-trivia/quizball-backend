import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { MOMENT_IDS } from './moments.constants.js';
import { momentPickBodySchema } from './moments.service.js';

export const momentSlotsResponseSchema = z.object({
  moments: z.array(z.object({ moment: z.enum(MOMENT_IDS), owned: z.array(z.string()), pick: z.string().nullable() })),
});

export function registerMomentsOpenApi(registry: OpenAPIRegistry): void {
  registry.register('MomentSlotsResponse', momentSlotsResponseSchema);
  const common = {
    401: { description: 'Not signed in', schema: errorResponseSchema },
    403: { description: 'Not a member account (CAPABILITY_REQUIRED)', schema: errorResponseSchema },
  };
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/moments',
    summary: "The caller's celebrations for the moments of the ranked games: owned and equipped, per moment",
    tags: ['Moments'],
    security: [{ bearerAuth: [] }],
    responses: { 200: { description: 'Every moment', schema: momentSlotsResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'put',
    path: '/api/v1/moments',
    summary: 'Equip a celebration for one moment (null: everything owned for it takes turns)',
    tags: ['Moments'],
    security: [{ bearerAuth: [] }],
    body: momentPickBodySchema,
    responses: {
      200: { description: 'Every moment after the change', schema: momentSlotsResponseSchema },
      400: { description: 'Not owned (not_owned) or invalid body', schema: errorResponseSchema },
      ...common,
    },
  });
}

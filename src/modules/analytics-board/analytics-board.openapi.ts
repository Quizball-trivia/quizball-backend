import '../../http/openapi/zod-init.js';
import { z } from 'zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { tileParamsSchema, tileQuerySchema } from './analytics-board.controller.js';
import { personsPageSchema, personsQuerySchema } from './analytics-board.persons.js';

const tileResultSchema = z.object({
  id: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
  note: z.string().nullable(),
  computedAt: z.string(),
});

const denied = {
  401: { description: 'Authentication required', schema: errorResponseSchema },
  403: { description: 'Admin role required', schema: errorResponseSchema },
};

export function registerAnalyticsBoardOpenApi(registry: OpenAPIRegistry): void {
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/admin/analytics/tiles',
    summary: 'Dashboard tiles the database can answer (admin)', tags: ['Admin Analytics'], security: [{ bearerAuth: [] }],
    responses: { 200: { description: 'Tile ids', schema: z.object({ ids: z.array(z.string()) }) }, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/admin/analytics/tiles/{id}',
    summary: "One dashboard tile's rows, Georgia days (admin)", tags: ['Admin Analytics'], security: [{ bearerAuth: [] }],
    pathParams: tileParamsSchema, query: tileQuerySchema,
    responses: {
      200: { description: 'Rows named like the PostHog query the tile replaces', schema: tileResultSchema },
      404: { description: 'Tile not ported yet', schema: errorResponseSchema }, ...denied,
    },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/admin/analytics/persons',
    summary: 'Persons catalog: members, playing guests or Freecroco players (admin)', tags: ['Admin Analytics'],
    security: [{ bearerAuth: [] }], query: personsQuerySchema,
    responses: { 200: { description: 'One page plus the total count', schema: personsPageSchema }, ...denied },
  });
}

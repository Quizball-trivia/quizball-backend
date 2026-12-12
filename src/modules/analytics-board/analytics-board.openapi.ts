import '../../http/openapi/zod-init.js';
import { z } from 'zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { tileParamsSchema, tileQuerySchema, tilesBatchQuerySchema } from './analytics-board.controller.js';
import { personsPageSchema, personsQuerySchema } from './analytics-board.persons.js';
import { personEventsQuerySchema, personParamsSchema } from './analytics-board.person.js';

const tileResultSchema = z.object({
  engine: z.literal('clickhouse').optional(),
  id: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
  note: z.string().nullable(),
  computedAt: z.string(),
});

const tilesBatchResultSchema = z.object({
  tiles: z.record(z.string(), tileResultSchema),
  missing: z.array(z.string()),
  errors: z.record(z.string(), z.string()),
});

const value = z.union([z.string().nullable(), z.number(), z.boolean()]);
const personDetailSchema = z.object({
  kind: z.enum(['registered', 'guest']), id: z.string(), name: z.string().nullable(), email: z.string().nullable(),
  country: z.string().nullable(), avatarUrl: z.string().nullable(), createdAt: z.string().nullable(), distinctIds: z.array(z.string()),
  linkedGuests: z.array(z.string()), identityTruncated: z.boolean(), mergedInto: z.string().nullable(), tracked: z.boolean(),
  stats: z.record(z.string(), z.union([value, z.array(z.object({ currency: z.string(), cents: z.number() }))])),
  games: z.array(z.object({ mode: z.string(), plays: z.number(), days: z.number(), lastDay: z.string() })),
  matchModes: z.array(z.object({ mode: z.string(), matches: z.number(), wins: z.number() })),
  properties: z.record(z.string(), value),
});
const personEventSchema = z.object({
  id: z.string(), at: z.string(), event: z.string(), source: z.enum(['web', 'server']), path: z.string().nullable(),
  host: z.string().nullable(), country: z.string().nullable(), browser: z.string().nullable(), os: z.string().nullable(),
  deviceType: z.string().nullable(), props: z.record(z.string(), value),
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
    method: 'get', path: '/api/v1/admin/analytics/tiles/batch',
    summary: 'Batch of dashboard tiles in one cached round-trip (admin)', tags: ['Admin Analytics'], security: [{ bearerAuth: [] }],
    query: tilesBatchQuerySchema,
    responses: {
      200: { description: 'Loaded tiles keyed by id, plus unported ids and per-tile errors', schema: tilesBatchResultSchema },
      422: { description: 'Invalid tile ids list', schema: errorResponseSchema }, ...denied,
    },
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
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/admin/analytics/persons/{kind}/{id}',
    summary: 'One person: profile, stats, games and properties (admin)', tags: ['Admin Analytics'],
    security: [{ bearerAuth: [] }], pathParams: personParamsSchema,
    responses: {
      200: { description: 'The person', schema: personDetailSchema },
      404: { description: 'No such person', schema: errorResponseSchema },
      422: { description: 'Invalid kind or id', schema: errorResponseSchema }, ...denied,
    },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/admin/analytics/persons/{kind}/{id}/events',
    summary: "One person's tracked events, newest first (admin)", tags: ['Admin Analytics'],
    security: [{ bearerAuth: [] }], pathParams: personParamsSchema, query: personEventsQuerySchema,
    responses: {
      200: { description: 'A page of events and the cursor for the next', schema: z.object({ events: z.array(personEventSchema), nextBefore: z.string().nullable(), tracked: z.boolean() }) },
      404: { description: 'No such person', schema: errorResponseSchema },
      422: { description: 'Invalid kind, id, cursor (before) or limit', schema: errorResponseSchema }, ...denied,
    },
  });
}

import '../../http/openapi/zod-init.js';
import { z } from 'zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import {
  alertsSchema, groupDetailSchema, groupParamsSchema, groupQuerySchema, groupsQuerySchema, groupsSchema, groupStateBodySchema,
  overviewQuerySchema, overviewSchema, sessionDetailSchema, sessionParamsSchema, sessionsQuerySchema, sessionsSchema,
  versionsQuerySchema, versionsSchema,
} from './app-health.schemas.js';

const denied = {
  401: { description: 'Authentication required', schema: errorResponseSchema },
  403: { description: 'Admin role required', schema: errorResponseSchema },
};
const missing = { 404: { description: 'Not found', schema: errorResponseSchema } };
const admin = { tags: ['Admin Analytics'], security: [{ bearerAuth: [] }] };
const BASE = '/api/v1/admin/analytics/app-health';

// The request schema cuts and cleans texts, which OpenAPI cannot say; this is its shape on the wire.
const step = z.array(z.union([z.number(), z.string()])).min(3).max(4).openapi({ description: '[ms since start, kind, name, extra?]' });
const wireSchema = z.object({
  v: z.literal(1),
  session: z.object({
    id: z.string().uuid(), install: z.string().uuid(), started: z.number(), platform: z.enum(['ios', 'android']), os: z.string().nullish(),
    model: z.string().nullish(), memoryMb: z.number().nullish(), appVersion: z.string(), build: z.string().nullish(), update: z.string().nullish(),
    locale: z.string().nullish(), graphics: z.string().nullish(), test: z.boolean().optional(),
  }),
  seq: z.number().int().min(0).max(1_000_000),
  steps: z.array(step).max(400),
  problems: z.array(z.object({
    id: z.string().uuid(), at: z.number(), kind: z.enum(['js_error', 'promise', 'render', 'native_crash', 'freeze', 'memory', 'exit']),
    fatal: z.boolean(), name: z.string().nullish(), message: z.string().nullish(), stack: z.string().nullish(), screen: z.string().nullish(),
    trail: z.array(step).max(40).nullish(), session: z.string().uuid(),
    version: z.object({ appVersion: z.string(), build: z.string().nullish(), update: z.string().nullish() }).nullish(),
    info: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).nullish(),
  })).max(10),
});

export function registerAppTelemetryOpenApi(registry: OpenAPIRegistry): void {
  registerEndpoint(registry, {
    method: 'post', path: '/api/v1/app/telemetry', summary: 'Steps and problems from the mobile app (signed in or out)', tags: ['App'],
    body: wireSchema,
    responses: {
      204: { description: 'Accepted, best effort; stored already if it holds a fatal problem. The app may forget the batch' },
      404: { description: 'Telemetry is switched off; the app sends nothing until its next start', schema: errorResponseSchema },
      400: { description: 'Not a telemetry batch; the app drops it', schema: errorResponseSchema },
      413: { description: 'Over 96 KB; the app drops it', schema: errorResponseSchema },
      429: { description: 'Too many batches; the app tries again later', schema: errorResponseSchema },
      503: { description: 'Not stored; the app tries again later', schema: errorResponseSchema },
    },
  });
  registerEndpoint(registry, {
    method: 'get', path: `${BASE}/overview`, summary: 'App health: sessions, crashes, screens and buttons (admin)', ...admin,
    query: overviewQuerySchema, responses: { 200: { description: 'The numbers of the window', schema: overviewSchema }, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: `${BASE}/versions`, summary: 'App versions in use, most sessions first (admin)', ...admin,
    query: versionsQuerySchema, responses: { 200: { description: 'For the version filter', schema: versionsSchema }, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: `${BASE}/problems`, summary: 'App problem groups, most players hit first (admin)', ...admin,
    query: groupsQuerySchema, responses: { 200: { description: 'One page and the total', schema: groupsSchema }, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: `${BASE}/problems/{fingerprint}`, summary: 'One app problem group with its latest occurrences (admin)', ...admin,
    pathParams: groupParamsSchema, query: groupQuerySchema,
    responses: { 200: { description: 'The group', schema: groupDetailSchema }, ...missing, ...denied },
  });
  registerEndpoint(registry, {
    method: 'put', path: `${BASE}/problems/{fingerprint}/state`, summary: 'Mark an app problem group fixed or ignored, or reopen it (admin)', ...admin,
    pathParams: groupParamsSchema, body: groupStateBodySchema, responses: { 204: { description: 'Saved' }, ...missing, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: `${BASE}/sessions`, summary: 'App sessions, newest first (admin)', ...admin,
    query: sessionsQuerySchema, responses: { 200: { description: 'One page and the cursor of the next', schema: sessionsSchema }, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: `${BASE}/sessions/{id}`, summary: 'One app session, step by step (admin)', ...admin,
    pathParams: sessionParamsSchema, responses: { 200: { description: 'The session', schema: sessionDetailSchema }, ...missing, ...denied },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/internal/ops/app-health-alerts', summary: 'App alerts due now, for the monitor that sends them', tags: ['Ops'],
    headers: z.object({ 'x-ops-report-token': z.string().openapi({ description: 'The shared ops secret' }) }),
    responses: { 200: { description: 'Alerts with a stable key each', schema: alertsSchema }, 401: denied[401] },
  });
}

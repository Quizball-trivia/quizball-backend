import '../../http/openapi/zod-init.js';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { recapSeenBodySchema, seasonHonoursResponseSchema, seasonRecapResponseSchema, seasonTeamResponseSchema } from './season-awards.api.js';

export function registerSeasonAwardsOpenApi(registry: OpenAPIRegistry): void {
  registry.register('SeasonRecapResponse', seasonRecapResponseSchema);
  registry.register('SeasonHonoursResponse', seasonHonoursResponseSchema);
  registry.register('SeasonTeamResponse', seasonTeamResponseSchema);
  const common = { 401: { description: 'Not signed in', schema: errorResponseSchema } };
  const season = z.object({ season: z.number().int().min(1) });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/users/me/season-recap', tags: ['Season awards'], security: [{ bearerAuth: [] }],
    summary: "The caller's latest published season: story while its window is open, rewards, Team of the Season spot",
    responses: { 200: { description: 'Season recap (recap null: nothing to show)', schema: seasonRecapResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'post', path: '/api/v1/users/me/season-recap/{season}/seen', tags: ['Season awards'], security: [{ bearerAuth: [] }],
    summary: 'Acknowledge the season recap (and the season board trophies shown inside it)',
    pathParams: season,
    body: recapSeenBodySchema,
    responses: { 200: { description: 'Acknowledged', schema: z.object({ acknowledged: z.boolean() }) }, 404: { description: 'Switched off', schema: errorResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/users/{userId}/season-honours', tags: ['Season awards'], security: [{ bearerAuth: [] }],
    summary: "A member's season awards, per published season (hidden when their Collection is hidden from the caller)",
    pathParams: z.object({ userId: z.string().uuid() }),
    responses: { 200: { description: 'Season honours', schema: seasonHonoursResponseSchema }, 404: { description: 'Not a public player', schema: errorResponseSchema }, ...common },
  });
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/seasons/{season}/team', tags: ['Season awards'], security: [{ bearerAuth: [] }],
    summary: 'Team of the Season: XI, bench and manager, each place a game',
    pathParams: season,
    responses: { 200: { description: 'Team of the Season', schema: seasonTeamResponseSchema }, 404: { description: 'No published team, or switched off', schema: errorResponseSchema }, ...common },
  });
}

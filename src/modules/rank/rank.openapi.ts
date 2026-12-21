import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { userGamesParams, userGamesQuery } from './rank.profile.js';

export const gameStandingSchema = z.object({
  game: z.string(),
  season: z.number().int(),
  placed: z.boolean(),
  placement: z.object({ played: z.number().int(), needed: z.number().int() }),
  rp: z.number().int().optional(),
  tier: z.string().optional(),
  peakRp: z.number().int().optional(),
  rank: z.number().int().nullable().optional(),
  total: z.number().int().nullable().optional(),
  games: z.number().int(),
  wins: z.number().int(),
  draws: z.number().int(),
  losses: z.number().int(),
  bands: z.array(z.object({ tier: z.string(), minRp: z.number().int() })),
});
export const userGamesResponseSchema = z.object({
  viewerId: z.string().uuid().describe('The caller this answer was decided for'),
  visibility: z.enum(['everyone', 'friends', 'only_me']),
  visible: z.boolean(),
  season: z.number().int().nullable(),
  games: z.array(gameStandingSchema),
});

export function registerRankOpenApi(registry: OpenAPIRegistry): void {
  registry.register('GameStanding', gameStandingSchema);
  registry.register('UserGamesResponse', userGamesResponseSchema);
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/rank/users/{id}/games',
    summary: "A player's standing in every ranked game of a season (the open one by default), when their Stats visibility lets the caller see it",
    description: 'Open season: every game whose ranked queue is open now, played or not. A finished season (`season`): the games played in it. Empty `games` while no season is open or no game is switched on.',
    tags: ['Rank'],
    security: [{ bearerAuth: [] }],
    pathParams: userGamesParams,
    query: userGamesQuery,
    responses: {
      200: { description: 'Standings (visible: false = hidden by the owner, or the player is banned)', schema: userGamesResponseSchema },
      401: { description: 'Not signed in', schema: errorResponseSchema },
      403: { description: 'Season 3 profile switched off (feature_disabled)', schema: errorResponseSchema },
      404: { description: 'No such visible player', schema: errorResponseSchema },
      422: { description: 'Not a uuid, or a bad season number', schema: errorResponseSchema },
    },
  });
}

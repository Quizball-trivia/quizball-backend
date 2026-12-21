import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import { doneTodayResponseSchema, favouritesBodySchema, favouritesResponseSchema, historyParamsSchema, historyResponseSchema } from './play.schemas.js';

const common = { tags: ['Play'], security: [{ bearerAuth: [] }] };
const errors = {
  401: { description: 'Not signed in', schema: errorResponseSchema },
  403: { description: 'Guests keep favourites in their browser', schema: errorResponseSchema },
  404: { description: 'Switched off (feature_disabled)', schema: errorResponseSchema },
  409: { description: 'X-Expected-User names another account (account_mismatch)', schema: errorResponseSchema },
};

export function registerPlayOpenApi(registry: OpenAPIRegistry): void {
  registry.register('PlayFavouritesResponse', favouritesResponseSchema);
  registry.register('PlayDoneTodayResponse', doneTodayResponseSchema);
  registry.register('PlayHistoryResponse', historyResponseSchema);
  registerEndpoint(registry, {
    ...common, method: 'get', path: '/api/v1/play/favourites',
    summary: "The caller's pinned Play page games, in order (updatedAt null until a list was first saved)",
    responses: { 200: { description: 'The list', schema: favouritesResponseSchema }, ...errors },
  });
  registerEndpoint(registry, {
    ...common, method: 'put', path: '/api/v1/play/favourites',
    summary: "Replaces the caller's pinned games (at most 30, each once, known Play page games only)",
    body: favouritesBodySchema,
    responses: {
      200: { description: 'The saved list', schema: favouritesResponseSchema },
      422: { description: 'Invalid body: too many, a duplicate or an unknown game', schema: errorResponseSchema },
      ...errors,
      409: { description: 'onlyIfNew and the account already saved a list (CONFLICT), or account_mismatch', schema: errorResponseSchema },
    },
  });
  registerEndpoint(registry, {
    ...common, method: 'get', path: '/api/v1/play/done-today',
    summary: 'The daily run games (Minuto, Pistas, Draft…) the caller finished on today\'s Buenos Aires day; classic Daily Challenges are not included',
    responses: { 200: { description: 'Today and the finished games', schema: doneTodayResponseSchema }, ...errors },
  });
  registerEndpoint(registry, {
    ...common, method: 'get', path: '/api/v1/play/history/{game}',
    summary: "The caller's record in one game by its Play card slug: solo runs, online (queue) and friend matches, the latest plays",
    pathParams: historyParamsSchema,
    responses: { 200: { description: 'The record (null per mode never played)', schema: historyResponseSchema }, ...errors, 404: { description: 'Switched off (feature_disabled), or a game with no record (NOT_FOUND)', schema: errorResponseSchema }, 422: { description: 'A malformed game slug', schema: errorResponseSchema } },
  });
}

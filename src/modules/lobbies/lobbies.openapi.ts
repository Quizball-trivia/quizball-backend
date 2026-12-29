import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import {
  inviteRoomParamSchema,
  inviteRoomResponseSchema,
  listPublicLobbiesQuerySchema,
  listPublicLobbiesResponseSchema,
} from './lobbies.schemas.js';

export function registerLobbiesOpenApi(registry: OpenAPIRegistry): void {
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/lobbies/public',
    summary: 'List public lobbies',
    tags: ['Lobbies'],
    security: [{ bearerAuth: [] }],
    query: listPublicLobbiesQuerySchema,
    responses: {
      200: { description: 'Public lobby list', schema: listPublicLobbiesResponseSchema },
      401: { description: 'Authentication required', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/lobbies/invite/{code}',
    summary: 'Who made a friend room and which game it plays',
    tags: ['Lobbies'],
    pathParams: inviteRoomParamSchema,
    responses: {
      200: { description: 'The room; state "unknown" for a code without one', schema: inviteRoomResponseSchema },
      429: { description: 'Too many requests', schema: errorResponseSchema },
    },
  });
}

import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';

const equipSchema = z.object({
  method: z.literal('PUT'),
  path: z.enum(['/api/v1/zone-match/loadout', '/api/v1/profile-items/loadout', '/api/v1/profile-items/card-animations']),
  body: z.record(z.unknown()),
});

export const roadRewardSchema = z.object({
  key: z.string(),
  kind: z.enum(['skin', 'title', 'badge', 'coins', 'helpline']),
  state: z.enum(['locked', 'earned', 'pass']),
  owed: z.boolean(),
  slug: z.string().optional(),
  game: z.enum(['zone_match', 'profile']).optional(),
  slot: z.enum(['ball', 'tifo', 'celebration', 'card_animation', 'frame', 'stadium']).optional(),
  itemId: z.string().optional(),
  titleId: z.string().optional(),
  grade: z.number().int().optional(),
  coins: z.number().int().optional(),
  helpline: z.enum(['fifty', 'fans', 'freeze', 'second']).optional(),
  swapped: z.boolean().optional(),
  ref: z.string().nullable().optional(),
  equip: equipSchema.nullable().optional(),
});

export const seasonRoadResponseSchema = z.union([
  z.object({ enabled: z.literal(false) }),
  z.object({
    enabled: z.literal(true),
    seasonId: z.number().int().nullable(),
    roadSeason: z.number().int().nullable(),
    xp: z.number().int(),
    level: z.number().int(),
    maxLevel: z.number().int(),
    levelXp: z.number().int(),
    nextLevelXp: z.number().int().nullable(),
    complete: z.boolean(),
    passOwned: z.boolean(),
    coinPass: z.object({ slug: z.string(), price: z.number().int().positive() }).optional(),
    levels: z.array(z.object({ level: z.number().int(), xp: z.number().int(), rewards: z.array(roadRewardSchema) })),
  }),
]);

export function registerSeasonRoadOpenApi(registry: OpenAPIRegistry): void {
  registerEndpoint(registry, {
    method: 'get', path: '/api/v1/season-road/me', tags: ['Season Road'], security: [{ bearerAuth: [] }],
    summary: "The caller's Season Road: Season XP, level, every level's rewards with their state and how to equip them",
    responses: {
      200: { description: 'Season Road ({ enabled: false } while switched off)', schema: seasonRoadResponseSchema },
      401: { description: 'Not signed in', schema: errorResponseSchema },
      403: { description: 'Guests have no Season Road', schema: errorResponseSchema },
    },
  });
}

import '../../http/openapi/zod-init.js';
import { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { errorResponseSchema } from '../../http/openapi/common-schemas.js';
import { registerEndpoint } from '../../http/openapi/register-endpoint.js';
import {
  adminDailyChallengeCategoryOptionSchema,
  completeDailyChallengeBodySchema,
  passChainLinkBodySchema,
  passChainLinkResponseSchema,
  statSniperLeaderboardResponseSchema,
  completeDailyChallengeResponseSchema,
  dailyChallengeConfigResponseSchema,
  dailyComebackStateResponseSchema,
  dailyChallengeMetadataSchema,
  dailyChallengeParamSchema,
  dailyChallengeSessionResponseSchema,
  dailyChallengeSettingsSchema,
  listAdminDailyChallengesResponseSchema,
  listDailyChallengesResponseSchema,
  resetDailyChallengeResponseSchema,
  setDailyComebackReminderBodySchema,
  setDailyComebackReminderResponseSchema,
  updateDailyChallengeConfigSchema,
} from './daily-challenges.schemas.js';

const dailyChallengeLocaleOpenApiQuerySchema = z.object({
  locale: z.string().min(2).max(16).optional(),
});

const placesSchema = z.number().int().min(0).max(5);
const localContentTodayResponseSchema = z.object({
  country: z.string().nullable(),
  games: z.object({ moneyDrop: placesSchema, careerPath: placesSchema, missingXi: placesSchema, countdown: placesSchema }),
  /** The dailies whose whole day is the country's own for whoever starts now ('grid-daily', 'tenable', 'football-race'). Missing: none. */
  days: z.array(z.string()).optional(),
  /** How many pairs of today's Played for Both are the country's own for whoever starts now. Missing: none. */
  pairs: z.number().int().min(1).max(3).optional(),
});

export function registerDailyChallengesOpenApi(registry: OpenAPIRegistry): void {
  const dailyChallengeSettingsOpenApiSchema = dailyChallengeSettingsSchema.openapi('DailyChallengeSettings');
  const adminDailyChallengeCategoryOptionOpenApiSchema = adminDailyChallengeCategoryOptionSchema.openapi('AdminDailyChallengeCategoryOption');
  const adminDailyChallengeConfigResponseOpenApiSchema = dailyChallengeConfigResponseSchema.openapi('AdminDailyChallengeConfigResponse');

  registry.register('DailyChallengeMetadata', dailyChallengeMetadataSchema.openapi('DailyChallengeMetadata'));
  registry.register('DailyChallengeSettings', dailyChallengeSettingsOpenApiSchema);
  registry.register('AdminDailyChallengeCategoryOption', adminDailyChallengeCategoryOptionOpenApiSchema);
  registry.register('DailyChallengeSessionResponse', dailyChallengeSessionResponseSchema.openapi('DailyChallengeSessionResponse'));
  registry.register('CompleteDailyChallengeResponse', completeDailyChallengeResponseSchema.openapi('CompleteDailyChallengeResponse'));
  registry.register('DailyComebackStateResponse', dailyComebackStateResponseSchema.openapi('DailyComebackStateResponse'));
  registry.register('SetDailyComebackReminderResponse', setDailyComebackReminderResponseSchema.openapi('SetDailyComebackReminderResponse'));
  registry.register('ResetDailyChallengeResponse', resetDailyChallengeResponseSchema.openapi('ResetDailyChallengeResponse'));
  registry.register('AdminDailyChallengeConfigResponse', adminDailyChallengeConfigResponseOpenApiSchema);

  registry.register('LocalContentTodayResponse', localContentTodayResponseSchema.openapi('LocalContentTodayResponse'));
  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/local-content/me',
    summary: 'How many places of today\'s solo games are the player\'s country\'s own (0 while switched off). Without an account: of the country of the address, and a game above 0 is open for guests',
    tags: ['Daily Challenges'],
    responses: {
      200: { description: 'The country, only while it is switched on for this player, and the number of places per game', schema: localContentTodayResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/daily-challenges',
    summary: 'List active daily challenges for the current user',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    query: dailyChallengeLocaleOpenApiQuerySchema,
    responses: {
      200: { description: 'Active daily challenge lineup', schema: listDailyChallengesResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/daily-challenges/{challengeType}/session',
    summary: 'Create a playable daily challenge session',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    pathParams: dailyChallengeParamSchema,
    query: dailyChallengeLocaleOpenApiQuerySchema,
    responses: {
      200: { description: 'Daily challenge session payload', schema: dailyChallengeSessionResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Challenge not available', schema: errorResponseSchema },
      409: { description: 'Already completed or content unavailable', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/daily-challenges/comeback',
    summary: 'Get server-authoritative Daily comeback streak and reminder state',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Projected streak, bonus, and reminder availability', schema: dailyComebackStateResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'put',
    path: '/api/v1/daily-challenges/comeback/reminder',
    summary: 'Schedule or cancel the next Daily Challenge reminder',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    body: setDailyComebackReminderBodySchema,
    responses: {
      200: { description: 'Reminder state updated', schema: setDailyComebackReminderResponseSchema },
      400: { description: 'Daily reminders are not enabled', schema: errorResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/daily-challenges/stat-sniper/leaderboard',
    summary: "Today's most accurate Stat Sniper players and the caller's rank",
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Leaderboard for the current challenge day', schema: statSniperLeaderboardResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/daily-challenges/pass-chain/link',
    summary: 'Validate one typed link in a Pass Chain puzzle',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    body: passChainLinkBodySchema,
    responses: {
      200: { description: 'Link verdict', schema: passChainLinkResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Puzzle not found', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'post',
    path: '/api/v1/daily-challenges/{challengeType}/complete',
    summary: 'Complete a daily challenge for the day',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    pathParams: dailyChallengeParamSchema,
    body: completeDailyChallengeBodySchema,
    responses: {
      200: { description: 'Completion recorded and rewards granted', schema: completeDailyChallengeResponseSchema },
      422: { description: 'Invalid completion (e.g. FIFA Cards outcomes missing, unknown or duplicate, or no set served today)', schema: errorResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      404: { description: 'Challenge not available', schema: errorResponseSchema },
      409: { description: 'Already completed today', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'delete',
    path: '/api/v1/daily-challenges/dev/{challengeType}/reset',
    summary: 'Reset today completion for a daily challenge (dev-only)',
    tags: ['Daily Challenges'],
    security: [{ bearerAuth: [] }],
    pathParams: dailyChallengeParamSchema,
    responses: {
      200: { description: 'Today completion reset', schema: resetDailyChallengeResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Not allowed to use dev reset', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'get',
    path: '/api/v1/admin/daily-challenges',
    summary: 'List daily challenge CMS configs',
    tags: ['Admin Daily Challenges'],
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Admin daily challenge configs', schema: listAdminDailyChallengesResponseSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Insufficient permissions', schema: errorResponseSchema },
    },
  });

  registerEndpoint(registry, {
    method: 'put',
    path: '/api/v1/admin/daily-challenges/{challengeType}',
    summary: 'Update one daily challenge CMS config',
    tags: ['Admin Daily Challenges'],
    security: [{ bearerAuth: [] }],
    pathParams: dailyChallengeParamSchema,
    body: updateDailyChallengeConfigSchema.extend({
      settings: dailyChallengeSettingsOpenApiSchema,
    }),
    responses: {
      200: { description: 'Updated admin daily challenge config', schema: adminDailyChallengeConfigResponseOpenApiSchema },
      401: { description: 'Not authenticated', schema: errorResponseSchema },
      403: { description: 'Insufficient permissions', schema: errorResponseSchema },
    },
  });
}

/** Queries and answers of the CMS "App health" pages. */
import '../../http/openapi/zod-init.js';
import { z } from 'zod';

const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
export const RANGES = ['24h', '7d', '30d'] as const;
export const GROUP_STATES = ['new', 'open', 'fixed', 'came_back', 'ignored'] as const;

const filters = {
  range: z.enum(RANGES).default('7d'),
  platform: z.enum(['ios', 'android']).optional(),
  version: z.string().trim().min(1).max(40).optional(),
  includeTest: flag,
};

export const overviewQuerySchema = z.object(filters);
export type OverviewQuery = z.infer<typeof overviewQuerySchema>;

export const versionsQuerySchema = overviewQuerySchema.omit({ version: true });
export type VersionsQuery = z.infer<typeof versionsQuerySchema>;
export const versionsSchema = z.object({ versions: z.array(z.string()) });
export type Versions = z.infer<typeof versionsSchema>;

export const groupsQuerySchema = z.object({
  ...filters,
  /** active = new, open and came back: what still needs somebody. */
  state: z.enum(['active', 'all', ...GROUP_STATES]).default('active'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type GroupsQuery = z.infer<typeof groupsQuerySchema>;

export const groupParamsSchema = z.object({ fingerprint: z.string().regex(/^[0-9a-f]{20}$/) });
export type GroupParams = z.infer<typeof groupParamsSchema>;
export const groupQuerySchema = z.object({ includeTest: flag });
export const groupStateBodySchema = z.object({ state: z.enum(['open', 'fixed', 'ignored']) }).strict();
export type GroupStateBody = z.infer<typeof groupStateBodySchema>;

export const sessionsQuerySchema = z.object({
  /** An account id or a nickname. */
  user: z.string().trim().min(1).max(60).optional(),
  install: z.string().uuid().optional(),
  problems: flag,
  platform: filters.platform,
  version: filters.version,
  includeTest: flag,
  before: z.string().datetime({ offset: true }).optional(),
  beforeId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SessionsQuery = z.infer<typeof sessionsQuerySchema>;
export const sessionParamsSchema = z.object({ id: z.string().uuid() });

const named = z.object({ name: z.string(), count: z.number() });
const stepSchema = z.array(z.union([z.number(), z.string()])).openapi({ description: '[ms since start, kind, name, extra?]' });

export const overviewSchema = z.object({
  from: z.string(), computedAt: z.string(),
  sessions: z.number(), players: z.number(), sessionsWithCrash: z.number(), playersWithCrash: z.number(),
  /** Percent, one decimal; null without sessions. */
  crashFreeSessions: z.number().nullable(), crashFreePlayers: z.number().nullable(),
  averageSessionSeconds: z.number().nullable(),
  days: z.array(z.object({ day: z.string(), sessions: z.number(), sessionsWithCrash: z.number(), problems: z.record(z.string(), z.number()) })),
  worstScreens: z.array(z.object({
    screen: z.string(), opens: z.number(), problems: z.number(), deadTaps: z.number(), angryTaps: z.number(), badRequests: z.number(),
  })),
  topScreens: z.array(z.object({ screen: z.string(), opens: z.number() })),
  /** Counted by whole Georgia days, so 24h is today and yesterday here. */
  topButtons: z.array(z.object({ screen: z.string(), button: z.string(), taps: z.number() })),
  versions: z.array(z.object({ version: z.string(), sessions: z.number(), sessionsWithCrash: z.number() })),
});
export type Overview = z.infer<typeof overviewSchema>;

export const groupSchema = z.object({
  fingerprint: z.string(), state: z.enum(GROUP_STATES), stateAt: z.string().nullable(), kind: z.string(), fatal: z.boolean(),
  name: z.string(), message: z.string(), count: z.number(), players: z.number(), firstSeen: z.string(), lastSeen: z.string(),
  platforms: z.array(named), versions: z.array(named), phones: z.array(named), screens: z.array(named),
});
export type Group = z.infer<typeof groupSchema>;
export const groupsSchema = z.object({ total: z.number(), groups: z.array(groupSchema) });
export type Groups = z.infer<typeof groupsSchema>;

const occurrenceSchema = z.object({
  id: z.string(), at: z.string(), fatal: z.boolean(), name: z.string(), message: z.string(), stack: z.string(), screen: z.string(),
  trail: z.array(stepSchema), info: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  sessionId: z.string().nullable(), sessionStartedAt: z.string().nullable(), install: z.string(), userId: z.string().nullable(), nickname: z.string().nullable(),
  platform: z.string(), os: z.string().nullable(), model: z.string().nullable(), memoryMb: z.number().nullable(),
  graphics: z.string().nullable(), appVersion: z.string(), build: z.string().nullable(), update: z.string().nullable(), test: z.boolean(),
});
export const groupDetailSchema = groupSchema.extend({
  days: z.array(z.object({ day: z.string(), count: z.number() })),
  occurrences: z.array(occurrenceSchema),
});
export type GroupDetail = z.infer<typeof groupDetailSchema>;

export const sessionSchema = z.object({
  id: z.string(), install: z.string(), userId: z.string().nullable(), nickname: z.string().nullable(), platform: z.string(),
  os: z.string().nullable(), model: z.string().nullable(), memoryMb: z.number().nullable(), appVersion: z.string(),
  build: z.string().nullable(), update: z.string().nullable(), locale: z.string().nullable(), graphics: z.string().nullable(),
  test: z.boolean(), country: z.string().nullable(), startedAt: z.string(), lastAt: z.string(), screens: z.number(), taps: z.number(),
  deadTaps: z.number(), angryTaps: z.number(), events: z.number(), problems: z.number(), crashed: z.boolean(),
});
export type Session = z.infer<typeof sessionSchema>;
export const sessionsSchema = z.object({
  sessions: z.array(sessionSchema), next: z.object({ before: z.string(), beforeId: z.string() }).nullable(),
});
export type Sessions = z.infer<typeof sessionsSchema>;
export const sessionDetailSchema = z.object({
  session: sessionSchema,
  steps: z.array(stepSchema),
  /** Steps are gone after 45 days; of a very long session only the first ones are here. */
  stepsExpired: z.boolean(), stepsCut: z.boolean(), problemsCut: z.boolean(),
  problems: z.array(z.object({
    id: z.string(), fingerprint: z.string(), kind: z.string(), fatal: z.boolean(), name: z.string(), message: z.string(),
    screen: z.string(), test: z.boolean(), at: z.string(),
  })),
});
export type SessionDetail = z.infer<typeof sessionDetailSchema>;

export const alertsSchema = z.object({
  computedAt: z.string(),
  /** Send each key once; keys change with the Georgia day. */
  alerts: z.array(z.object({ key: z.string(), type: z.enum(['new_crash', 'crash_free_low']), text: z.string() })),
  lastHour: z.object({ sessions: z.number(), sessionsWithCrash: z.number(), crashFreeSessions: z.number().nullable() }),
});
export type Alerts = z.infer<typeof alertsSchema>;

import { z } from 'zod';
import { addDays, georgiaToday } from './analytics-board.days.js';
import { overviewIds } from './overview-ids.js';

const ids = new Set([...overviewIds, 'td-total-users', 'td-active', 'td-new-users', 'td-matches', 'td-daily-table']);
export const overviewTile = (id: string) => ids.has(id);
const count = z.number().int().nonnegative().safe();
const day = z.string().date();
const rate = z.number().min(0).max(1).nullable();
const website = z.object({
  connected: z.literal(true),
  source: z.literal('own'),
  visitorsByDay: z.array(z.object({ date: day, visitors: count, pageviews: count })),
  topCountries: z.array(z.object({ country: z.string(), visitors: count })).max(15),
  topReferrers: z.array(z.object({ source: z.string(), visitors: count })).max(15),
  topPages: z.array(z.object({ path: z.string(), views: count })).max(15),
  funnel: z.object({ visitors: count, signups: count, firstMatch: count }),
});
const schema = z.object({
  version: z.literal(2),
  source: z.literal('clickhouse-prod'),
  computedAt: z.string().datetime(),
  fromDay: day,
  tiles: z.record(z.array(z.record(z.string().or(z.number().finite()).nullable())).max(500)),
  website: z.object({ 7: website, 30: website, 90: website }),
  core: z.object({
    totals: z.object({ qb: count, fcUsers: count, played: count, since: day }),
    visitors: z.object({ total: count, since: day }),
    daily: z
      .array(
        z.object({ day, total: count, members: count, guests: count, partners: count, signups: count, newfc: count }),
      )
      .length(90),
    games: z.array(z.object({ day, mode: z.string(), games: count })).min(1),
    derby: z
      .array(
        z.object({
          day,
          total_users: count,
          new_users: count,
          active_users: count,
          active_7d: count,
          active_30d: count,
          matches: count,
          synced_at: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
            .refine((x) => Number.isFinite(Date.parse(x.replace(' ', 'T') + ':00+04:00'))),
        }),
      )
      .min(90),
    countries: z.array(
      z.object({
        country: z.string(),
        registered: count,
        played: count,
        active7: count,
        active30: count,
        active90: count,
      }),
    ),
    retention: z.array(z.object({ cohort_start: day, size: count, d1: rate, d7: rate, d30: rate })).length(16),
    periods: z.array(z.object({ total: count, members: count, guests: count, freecroco: count })).length(3),
  }),
});
export type Overview = z.infer<typeof schema>;

// ClickHouse can serialize integer columns as decimal strings. Never coerce
// missing cells, whitespace, exponents or fractional values into counts.
function matchesCount(value: unknown, expected: number): boolean {
  if (!Number.isSafeInteger(expected)) return false;
  return value === expected || (typeof value === 'string' && /^\d+$/.test(value) && Number(value) === expected);
}

export class OverviewTimestampError extends Error {}

// Never replace a complete result with a partial or out-of-order publication.
export function parseOverview(value: unknown): Overview {
  const result = schema.parse(value);
  const today = georgiaToday(new Date(result.computedAt));
  const { core, tiles } = result;
  const earliest = addDays(today, -89);
  if (Date.parse(result.computedAt) > Date.now() + 30_000) throw new OverviewTimestampError('Future HQ snapshot');
  if (
    result.fromDay > earliest ||
    [...ids].some((id) => !Object.hasOwn(tiles, id)) ||
    core.derby.some((row, i) => row.day !== addDays(today, -i)) ||
    tiles['12142642'].length !== 3 ||
    tiles['11916540'].length !== 1 ||
    core.games.some(
      (r) => r.day > today || r.day < earliest || ['constructor', 'prototype', '__proto__', 'date'].includes(r.mode),
    ) ||
    core.daily.some((d, i) => d.day !== addDays(today, i - 89) || d.total !== d.members + d.guests + d.partners) ||
    core.periods.some(
      (r, i) =>
        r.total !== r.members + r.guests + r.freecroco ||
        !matchesCount(
          tiles['12142642'][i]?.including_guests,
          r.total + [core.derby[0].active_users, core.derby[0].active_7d, core.derby[0].active_30d][i],
        ),
    ) ||
    !matchesCount(tiles['11916540'][0]?.registered_members, core.totals.qb + core.totals.fcUsers + core.derby[0].total_users) ||
    core.daily[89].total !== core.periods[0].total
  )
    throw Error('Incomplete HQ snapshot');
  for (const n of [7, 30, 90] as const) {
    const w = result.website[n];
    if (
      w.visitorsByDay.length !== n ||
      w.visitorsByDay.some((row, i) => row.date !== core.daily[90 - n + i].day || row.visitors > row.pageviews) ||
      w.funnel.signups > w.funnel.visitors ||
      w.funnel.firstMatch > w.funnel.signups
    )
      throw Error('Invalid website snapshot');
  }
  return result;
}

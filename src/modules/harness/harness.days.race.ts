import { createHash } from 'node:crypto';
import { SOLO_TARGET } from '../football-race/football-race.constants.js';
import { footballRaceCalendar } from '../football-race/football-race.days.js';
import { dayRaceSchema, type DayRace } from '../football-race/football-race.types.js';
import { compare, dealRace, tournamentOrder, type RaceTournamentData } from '../room/games/football-race/football-race.rules.js';

// Football Race days, drawn by HQ. A day is four nations of one tournament and every stat that splits them, cut
// out of the tournament data the game already stores (football_race_tournaments). Nothing is written by anyone:
// the game's own dealer (dealRace) picks a balanced four, as it does for a room.

export const FOOTBALL_RACE = { label: 'Football Race', table: 'football_race_days', ahead: 30 } as const;
export const FOOTBALL_RACE_CONTENT_LOCK = 'football_race_content';
const SEATS = 4;
/** Seeds tried per tournament before the next tournament is tried. */
const TRIES = 12;
/** Dealing a day takes real work on the server (about a sixth of a second): a round deals at most this many, and the next round the rest. */
export const RACE_DAYS_PER_ROUND = 10;

/** A day's content version, as the seed script makes it: a hash of its race (positive, below 2^32). */
export const raceVersion = (race: unknown): number => (parseInt(createHash('sha256').update(JSON.stringify(race)).digest('hex').slice(0, 8), 16) % 0xfffffffe) + 1;

/** The four nations whatever their order: the same four never race on two days. */
export const foursomeKey = (racers: readonly string[]): string => [...racers].sort().join('|');

/**
 * Pure: the tournament data cut to a day: the racers (in their order), every stat that splits them with only
 * their values, and the eras, kinds and families those stats use. Throws when the result is not a playable day.
 */
export function cutRace(data: RaceTournamentData, racers: readonly string[]): DayRace {
  const metricOf = new Map(data.metrics.map((m) => [m.id, m]));
  const nationOf = new Map(data.nations.map((n) => [n.id, n]));
  const stats = data.stats
    .filter((s) => metricOf.has(s.metric) && compare(s, metricOf.get(s.metric)!, racers))
    .map((s) => {
      const details = s.details ? Object.fromEntries(racers.flatMap((r) => (s.details![r] ? [[r, s.details![r]!]] : []))) : undefined;
      return {
        id: s.id, scope: s.scope, metric: s.metric,
        values: Object.fromEntries(racers.map((r) => [r, s.values[r]!])),
        ...(details && Object.keys(details).length ? { details } : {}),
        ...(s.source !== undefined ? { source: s.source } : {}),
      };
    });
  const metricIds = new Set(stats.map((s) => s.metric));
  const scopeIds = new Set(stats.map((s) => s.scope));
  const metrics = data.metrics.filter((m) => metricIds.has(m.id));
  const familyIds = new Set(metrics.map((m) => m.family));
  return dayRaceSchema.parse({
    racers: [...racers],
    data: {
      release: data.release, cutoff: data.cutoff, source: data.source, tournament: data.tournament,
      // A day's nations are numbered by their seat, as the stored days are (the tournament's own rank is not shown).
      nations: racers.map((r, seat) => ({ ...nationOf.get(r)!, tier: seat })),
      scopes: data.scopes.filter((x) => scopeIds.has(x.id)),
      families: data.families.filter((f) => familyIds.has(f.id)),
      metrics,
      stats,
    },
  });
}

export interface RaceRow { day: string; number: number; contentVersion: number; content: DayRace; plain?: true }

/**
 * Pure: a race for one day. Tournaments are tried in the game's own weighted order (the big ones more often);
 * in each, the dealer is asked for a balanced four that has not raced together before. A fair deal is taken at
 * once; `home`: one of these nations runs in it, if that can be; when no tournament gives one, the most even deal found is used, and only one in which every nation leads enough stats to finish the daily race. Null when nothing playable is left.
 */
export function raceDay(day: string, tournaments: readonly RaceTournamentData[], used: ReadonlySet<string>, seed: number, home: readonly string[] = []): RaceRow | null {
  const byId = new Map(tournaments.map((t) => [t.tournament.id, t]));
  let fallback: { data: RaceTournamentData; racers: string[]; spread: number } | null = null;
  for (const [turn, id] of tournamentOrder([...byId.keys()].sort(), seed).entries()) {
    const data = byId.get(id)!;
    if (home.length && !data.nations.some((n) => home.includes(n.id))) continue;
    for (let k = 0; k < TRIES; k += 1) {
      const deal = dealRace(data, SEATS, (seed + turn * 1009 + k * 7919) >>> 0);
      if (!deal || used.has(foursomeKey(deal.racers)) || (home.length && !deal.racers.some((r) => home.includes(r)))) continue;
      if (deal.fair) return rowOf(day, cutRace(data, deal.racers));
      // A less even four is kept in reserve only if every nation can still reach the daily finish line.
      if (Math.min(...deal.leads) < SOLO_TARGET) continue;
      const spread = Math.min(...deal.leads) / Math.max(1, ...deal.leads);
      if (!fallback || spread > fallback.spread) fallback = { data, racers: deal.racers, spread };
    }
  }
  if (fallback) return rowOf(day, cutRace(fallback.data, fallback.racers));
  const other = home.length ? raceDay(day, tournaments, used, seed) : null;
  return other && { ...other, plain: true };
}

function rowOf(day: string, content: DayRace): RaceRow {
  return { day, number: footballRaceCalendar.dayNumber(day), contentVersion: raceVersion(content), content };
}

/** Pure: races for several days, none with a four that raced before or races on another of these days. */
export function raceDays(days: readonly string[], tournaments: readonly RaceTournamentData[], usedBefore: ReadonlySet<string>, seeds: readonly number[]): RaceRow[] {
  const used = new Set(usedBefore);
  const rows: RaceRow[] = [];
  for (const [i, day] of days.entries()) {
    const row = raceDay(day, tournaments, used, seeds[i]!);
    if (!row) break;
    used.add(foursomeKey(row.content.racers));
    rows.push(row);
  }
  return rows;
}

import { randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { footballRaceCalendar } from '../football-race/football-race.days.js';
import { FOOTBALL_RACE_GAME } from '../football-race/football-race.repo.js';
import { dayRaceSchema, type DayRace } from '../football-race/football-race.types.js';
import { compare } from '../room/games/football-race/football-race.rules.js';
import { loadRaceTournament } from '../room/games/football-race/football-race.releases.js';
import { FOOTBALL_RACE, foursomeKey, newestRace, nextTo, racedDays, raceDay, raceWrongNow, takenByCountries, tiredNations } from './harness.days.race.js';
import { createWeekFiller } from './harness.days.week.js';
import type { MadeDay } from './harness.days.facts.js';
import { PLACES } from './harness.wishes.days.js';

// Horserace with the country's own team, on Saturdays (daily_country_days): a race of the same tournament as the world's of that day, dealt by
// the game's own dealer and about as even. How often a race is won cannot be told from its numbers: over the 30 days to the end of 2026
// neither the share below nor the evenness had anything to do with it. So this is all the likeness a program can promise.

type Db = typeof sql;
const SATURDAY = 6;
/** Markets of many countries, none of which is theirs more than another: any of their teams will do. The United Kingdom is four teams. */
const MANY_TEAMS: ReadonlySet<string> = new Set(['arab', 'latam', 'nord', 'uk']);
/** Pure: of these one has to race. Elsewhere it is the country itself, not its neighbour in the same market: Germany for Germany and Austria. */
export const teamsOf = (market: string): readonly string[] => (MANY_TEAMS.has(market) ? PLACES[market]!.nations : PLACES[market]!.nations.slice(0, 1));
/** So far apart may the shares of two races be. */
const SHARE_GAP = 0.05;
/** Races dealt for a day before the country has the world's. */
const DEALS = 6;
/** Only for tests. */
export const seeds = { next: (): number => randomInt(0, 2 ** 32) };

/** Pure: which part of all its stats the strongest of the four leads. Everybody can race as that one. */
export function shareOf({ racers, data }: DayRace): number {
  const metricOf = new Map(data.metrics.map((m) => [m.id, m]));
  const leads = racers.map(() => 0);
  for (const s of data.stats) for (const at of compare(s, metricOf.get(s.metric)!, racers)?.leaders ?? []) leads[at]! += 1;
  return Math.max(...leads) / data.stats.length;
}
const levelOf = (race: DayRace): string => `${race.data.tournament.id} ${shareOf(race).toFixed(4)}`;
/** Pure: the same tournament, and about as even. */
export function sameLevel(a: string, b: string): boolean {
  const [[x, p], [y, q]] = [a.split(' '), b.split(' ')];
  return x === y && Math.abs(Number(p) - Number(q)) <= SHARE_GAP + 1e-9;
}

/** By the race's version: this is asked every round, and a race is a large text. */
const levels = new Map<string, string>();
const MOST_KEPT = 500;
function kept(version: string, content: object): string {
  const known = levels.get(version);
  if (known !== undefined) return known;
  const parsed = dayRaceSchema.safeParse(content);
  const level = parsed.success ? levelOf(parsed.data) : '';
  if (levels.size >= MOST_KEPT) levels.delete(levels.keys().next().value!);
  levels.set(version, level);
  return level;
}

const filler = createWeekFiller({
  game: FOOTBALL_RACE_GAME, weekday: SATURDAY, judged: false,
  maker: { label: FOOTBALL_RACE.label, ahead: FOOTBALL_RACE.ahead, calendar: footballRaceCalendar, wrongNow: raceWrongNow },
  markets: Object.keys(PLACES),
  async world(tx, from, to) {
    const days = await tx<Array<{ day: string; version: string }>>`SELECT day::text AS day, content_version::text AS version FROM football_race_days WHERE day BETWEEN ${from}::date AND ${to}::date AND extract(dow FROM day) = ${SATURDAY}::int ORDER BY day`;
    const unknown = days.filter((d) => !levels.has(d.version)).map((d) => d.day);
    const races = unknown.length ? await tx<Array<{ version: string; race: object }>>`SELECT content_version::text AS version, race FROM football_race_days WHERE day = ANY(${unknown}::date[])` : [];
    for (const r of races) kept(r.version, r.race);
    return days.map((d) => ({ day: d.day, level: levels.get(d.version) ?? '' }));
  },
  fits: (row, world) => world.level !== '' && sameLevel(kept(String(row.contentVersion), row.content), world.level),
  async rows(market, days) {
    const home = teamsOf(market);
    const release = await newestRace(sql);
    if (!release) return [];
    const raced = await racedDays(sql);
    const used = new Set([...raced.map((r) => foursomeKey(r.racers)), ...await takenByCountries(sql)]);
    const out: MadeDay[] = [];
    for (const { day, level } of days) {
      const data = level && await loadRaceTournament(release, level.split(' ')[0]!, sql as never).catch(() => null);
      if (!data || !data.nations.some((n) => home.includes(n.id))) continue;
      // What everybody else races that day is not on this country's screen.
      const others = raced.filter((r) => r.day !== day);
      for (let deal = 0; deal < DEALS; deal += 1) {
        const row = await raceDay(day, [data], used, seeds.next(), home, nextTo(day, others), tiredNations(day, others));
        // Without the country in it, it is no race of the country.
        if (!row || row.plain) break;
        if (!sameLevel(levelOf(row.content), level)) continue;
        used.add(foursomeKey(row.content.racers));
        out.push(row);
        break;
      }
    }
    return out;
  },
  async spoilt(tx: Db, rows) {
    const used = new Set([...(await racedDays(tx)).map((r) => foursomeKey(r.racers)), ...await takenByCountries(tx)]);
    return new Set(rows.filter((r) => used.has(foursomeKey((r.content as DayRace).racers))).map((r) => r.day));
  },
});
export const buildCountryRaces = filler.build;
export const HELD_RACES = filler.held;
export const forgetRaceRests = filler.forgetRests;

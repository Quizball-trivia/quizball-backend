import { createHash } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { SOLO_TARGET } from '../football-race/football-race.constants.js';
import { ofCountryDays } from '../daily/daily.countries.table.js';
import { footballRaceCalendar } from '../football-race/football-race.days.js';
import { dayRaceSchema, type DayRace } from '../football-race/football-race.types.js';
import { compare, dealRace, displayed, raceTournamentDataSchema, tournamentOrder, type RaceTournamentData } from '../room/games/football-race/football-race.rules.js';
import { loadRaceTournament } from '../room/games/football-race/football-race.releases.js';
import { daysApart, pacer, type Held } from './harness.days.facts.js';

// Football Race days, drawn by HQ. A day is four nations of one tournament and every stat that splits them, cut
// out of the tournament data the game already stores (football_race_tournaments). Nothing is written by anyone:
// the game's own dealer (dealRace) picks a balanced four, as it does for a room.

export const FOOTBALL_RACE = { label: 'Football Race', table: 'football_race_days', ahead: 30 } as const;
export const FOOTBALL_RACE_CONTENT_LOCK = 'football_race_content';
const SEATS = 4;
/** Seeds tried per tournament before the next tournament is tried. */
const TRIES = 12;
/** Dealing a day takes real work on the server (about a fifth of a second) with its transaction open: a round deals at most this many, and the next round the rest. */
export const RACE_DAYS_PER_ROUND = 10;

/** A day's content version, as the seed script makes it: a hash of its race (positive, below 2^32). */
export const raceVersion = (race: unknown): number => (parseInt(createHash('sha256').update(JSON.stringify(race)).digest('hex').slice(0, 8), 16) % 0xfffffffe) + 1;

/** The football nations the most players follow, as the tournaments name them. A race has at least one of them, and mostly two. */
export const BIG_NATIONS: ReadonlySet<string> = new Set(['Argentina', 'Brazil', 'England', 'France', 'Georgia', 'Germany', 'Italy', 'Netherlands', 'Portugal', 'Spain', 'Turkey']);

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

/** The nations racing on the days before and after one, which rest on it. */
export const nextTo = (day: string, races: ReadonlyArray<{ day: string; racers: readonly string[] }>): Set<string> =>
  new Set(races.filter((r) => Math.abs(daysApart(r.day, day)) === 1).flatMap((r) => r.racers));

export interface RacedDay { day: string; racers: readonly string[] }
/** A nation runs at most this often in this many days. */
export const RACE_REST = { times: 2, days: 7 } as const;
/** The nations that ran as often as they may in the days before this one. */
export function tiredNations(day: string, races: readonly RacedDay[]): Set<string> {
  const lately = races.filter((r) => { const gap = daysApart(r.day, day); return gap > 0 && gap < RACE_REST.days; }).flatMap((r) => [...r.racers]);
  return new Set(lately.filter((n) => lately.filter((x) => x === n).length >= RACE_REST.times));
}

/** Those who must not run on a day either: they would make a race stored after it one too many for them. `others`: every race but that day's. */
export function spoilsLater(day: string, others: readonly RacedDay[]): Set<string> {
  const ahead = others.filter((r) => r.day > day && daysApart(day, r.day) < RACE_REST.days);
  const spoils = (nation: string) => ahead.some((r) => r.racers.includes(nation) && !tiredNations(r.day, others).has(nation) && tiredNations(r.day, [...others, { day, racers: [nation] }]).has(nation));
  return new Set(ahead.flatMap((r) => [...r.racers]).filter(spoils));
}

export interface RaceRow { day: string; number: number; contentVersion: number; content: DayRace; plain?: true; weak?: string }

/** Pure: how far four nations are from what a day should have: two big ones and at most one from the days beside it. Zero: just right. */
export function farFrom(racers: readonly string[], lately: ReadonlySet<string>): number {
  const big = racers.filter((r) => BIG_NATIONS.has(r)).length;
  return 2 * (2 - Math.min(2, big)) + (racers.filter((r) => lately.has(r)).length > 1 ? 1 : 0);
}

/** How far from that a four may be, the best first. */
const FAR = [0, 1, 2, 3, 5] as const;

/**
 * Pure: a race for one day. Tournaments are tried in the game's own weighted order (the big ones more often);
 * in each, the dealer is asked for a balanced four that has not raced together before, with two big nations and at most one who
 * runs the day before or after (`lately`); when nothing like that is playable, for the next best. A fair deal is taken at once;
 * when no tournament gives one, the most even deal found is used, and only one in which every nation leads enough stats to
 * finish the daily race. `home`: one of these nations runs in it, if that can be. `tired`: these do not run. Null when nothing playable is left.
 */
export async function raceDay(day: string, tournaments: readonly RaceTournamentData[], used: ReadonlySet<string>, seed: number, home: readonly string[] = [], lately: ReadonlySet<string> = new Set(), tired: ReadonlySet<string> = new Set()): Promise<RaceRow | null> {
  const byId = new Map(tournaments.map((t) => [t.tournament.id, t]));
  const breathe = pacer();
  for (const most of FAR) {
    let best: { data: RaceTournamentData; racers: string[]; spread: number } | null = null;
    const wanted = (racers: readonly string[]) => !racers.some((r) => tired.has(r) && !home.includes(r)) && farFrom(racers, lately) <= most && !used.has(foursomeKey(racers)) && (!home.length || racers.some((r) => home.includes(r)));
    for (const [turn, id] of tournamentOrder([...byId.keys()].sort(), seed).entries()) {
      const data = byId.get(id)!;
      for (let k = 0; k < TRIES; k += 1) {
        await breathe();
        const deal = dealRace(data, SEATS, (seed + turn * 1009 + k * 7919) >>> 0, wanted);
        if (!deal) break;
        if (deal.fair) return { ...rowOf(day, cutRace(data, deal.racers)), ...(most > 0 && { weak: 'fewer big nations than a day should have, or one that also runs next to it' }) };
        // A less even four is kept in reserve only if every nation can still reach the daily finish line.
        if (Math.min(...deal.leads) < SOLO_TARGET) continue;
        const spread = Math.min(...deal.leads) / Math.max(1, ...deal.leads);
        if (!best || spread > best.spread) best = { data, racers: deal.racers, spread };
      }
    }
    if (best) return { ...rowOf(day, cutRace(best.data, best.racers)), weak: 'no tournament gave an even four' };
  }
  const other = home.length ? await raceDay(day, tournaments, used, seed, [], lately, tired) : null;
  return other && { ...other, plain: true };
}

function rowOf(day: string, content: DayRace): RaceRow {
  return { day, number: footballRaceCalendar.dayNumber(day), contentVersion: raceVersion(content), content };
}

export const newestRace = async (tx: typeof sql): Promise<string | undefined> =>
  (await tx<Array<{ release: string }>>`SELECT release FROM football_race_releases ORDER BY created_at DESC, release DESC LIMIT 1`)[0]?.release;

/** What ran on every stored day of the world. */
export const racedDays = async (tx: typeof sql): Promise<Array<{ day: string; racers: string[] }>> => [...await tx<Array<{ day: string; racers: string[] }>>`SELECT day::text AS day, ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(race->'racers') = 'array' THEN race->'racers' ELSE '[]' END)) AS racers FROM football_race_days ORDER BY day`];
/**
 * The fours that raced on a day of a country's own (harness.days.race.countries.ts): their answers are public once it is over, so neither the world nor another
 * country races them. Asked of the database every time: another server can have stored one a moment ago.
 */
export async function takenByCountries(tx: typeof sql): Promise<string[]> {
  return (await ofCountryDays(tx, () => tx<Array<{ racers: string[] }>>`
    SELECT ARRAY(SELECT jsonb_array_elements_text(content->'racers')) AS racers FROM daily_country_days WHERE game = 'football-race'`)).map((r) => foursomeKey(r.racers));
}

/** The newest release's tournaments and what ran on every stored day; null while there is no release. */
export async function raceFacts(tx: typeof sql): Promise<{ tournaments: RaceTournamentData[]; raced: Array<{ day: string; racers: string[] }>; taken: string[] } | null> {
  const release = await newestRace(tx);
  if (!release) return null;
  const stored = await tx<Array<{ payload: unknown }>>`SELECT payload FROM football_race_tournaments WHERE release = ${release} ORDER BY tournament`;
  const tournaments = stored.flatMap((r) => { const p = raceTournamentDataSchema.safeParse(r.payload); return p.success ? [p.data] : []; });
  if (tournaments.length === 0) throw new Error('Football Race has no tournament data to draw from');
  const raced = await racedDays(tx);
  return { tournaments, raced, taken: await takenByCountries(tx) };
}

/** Races for these days, nearest first; fewer when no four is left. What these days hold now is not taken again either: only some of them may be put in place. `homes`: the nations the team asked for, by day. `strict`: rather no race than one with a nation that ran too often; without it the day is made all the same, so the calendar never runs empty. */
export async function raceRows(tx: typeof sql, days: readonly string[], seedOf: () => number, homes: ReadonlyMap<string, readonly string[]> = new Map(), strict = false): Promise<RaceRow[]> {
  const facts = await raceFacts(tx);
  if (!facts) return [];
  const races = facts.raced.filter((r) => !days.includes(r.day));
  const used = new Set([...facts.raced.map((r) => foursomeKey(r.racers)), ...facts.taken]);
  const rows: RaceRow[] = [];
  for (const day of days) {
    const make = (tired?: ReadonlySet<string>) => raceDay(day, facts.tournaments, used, seedOf(), homes.get(day), nextTo(day, races), tired);
    const tired = tiredNations(day, races);
    let row = (strict ? await make(new Set([...tired, ...spoilsLater(day, races)])) : null) ?? await make(tired);
    if (!row && !strict) { const any = await make(); row = any && { ...any, weak: 'a nation that ran too often runs again' }; }
    if (!row) break;
    used.add(foursomeKey(row.content.racers));
    races.push({ day, racers: row.content.racers });
    rows.push(row);
  }
  return rows;
}

/** The stat that says how many matches a nation played in an era: when it is the same in two releases, nothing new was played between them. */
const MATCHES = 'matches';

/**
 * Pure: the numbers of a race that the newest numbers contradict. A release that goes further holds later matches too, and what
 * those changed was no mistake: `was`, the stats of the release the race was cut from, tells the two apart. `whole`: every
 * number could be compared.
 */
export function raceMistakes({ racers, data }: DayRace, was: RaceTournamentData['stats'], now: RaceTournamentData): { wrong: string[]; whole: boolean } {
  const played = (from: RaceTournamentData['stats'], scope: string, nation: string) => from.find((s) => s.scope === scope && s.metric === MATCHES)?.values[nation];
  const same = (scope: string, nation: string): boolean => {
    if (now.cutoff === data.cutoff) return true;
    const before = played(was, scope, nation);
    return before !== undefined && before === played(now.stats, scope, nation);
  };
  const statOf = new Map(now.stats.map((s) => [s.id, s]));
  const nameOf = new Map([...data.nations, ...data.scopes, ...data.metrics].map((x) => [x.id, 'name' in x ? x.name.en : x.label.en]));
  const decimals = new Map(data.metrics.map((m) => [m.id, m.decimals]));
  let whole = true;
  const wrong = data.stats.flatMap((s) => {
    const today = statOf.get(s.id);
    // Asked no more: that says nothing about its numbers.
    if (!today) { whole = false; return []; }
    return racers.flatMap((r) => {
      const [here, there] = [s.values[r]!, today.values[r]].map((v) => (v === undefined ? undefined : displayed(v, decimals.get(s.metric)!)));
      if (here === there) return [];
      if (!same(s.scope, r)) { whole = false; return []; }
      return [`${data.tournament.label.en}, ${nameOf.get(s.scope)}: ${nameOf.get(r)} has ${here} for “${nameOf.get(s.metric)}”, but the newest numbers say ${there ?? 'it is not known'}`];
    });
  });
  return { wrong, whole };
}

/** The newest release of each tournament: one that a newer release leaves out must not stop the look at the others. */
const newestOf = async (tx: typeof sql): Promise<Map<string, string>> => new Map((await tx<Array<{ tournament: string; release: string }>>`
  SELECT DISTINCT ON (t.tournament) t.tournament, t.release FROM football_race_tournaments t JOIN football_race_releases r USING (release)
   ORDER BY t.tournament, r.created_at DESC, r.release DESC`).map((x) => [x.tournament, x.release]));
const tournamentOf = (content: object) => (content as Partial<DayRace>).data?.tournament?.id ?? '';

/** Which numbers these races are held against now. */
export const raceReleases = async (tx: typeof sql, races: readonly object[]): Promise<string> => {
  const newest = await newestOf(tx);
  return races.map((r) => newest.get(tournamentOf(r)) ?? '').join('|');
};

/** Cooperatively sliced race parsing & comparison so checking 60 cached days never stalls the game server. */
export async function raceWrongRows(
  rows: ReadonlyArray<{ day: string; content: object }>,
  newest: ReadonlyMap<string, string>,
  resolve: (release: string, tournament: string, race: DayRace) => Promise<{ now: RaceTournamentData; prev: RaceTournamentData['stats'] }>,
  pace: () => Promise<void> = pacer(4),
): Promise<Held> {
  const out = new Map<string, string[]>();
  let unseen = 0;
  for (const { day, content } of rows) {
    await pace();
    const id = tournamentOf(content);
    const release = newest.get(id);
    if (!release) { unseen += 1; continue; }
    const race = dayRaceSchema.parse(content);
    await pace();
    const { now, prev } = await resolve(release, id, race);
    await pace();
    const { wrong, whole } = raceMistakes(race, prev, now);
    if (!whole) unseen += 1;
    if (wrong.length) out.set(day, wrong);
  }
  return { wrong: out, unseen };
}

/** Races whose numbers were corrected since. */
export async function raceWrongNow(tx: typeof sql, rows: ReadonlyArray<{ day: string; content: object }>): Promise<Held> {
  const newest = await newestOf(tx);
  // Read past the cache the matches live on: an old release would push out one they need.
  const before = new Map<string, Promise<RaceTournamentData['stats']>>();
  const matchesIn = (from: string, tournament: string) => {
    const key = `${from}/${tournament}`;
    if (!before.has(key)) {
      before.set(key, tx<Array<{ stat: RaceTournamentData['stats'][number] }>>`
        SELECT s AS stat FROM football_race_tournaments t, jsonb_array_elements(t.payload->'stats') s
        WHERE t.release = ${from} AND t.tournament = ${tournament} AND s->>'metric' = ${MATCHES}`.then((r) => r.map((x) => x.stat)));
    }
    return before.get(key)!;
  };
  return raceWrongRows(rows, newest, async (release, id, race) => {
    const now = await loadRaceTournament(release, id, tx as never);
    const prev = now.cutoff === race.data.cutoff ? [] : await matchesIn(race.data.release, id);
    return { now, prev };
  });
}

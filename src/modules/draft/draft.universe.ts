import { z } from 'zod';
import type { DraftUniverse } from './draft.engine.js';
import { FORMATIONS, lines, rateSeason, rng, type ClubSeason, type DraftPlayer, type Era, type League, type Lines, type Opponent, type Pos, ROLES } from './draft.rules.js';

/** One release of real squads, as stored in draft_packs (seeded from the private store; nothing real is in this repository). */
const playerSchema = z.tuple([
  z.string().min(1).max(80), // name
  z.enum(['GK', 'DEF', 'MID', 'FWD']),
  z.array(z.enum(['GK', 'DEF', 'MID', 'FWD'])).nullable(), // other lines he covers
  z.number().int().min(0).max(80), // apps
  z.number().int().min(0).max(100), // goals
  z.number().int().min(0).max(100).nullable(), // assists: null when no figure exists
  z.number().int().min(0).max(80), // clean sheets
  z.number().min(0).max(1), // share of the minutes
  z.string().min(1).max(80), // the real person
  z.number().int().min(0).max(1), // legend
  z.enum(ROLES).nullable().optional(), // role
  z.number().int().min(0).max(1).optional(), // clean sheets estimated
]);
const clubSchema = z.object({
  league: z.string().min(1).max(20),
  clubId: z.string().min(1).max(60),
  club: z.string().min(1).max(80),
  year: z.number().int().min(1900).max(2100),
  finish: z.number().int().min(1).max(30),
  players: z.array(playerSchema).min(11).max(90),
});
export const draftPackSchema = z.object({
  source: z.string().max(80),
  leagues: z.array(z.object({ id: z.string().min(1).max(20), name: z.string().min(1).max(60), short: z.string().min(1).max(8), teams: z.number().int().min(4).max(30), games: z.number().int().min(6).max(60) })).min(1).max(20),
  clubs: z.array(clubSchema).min(1),
}).superRefine((pack, ctx) => {
  // A league that falls back, a finish below the table or a squad that shadows another would all rate players wrongly.
  const teams = new Map(pack.leagues.map((l) => [l.id, l.teams]));
  if (teams.size !== pack.leagues.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['leagues'], message: 'league ids repeat' });
  const seen = new Set<string>();
  pack.clubs.forEach((c, i) => {
    const size = teams.get(c.league);
    if (size === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['clubs', i, 'league'], message: `unknown league ${c.league}` });
    else if (c.finish > size) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['clubs', i, 'finish'], message: `finish ${c.finish} in a ${size}-team league` });
    const key = `${c.clubId}-${c.year}`;
    if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['clubs', i], message: `${key} appears twice` });
    seen.add(key);
  });
});
export type DraftPack = z.infer<typeof draftPackSchema>;
type RawClub = DraftPack['clubs'][number];

export interface DraftPlayerRecord {
  name: string;
  apps: number;
  goals: number;
  assists: number | null;
  cleanSheets: number;
}
export interface DraftClubRecord {
  league: string;
  clubId: string;
  year: number;
  finish: number;
  players: ReadonlyMap<string, DraftPlayerRecord>;
}

/**
 * Compares dealt or stored Football Draft club-seasons against our football season records: league, finish,
 * player membership in that club-season, and recorded apps/goals/assists/cleanSheets. Empty when accurate.
 */
export function clubSeasonRecordProblems(
  clubs: ReadonlyArray<{
    id: string;
    leagueId: string;
    finish: number;
    players: ReadonlyArray<{ personId?: string | null; id: string; apps: number; goals: number; assists: number | null; cleanSheets: number }>;
  }>,
  records: ReadonlyMap<string, DraftClubRecord>,
): string[] {
  const problems: string[] = [];
  for (const club of clubs) {
    const rec = records.get(club.id);
    if (!rec) {
      problems.push(`${club.id}: not in our season records`);
      continue;
    }
    if (club.leagueId !== rec.league) problems.push(`${club.id}: claims league ${club.leagueId}, records say ${rec.league}`);
    if (club.finish !== rec.finish) problems.push(`${club.id}: claims finish ${club.finish}, records say ${rec.finish}`);
    for (const p of club.players) {
      const pid = p.personId ?? p.id;
      const pr = rec.players.get(pid);
      if (!pr) {
        problems.push(`${club.id}: ${pid} is not in that club-season record`);
        continue;
      }
      const diffs: string[] = [];
      if (p.apps !== pr.apps) diffs.push(`apps ${p.apps} ≠ ${pr.apps}`);
      if (p.goals !== pr.goals) diffs.push(`goals ${p.goals} ≠ ${pr.goals}`);
      if (p.assists !== pr.assists) diffs.push(`assists ${p.assists} ≠ ${pr.assists}`);
      if (p.cleanSheets !== pr.cleanSheets) diffs.push(`cleanSheets ${p.cleanSheets} ≠ ${pr.cleanSheets}`);
      if (diffs.length) problems.push(`${club.id}: ${pid} ${diffs.join(', ')}`);
    }
  }
  return problems;
}

/** Compares every club-season and player stat in a DraftPack against our football season records. */
export function draftPackRecordProblems(pack: DraftPack, records: ReadonlyMap<string, DraftClubRecord>): string[] {
  return clubSeasonRecordProblems(
    pack.clubs.map((c) => ({
      id: `${c.clubId}-${c.year}`,
      leagueId: c.league,
      finish: c.finish,
      players: c.players.map((p, i) => ({
        id: `${c.clubId}-${c.year}-${i}`,
        personId: p[8],
        apps: p[3],
        goals: p[4],
        assists: p[5],
        cleanSheets: p[6],
      })),
    })),
    records,
  );
}

export const seasonLabel = (year: number): string => `${year}/${String((year + 1) % 100).padStart(2, '0')}`;
const inEra = (year: number, era: Era): boolean => era === 'all' || (era === 'modern' ? year >= 2004 : year < 2004);

export interface ServerUniverse extends DraftUniverse {
  clubSeason(id: string): ClubSeason | null;
  hasEra(leagueId: string, era: Era): boolean;
}

/** The best 4-3-3 a squad can field (top keeper, four defenders, three midfielders, three forwards). */
function bestXi(c: ClubSeason): Lines {
  const slots = FORMATIONS['4-3-3'];
  const left = c.players.slice().sort((a, b) => b.rating - a.rating);
  const picks = slots.map((slot) => {
    const i = left.findIndex((p) => p.pos === slot.pos);
    if (i < 0) return null;
    const [p] = left.splice(i, 1);
    return { slotId: slot.id, player: p, club: c.club, season: c.season, offPosition: false };
  });
  return lines(slots, picks);
}

/** The engine's view of a pack. Squads are rated once and kept, so a move rebuilding its deal costs next to nothing. */
export function universeOf(pack: DraftPack): ServerUniverse {
  const leagueOf = (id: string): League => pack.leagues.find((l) => l.id === id) ?? pack.leagues[0];
  const built = new Map<string, ClubSeason>();
  const toClubSeason = (c: RawClub): ClubSeason => {
    const id = `${c.clubId}-${c.year}`;
    const known = built.get(id);
    if (known) return known;
    const league = leagueOf(c.league);
    const players: DraftPlayer[] = c.players.map(([name, pos, alt, apps, goals, assists, cleanSheets, minutesShare, personId, legend, role, estimated], i) => ({
      id: `${id}-${i}`, personId, legend: !!legend, name, pos: pos as Pos, alt: (alt as Pos[] | null) ?? undefined, role: role ?? undefined, cleanSheetsEstimated: !!estimated, apps, goals, assists, cleanSheets, minutesShare,
      rating: rateSeason({ pos: pos as Pos, minutesShare, apps, goals, assists, cleanSheets, finish: c.finish, teams: league.teams, legend: !!legend }).total,
    }));
    const club: ClubSeason = { id, clubId: c.clubId, club: c.club, season: seasonLabel(c.year), leagueId: c.league, legend: c.year < 2004, finish: c.finish, players };
    built.set(id, club);
    return club;
  };
  const byLeague = new Map<string, RawClub[]>();
  const byId = new Map<string, RawClub>();
  for (const c of pack.clubs) {
    const league = byLeague.get(c.league);
    if (league) league.push(c);
    else byLeague.set(c.league, [c]);
    byId.set(`${c.clubId}-${c.year}`, c);
  }
  // Thaw replays eleven spins per deal. Keep the era lists in pack order
  // and reuse only the matching indices for the duration of a synchronous draw.
  const eras = new Map<RawClub[], { modern: RawClub[]; legends: RawClub[] }>();
  const eligible = (clubs: RawClub[], era: Era) => {
    if (era === 'all') return clubs;
    let split = eras.get(clubs);
    if (!split) {
      split = { modern: [], legends: [] };
      for (const c of clubs) (inEra(c.year, 'modern') ? split.modern : split.legends).push(c);
      eras.set(clubs, split);
    }
    return split[era];
  };
  const freshIndices = new Uint32Array(pack.clubs.length);
  const rivals = new Map<string, Opponent[]>();
  return {
    leagues: pack.leagues,
    hasEra: (leagueId, era) => (byLeague.get(leagueId) ?? []).some((c) => inEra(c.year, era)),
    clubSeason: (id) => { const raw = byId.get(id); return raw ? toClubSeason(raw) : null; },
    spin: (leagueId, era, seed, used) => {
      const r = rng(seed);
      const pool = eligible(byLeague.get(leagueId) ?? pack.clubs, era);
      let count = 0;
      for (let i = 0; i < pool.length; i++) {
        if (!used.includes(pool[i].clubId)) freshIndices[count++] = i;
      }
      const draw = Math.floor(r() * (count || pool.length));
      return toClubSeason(pool[count ? freshIndices[draw] : draw]);
    },
    otherClub: (club, era, seed, used) => {
      const pool = (byLeague.get(club.leagueId) ?? []).filter((c) => c.clubId !== club.clubId && inEra(c.year, era));
      const fresh = pool.filter((c) => !used.includes(c.clubId));
      const sameSeason = fresh.filter((c) => seasonLabel(c.year) === club.season);
      const from = sameSeason.length ? sameSeason : fresh.length ? fresh : pool;
      return from.length ? toClubSeason(from[Math.floor(rng(seed)() * from.length)]) : null;
    },
    otherSeason: (club, era, seed) => {
      const others = (byLeague.get(club.leagueId) ?? []).filter((c) => c.clubId === club.clubId && seasonLabel(c.year) !== club.season && inEra(c.year, era));
      return others.length ? toClubSeason(others[Math.floor(rng(seed)() * others.length)]) : null;
    },
    opponents: (leagueId) => {
      const known = rivals.get(leagueId);
      if (known) return known;
      const league = leagueOf(leagueId);
      const all = byLeague.get(leagueId) ?? [];
      // The latest finished season: a full table, and its busiest players played most of the games.
      const finished = (y: number) => { const cs = all.filter((c) => c.year === y); return cs.length >= league.teams && cs.every((c) => Math.max(...c.players.map((p) => p[3])) >= league.games * 0.8); };
      const latest = Math.max(...all.map((c) => c.year).filter(finished));
      // A rival's lines are its own best XI that season, rated the same way as the player's XI.
      const table = all.filter((c) => c.year === latest).map((c) => { const l = bestXi(toClubSeason(c)); return { id: c.clubId, name: c.club, strength: l.overall, gk: l.gk, def: l.def, mid: l.mid, att: l.att }; })
        .sort((a, b) => b.strength - a.strength).slice(0, league.teams - 1);
      rivals.set(leagueId, table);
      return table;
    },
  };
}

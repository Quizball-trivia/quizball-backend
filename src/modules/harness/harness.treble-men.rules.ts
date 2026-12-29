import { z } from 'zod';
import { rosterFits, rosterSchema } from '../room/games/football-treble/football-treble.room.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { searchName } from './harness.football.js';

// Football Treble's list of footballers and leagues: what a new one must keep of the one in the game. The maker on the
// facts computer says who left his club and who comes instead; it does not decide how the game is balanced.

export type Roster = z.infer<typeof rosterSchema>;
export type Man = Roster['players'][number];

/** `was`: the man whose place he takes. `why`: what the records say, in words a person reads in HQ. */
export const menChangeSchema = z.object({ id: z.string().min(1).max(80), was: z.string().trim().min(1).max(80), why: z.string().trim().min(1).max(300) });
export const trebleMenBodySchema = z.object({
  day: z.string().date(),
  leagues: rosterSchema.shape.leagues.max(20),
  players: rosterSchema.shape.players.max(200),
  changes: z.array(menChangeSchema).max(200),
}).strict();
export const trebleListParamSchema = z.object({ list: z.string().regex(/^roster-\d{4}-\d{2}-\d{2}[a-z]?(-[0-9a-f]{6})?$/) });
export type TrebleMenBody = z.infer<typeof trebleMenBodySchema>;
export type MenChange = z.infer<typeof menChangeSchema>;

/** More new men than this at once is no ordinary week, but a fault in the records. */
export const MOST_NEW = 10;
/** A newcomer never makes it more than this many of one club in one league. */
export const MOST_OF_A_CLUB = 3;

const sorted = (points: number[]): string => [...points].sort((a, b) => a - b).join(',');
const nameOf = (r: Roster, league: string): string => r.leagues.find((l) => l.id === league)?.name.en ?? league;
const sameMan = (a: Man | undefined, b: Man): boolean => !!a && searchName(a.name) === searchName(b.name);

/** Pure: whether two lists sell the same men, at the same clubs and points, in the same leagues. */
export function sameList(a: Roster, b: Roster): boolean {
  const words = (r: Roster) => JSON.stringify([
    r.leagues.map((l) => [l.id, l.short, ...ROOM_LOCALES.map((lang) => l.name[lang] ?? '')]).sort((x, y) => x[0]!.localeCompare(y[0]!)),
    r.players.map((p) => [p.id, p.name, p.club, p.league, p.points]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
  ]);
  return words(a) === words(b);
}

/** Pure: everything that is wrong with a new list, each in one sentence. `now`: the list in the game, or null when there is none. */
export function menTroubles(next: Roster, now: Roster | null, changes: readonly MenChange[] = []): string[] {
  const out: string[] = [];
  if (!rosterFits(next)) out.push('A league square has no footballers, a footballer has no league, or an id is there twice');
  for (const l of next.leagues) {
    const missing = ROOM_LOCALES.filter((lang) => !l.name[lang]?.trim());
    if (missing.length) out.push(`${l.name.en ?? l.id} has no name in: ${missing.join(', ')}`);
  }
  const names = next.players.map((p) => searchName(p.name));
  for (const p of next.players.filter((_, i) => names.indexOf(names[i]!) !== i)) out.push(`${p.name} is in the list twice`);
  for (const p of next.players) if (!p.club.trim()) out.push(`${p.name} has no club`);
  if (!now) return out;

  if (next.leagues.map((l) => l.id).sort().join() !== now.leagues.map((l) => l.id).sort().join()) out.push('It has other leagues than the list in the game');
  const before = new Map(now.players.map((p) => [p.id, p]));
  const fresh = next.players.filter((p) => !sameMan(before.get(p.id), p));
  for (const league of new Set([...now.players, ...next.players].map((p) => p.league))) {
    const [a, b] = [next, now].map((r) => sorted(r.players.filter((p) => p.league === league).map((p) => p.points)));
    if (a !== b) out.push(`${nameOf(next, league)} would have other points than now (${a || 'none'} instead of ${b || 'none'})`);
  }
  for (const p of fresh) {
    if (next.players.filter((x) => x.league === p.league && searchName(x.club) === searchName(p.club)).length > MOST_OF_A_CLUB) out.push(`${p.name} would be one of more than ${MOST_OF_A_CLUB} of ${p.club} in ${nameOf(next, p.league)}`);
    const said = changes.find((c) => c.id === p.id);
    const old = before.get(p.id);
    if (!said) out.push(`Nobody says why ${p.name} is new`);
    else if (old && searchName(said.was) !== searchName(old.name)) out.push(`${p.name} is said to come for ${said.was}, but ${old.name} had his place`);
  }
  if (fresh.length > MOST_NEW) out.push(`${fresh.length} men would be new at once, ${MOST_NEW} are the most`);
  return out;
}

export interface LeagueWord { league: string; verdict: 'good' | 'medium' | 'bad'; doubt: string; why: string }
/** `reading`: the reader has not seen all of it. `person`: he, or somebody of the team, finds something wrong. `good`: it may go in. */
export type MenState = { state: 'reading' | 'good'; read: number } | { state: 'person'; read: number; says: string };

/** Pure: what the Quality Reader's words say about a list that waits. Middling is enough: some leagues have no better known men. */
export function menState(roster: Roster, said: readonly LeagueWord[], marked: readonly string[]): MenState {
  const words = new Map(said.map((w) => [w.league, w]));
  const read = roster.leagues.filter((l) => words.has(l.id)).length;
  const wrong = roster.leagues.flatMap((l) => {
    const w = words.get(l.id);
    return marked.includes(l.id) ? [`${nameOf(roster, l.id)}: the team called it bad`] : w && (w.verdict === 'bad' || w.doubt) ? [`${nameOf(roster, l.id)}: ${w.doubt || w.why || 'the reader called it bad'}`] : [];
  });
  if (wrong.length) return { state: 'person', read, says: wrong.join('. ').slice(0, 600) };
  return { state: read < roster.leagues.length ? 'reading' : 'good', read };
}

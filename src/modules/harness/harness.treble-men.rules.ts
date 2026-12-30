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
/** Two lists naming a club the same way mean the same club, also where the table cannot place that name for certain. */
const sameListClub = (a: Man, b: Man, index?: ClubIndex): boolean =>
  sameClub(a, b, index) || (searchName(a.club) === searchName(b.club) && !resolveClubId(a, index) && !resolveClubId(b, index));
/** Same footballer at the same club in the same league; a club or league change goes through the same checks as a newcomer. */
const sameMan = (a: Man | undefined, b: Man, index?: ClubIndex): boolean => !!a && searchName(a.name) === searchName(b.name) && sameListClub(a, b, index) && a.league === b.league;

/** Pure: whether two lists sell the same men, at the same clubs and points, in the same leagues. */
export function sameList(a: Roster, b: Roster): boolean {
  const words = (r: Roster) => JSON.stringify([
    r.leagues.map((l) => [l.id, l.short, ...ROOM_LOCALES.map((lang) => l.name[lang] ?? '')]).sort((x, y) => x[0]!.localeCompare(y[0]!)),
    r.players.map((p) => [p.id, p.name, p.club, p.clubId ?? '', p.league, p.points]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
  ]);
  return words(a) === words(b);
}

/** Pure: everything that is wrong with a new list, each in one sentence. `now`: the list in the game, or null when there is none. */
export function menTroubles(next: Roster, now: Roster | null, changes: readonly MenChange[] = [], aliases?: ClubAliases | ClubIndex): string[] {
  const index = toClubIndex(aliases);
  const out: string[] = [];
  if (!rosterFits(next)) out.push('A league square has no footballers, a footballer has no league, or an id is there twice');
  for (const l of next.leagues) {
    const missing = ROOM_LOCALES.filter((lang) => !l.name[lang]?.trim());
    if (missing.length) out.push(`${l.name.en ?? l.id} has no name in: ${missing.join(', ')}`);
  }
  const names = next.players.map((p) => searchName(p.name));
  for (const p of next.players.filter((_, i) => names.indexOf(names[i]!) !== i)) out.push(`${p.name} is in the list twice`);
  for (const p of next.players) if (!p.club.trim()) out.push(`${p.name} has no club`);
  // One club in a league may never carry two different clubIds (prevents stale/inherited ids splitting one club).
  const clubIds = new Map<string, { label: string; league: string; ids: Set<string> }>();
  for (const p of next.players) {
    const id = (p.clubId ?? '').trim().toLowerCase();
    const core = clubCore(p.club);
    if (!id || !core) continue;
    const key = `${p.league}:${core}`;
    const entry = clubIds.get(key) ?? { label: p.club.trim(), league: p.league, ids: new Set<string>() };
    entry.ids.add(id);
    clubIds.set(key, entry);
  }
  for (const entry of clubIds.values()) {
    if (entry.ids.size > 1) {
      out.push(`${nameOf(next, entry.league)}: ${entry.label} has more than one club id (${[...entry.ids].sort().join(', ')})`);
    }
  }
  if (!now) return out;

  if (next.leagues.map((l) => l.id).sort().join() !== now.leagues.map((l) => l.id).sort().join()) out.push('It has other leagues than the list in the game');
  const before = new Map(now.players.map((p) => [p.id, p]));
  const fresh = next.players.filter((p) => !sameMan(before.get(p.id), p, index));
  for (const league of new Set([...now.players, ...next.players].map((p) => p.league))) {
    const [a, b] = [next, now].map((r) => sorted(r.players.filter((p) => p.league === league).map((p) => p.points)));
    if (a !== b) out.push(`${nameOf(next, league)} would have other points than now (${a || 'none'} instead of ${b || 'none'})`);
  }
  for (const p of fresh) {
    if (next.players.filter((x) => x.league === p.league && sameListClub(x, p, index)).length > MOST_OF_A_CLUB) out.push(`${p.name} would be one of more than ${MOST_OF_A_CLUB} of ${p.club} in ${nameOf(next, p.league)}`);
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

/** A transfer row from harness.transfers (sent daily by the Transfer Watcher). */
export interface TransferMove {
  name: string;
  fromClub: string;
  fromClubId?: string | null;
  toClub: string;
  toClubId?: string | null;
  day: string | null;
  dayKind?: 'moved' | 'news' | null;
  state?: 'counted' | 'missing' | 'waits' | 'unsure' | 'unknown';
  sentAt?: string | null;
}
/** A player row from public.football_players. */
export interface PlayerClub { name: string; currentClub: string | null; currentClubId?: string | null; activeStatus: string; updatedAt?: string | null }
/** A footballer on Football Treble's active board whose club is out of date. */
export interface MovedMan { id: string; name: string; league: string; club: string; nowClub: string; day: string | null; why: string }
/** A footballer whose club could not be checked because one or both club names are missing from `leaderboard_club_aliases`. */
export interface UnplacedMan { id: string; name: string; league: string; club: string; otherClub: string; why: string }
export type ClubAliases = ReadonlyMap<string, string>;
export interface ClubIndex {
  readonly exact: ReadonlyMap<string, string>;
  readonly byFolded: ReadonlyMap<string, string>;
  readonly byCore: ReadonlyMap<string, string>;
  readonly ambiguousCores: ReadonlySet<string>;
}
export type ClubComparison = 'same' | 'different' | 'unplaced';

const CONFIRMED_TRANSFER_STATES = new Set(['counted', 'missing', 'waits']);
const isoDay = (value: string | null | undefined): string | null => /^(\d{4}-\d{2}-\d{2})/.exec((value ?? '').trim())?.[1] ?? null;

/** Bounded lookup keys (lowercase raw + folded) for the non-legend footballers on a Treble roster (at most 200 players). */
export function rosterLookupNames(roster: Roster): string[] {
  const out = new Set<string>();
  for (const p of roster.players) {
    if (p.league === 'LEG') continue;
    const raw = p.name.trim().toLowerCase();
    const folded = searchName(p.name);
    if (raw) out.add(raw);
    if (folded) out.add(folded);
  }
  return [...out];
}

export type ClubRef = string | { club: string; clubId?: string | null };

/**
 * Short club spellings used on Football Treble rosters -> canonical `club_id`s of `public.leaderboard_club_aliases`.
 * Kept only for Treble (never added to `leaderboard_club_aliases`, where short names like "inter" are ambiguous globally).
 */
export const TREBLE_CLUB_ALIASES: Readonly<Record<string, string>> = {
  'man city': 'manchester-city',
  'man united': 'manchester-united',
  'atlético': 'atletico-de-madrid',
  atletico: 'atletico-de-madrid',
  'atlético madrid': 'atletico-de-madrid',
  'atletico madrid': 'atletico-de-madrid',
  inter: 'inter-milan',
  napoli: 'ssc-napoli',
  milan: 'ac-milan',
  bayern: 'fc-bayern-munich',
  dortmund: 'borussia-dortmund',
  leverkusen: 'bayer-04-leverkusen',
  psg: 'paris-saint-germain',
  santos: 'santos-fc',
  racing: 'racing-club',
  'al ittihad': 'wl-al-ittihad',
  'al hilal': 'al-hilal',
  'al ahli': 'wl-al-ahli',
  ajax: 'afc-ajax',
};

const CLUB_NOISE = new Set(['fc', 'cf', 'sc', 'ac', 'afc', 'cd', 'rc', 'sv', 'as', 'ss', 'ud', 'us', 'sk', 'fk', 'nk', 'bk', 'ca', 'ec', 'se', 'cr', 'club', 'de', 'football', 'futbol']);
const clubCore = (club: string): string => {
  const words = searchName(club).split(' ').filter((w) => w && !CLUB_NOISE.has(w));
  return words.length ? words.join(' ') : searchName(club);
};

/**
 * Indexes `public.leaderboard_club_aliases` (`alias -> club_id`) plus `TREBLE_CLUB_ALIASES` for lookup on both sides:
 * exact `lower(trim)` from `leaderboard_club_aliases` first, then `TREBLE_CLUB_ALIASES`, then unambiguous folded
 * (`searchName`) and noise-stripped (`clubCore`) matches within `leaderboard_club_aliases`.
 */
export function buildClubIndex(
  aliases?: ClubAliases,
  trebleAliases: Readonly<Record<string, string>> = TREBLE_CLUB_ALIASES,
): ClubIndex {
  const exact = new Map<string, string>();
  const foldedSets = new Map<string, Set<string>>();
  const coreSets = new Map<string, Set<string>>();
  if (aliases) {
    for (const [rawAlias, rawId] of aliases) {
      const alias = rawAlias.trim().toLowerCase();
      const clubId = rawId.trim().toLowerCase();
      if (!alias || !clubId) continue;
      exact.set(alias, clubId);
      const folded = searchName(alias);
      if (folded) {
        const s = foldedSets.get(folded) ?? new Set<string>();
        s.add(clubId);
        foldedSets.set(folded, s);
      }
      const core = clubCore(alias);
      if (core) {
        const s = coreSets.get(core) ?? new Set<string>();
        s.add(clubId);
        coreSets.set(core, s);
      }
    }
  }
  for (const [rawAlias, rawId] of Object.entries(trebleAliases)) {
    const alias = rawAlias.trim().toLowerCase();
    const clubId = rawId.trim().toLowerCase();
    if (alias && clubId && !exact.has(alias)) exact.set(alias, clubId);
  }
  const byFolded = new Map<string, string>();
  for (const [k, s] of foldedSets) if (s.size === 1) byFolded.set(k, [...s][0]!);
  const byCore = new Map<string, string>();
  const ambiguousCores = new Set<string>();
  for (const [k, s] of coreSets) {
    if (s.size === 1) byCore.set(k, [...s][0]!);
    else if (s.size > 1) ambiguousCores.add(k);
  }
  return { exact, byFolded, byCore, ambiguousCores };
}

/** Pure: lists every non-legend footballer on a Treble roster whose club cannot be placed in `leaderboard_club_aliases` + `TREBLE_CLUB_ALIASES`. */
export function unplacedRosterClubs(roster: Roster, aliases?: ClubAliases | ClubIndex): Array<{ id: string; name: string; league: string; club: string }> {
  const index = toClubIndex(aliases);
  const out: Array<{ id: string; name: string; league: string; club: string }> = [];
  for (const p of roster.players) {
    if (p.league === 'LEG') continue;
    if (!resolveClubId(p, index)) out.push({ id: p.id, name: p.name, league: p.league, club: p.club });
  }
  return out;
}

const isClubIndex = (value: ClubAliases | ClubIndex | undefined): value is ClubIndex =>
  !!value && typeof value === 'object' && 'exact' in value && 'byFolded' in value && 'byCore' in value;

const toClubIndex = (aliases?: ClubAliases | ClubIndex): ClubIndex | undefined =>
  !aliases ? undefined : isClubIndex(aliases) ? aliases : buildClubIndex(aliases);

/** Resolves a club reference to a canonical `club_id` via explicit `clubId` or `leaderboard_club_aliases`, or `null` if unplaced. */
export function resolveClubId(ref: ClubRef, aliases?: ClubAliases | ClubIndex): string | null {
  const explicit = typeof ref === 'string' ? '' : (ref.clubId ?? '').trim().toLowerCase();
  if (explicit) return explicit;
  const index = toClubIndex(aliases);
  if (!index) return null;
  const raw = (typeof ref === 'string' ? ref : ref.club).trim();
  if (!raw) return null;
  const exact = index.exact.get(raw.toLowerCase());
  if (exact) return exact;
  const folded = searchName(raw);
  if (folded) {
    const f = index.byFolded.get(folded);
    if (f) return f;
  }
  const core = clubCore(raw);
  if (core) {
    const c = index.byCore.get(core);
    if (c) return c;
  }
  return null;
}

/**
 * One canonical club identity for change detection, concentration and transfer matching:
 * uses explicit `clubId` or `leaderboard_club_aliases` when resolvable, otherwise the noise-stripped normalized club name.
 */
export function clubIdentity(ref: ClubRef, aliases?: ClubAliases | ClubIndex): string {
  const id = resolveClubId(ref, aliases);
  if (id) return `id:${id}`;
  const core = clubCore(typeof ref === 'string' ? ref : ref.club);
  return core ? `name:${core}` : '';
}

/**
 * Pure: compares two club references using `clubId` and `leaderboard_club_aliases` on both sides.
 * - `'same'`: both resolve to the same canonical `club_id`, or share the same non-empty normalized `clubCore`.
 * - `'different'`: both sides are placed to canonical `club_id`s and those ids differ.
 * - `'unplaced'`: names differ and at least one side cannot be placed in `leaderboard_club_aliases` ("could not check",
 *   never reported as "changed club").
 */
export function compareClubs(a: ClubRef, b: ClubRef, aliases?: ClubAliases | ClubIndex): ClubComparison {
  const index = toClubIndex(aliases);
  const idA = resolveClubId(a, index);
  const idB = resolveClubId(b, index);
  if (idA && idB) return idA === idB ? 'same' : 'different';
  if (!idA && !idB) {
    const [ca, cb] = [clubCore(typeof a === 'string' ? a : a.club), clubCore(typeof b === 'string' ? b : b.club)];
    if (ca && cb && ca === cb && !index?.ambiguousCores.has(ca)) return 'same';
  }
  return 'unplaced';
}

/**
 * Pure: whether two club references name the same club, used uniformly across change detection, club concentration,
 * and transfer matching.
 */
export function sameClub(a: ClubRef, b: ClubRef, aliases?: ClubAliases | ClubIndex): boolean {
  return compareClubs(a, b, aliases) === 'same';
}

/**
 * Pure: checks Football Treble's live list against confirmed transfer records and unique current-club records,
 * resolving clubs on both sides via `public.leaderboard_club_aliases`.
 * - Legends (`league === 'LEG'`) are skipped because they are intentionally listed at the club they are remembered for.
 * - Transfers require confirmed state (`counted`/`missing`/`waits`), `dayKind === 'moved'` with a real `day` on or
 *   before `today`, and `fromClub` matching the listed club.
 * - Any comparison where one or both club names cannot be placed in `leaderboard_club_aliases` goes into `unplaced`
 *   ("could not check", listed quietly), NEVER into `moved` ("changed club").
 */
export function checkRosterClubs(
  roster: Roster,
  transfers: readonly TransferMove[],
  clubs: readonly PlayerClub[] = [],
  opts: { rosterDay?: string; rosterAt?: string; today?: string; aliases?: ClubAliases | ClubIndex } = {},
): { moved: MovedMan[]; unplaced: UnplacedMan[] } {
  const { rosterDay, rosterAt, today } = opts;
  const index = toClubIndex(opts.aliases);
  const byTransfer = new Map<string, TransferMove[]>();
  for (const t of transfers) {
    if (t.state && !CONFIRMED_TRANSFER_STATES.has(t.state)) continue;
    // News-only or undated transfer records never overrule our roster; future transfers are no alarm before their date.
    if (t.dayKind !== 'moved' || !t.day) continue;
    if (today && t.day > today) continue;
    const key = searchName(t.name);
    if (!key) continue;
    const list = byTransfer.get(key) ?? [];
    list.push(t);
    byTransfer.set(key, list);
  }
  // Newest confirmed move date (then sentAt) first per player.
  for (const list of byTransfer.values()) {
    list.sort((a, b) => (b.day ?? '').localeCompare(a.day ?? '') || (b.sentAt ?? '').localeCompare(a.sentAt ?? ''));
  }

  // Only trust football_players rows whose normalized name is unique (avoids false alarms on namesakes).
  const clubMatches = new Map<string, PlayerClub[]>();
  for (const c of clubs) {
    const key = searchName(c.name);
    if (!key) continue;
    const list = clubMatches.get(key) ?? [];
    list.push(c);
    clubMatches.set(key, list);
  }

  const moved: MovedMan[] = [];
  const unplaced: UnplacedMan[] = [];
  for (const p of roster.players) {
    if (p.league === 'LEG') continue;
    const key = searchName(p.name);
    const playerTransfers = byTransfer.get(key) ?? [];
    // Only consider transfers tied to this player's listed club (either leaving it or arriving at it).
    const relevant = playerTransfers.filter((t) => {
      const hasFrom = !!(t.fromClub.trim() || t.fromClubId?.trim());
      const hasTo = !!(t.toClub.trim() || t.toClubId?.trim());
      return (hasFrom && compareClubs({ club: t.fromClub, clubId: t.fromClubId }, p, index) === 'same')
        || (hasTo && compareClubs({ club: t.toClub, clubId: t.toClubId }, p, index) === 'same');
    });
    const latest = relevant[0];
    if (latest && latest.toClub.trim()) {
      const toCmp = compareClubs({ club: latest.toClub, clubId: latest.toClubId }, p, index);
      // Latest confirmed transfer shows he arrived at p.club already: do not override with a potentially older football_players row.
      if (toCmp === 'same') continue;
      const movedDay = latest.day!;
      const predatesRoster = !!rosterDay && movedDay < rosterDay;
      const fromCmp = (latest.fromClub.trim() || latest.fromClubId?.trim())
        ? compareClubs({ club: latest.fromClub, clubId: latest.fromClubId }, p, index)
        : 'unplaced';
      if (!predatesRoster && fromCmp === 'same') {
        if (toCmp === 'different') {
          moved.push({
            id: p.id, name: p.name, league: p.league, club: p.club, nowClub: latest.toClub.trim(), day: movedDay,
            why: `joined ${latest.toClub.trim()} on ${movedDay}`,
          });
        } else {
          unplaced.push({
            id: p.id, name: p.name, league: p.league, club: p.club, otherClub: latest.toClub.trim(),
            why: 'could not check',
          });
        }
        continue;
      }
    } else if (playerTransfers.length > 0) {
      // If a confirmed transfer since rosterDay could not be placed against p.club, note it quietly instead of guessing.
      const unplacedTransfer = playerTransfers.find((t) => {
        if (rosterDay && t.day! < rosterDay) return false;
        const hasFrom = !!(t.fromClub.trim() || t.fromClubId?.trim());
        const hasTo = !!(t.toClub.trim() || t.toClubId?.trim());
        return (hasFrom && compareClubs({ club: t.fromClub, clubId: t.fromClubId }, p, index) === 'unplaced')
          || (hasTo && compareClubs({ club: t.toClub, clubId: t.toClubId }, p, index) === 'unplaced');
      });
      if (unplacedTransfer) {
        const other = unplacedTransfer.toClub.trim() || unplacedTransfer.fromClub.trim();
        unplaced.push({ id: p.id, name: p.name, league: p.league, club: p.club, otherClub: other, why: 'could not check' });
        continue;
      }
    }

    const candidates = clubMatches.get(key);
    if (candidates?.length === 1) {
      const fp = candidates[0]!;
      const updatedDay = isoDay(fp.updatedAt);
      // A football_players row may only speak against the roster when updated AFTER the roster came in (its day, where the moment is not known).
      const rowFresh = rosterAt ? Date.parse(fp.updatedAt ?? '') > Date.parse(rosterAt) : !rosterDay || (!!updatedDay && updatedDay > rosterDay);
      if (rowFresh) {
        if (fp.activeStatus === 'retired') {
          moved.push({ id: p.id, name: p.name, league: p.league, club: p.club, nowClub: 'retired', day: null, why: 'retired' });
          continue;
        }
        if (fp.currentClub?.trim()) {
          const cmp = compareClubs({ club: fp.currentClub, clubId: fp.currentClubId }, p, index);
          if (cmp === 'different') {
            moved.push({ id: p.id, name: p.name, league: p.league, club: p.club, nowClub: fp.currentClub.trim(), day: null, why: `now at ${fp.currentClub.trim()}` });
          } else if (cmp === 'unplaced') {
            unplaced.push({ id: p.id, name: p.name, league: p.league, club: p.club, otherClub: fp.currentClub.trim(), why: 'could not check' });
          }
          continue;
        }
      }
    }

    // Even when no transfer or current_club row exists yet, an unplaceable roster club is a blind spot: surface it quietly.
    if (index && !resolveClubId(p, index)) {
      unplaced.push({ id: p.id, name: p.name, league: p.league, club: p.club, otherClub: '', why: 'could not check' });
    }
  }
  return { moved, unplaced };
}

/**
 * Pure: footballers on Football Treble's live list whose club no longer matches confirmed transfer records or unique
 * current-club records (placed on both sides via `leaderboard_club_aliases`).
 */
export function movedPlayers(
  roster: Roster,
  transfers: readonly TransferMove[],
  clubs: readonly PlayerClub[] = [],
  rosterDay?: string,
  today?: string,
  aliases?: ClubAliases | ClubIndex,
): MovedMan[] {
  return checkRosterClubs(roster, transfers, clubs, { rosterDay, today, aliases }).moved;
}

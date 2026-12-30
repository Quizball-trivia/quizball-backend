import { createHash } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { leaderboardClubs } from '../leaderboards/leaderboard-clubs.js';
import { rosterFits, rosterSchema, ROSTER_TAG } from '../room/games/football-treble/football-treble.room.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { checkRosterClubs, menChangeSchema, menState, menTroubles, rosterLookupNames, sameList, type LeagueWord, type MenChange, type MenState, type MovedMan, type Roster, type TrebleMenBody, type UnplacedMan } from './harness.treble-men.rules.js';

// The footballers on sale in Football Treble. A program on the facts computer compares them with the football database
// every day and sends a new list when somebody left his club. It waits here, switched off, until the Quality Reader has
// read every league of it; then it goes in by itself, or a person puts it in. Matches already dealt keep their own copy.
// The lists are rows of room_pool, as scripts/football-treble-roster-load.ts writes them: one is on, the earlier ones
// stay, so putting one of them back is one tap.

export const GAME = 'football-treble';
export const SHELF = 'men';
const POOL = 'football_treble';
/** Waits for the reader, or for a person. */
const WAITS = 'waits';
/** A person took it out of the game: the maker must not bring the same one again. */
const TAKEN_OUT = 'taken-out';
const AUTO = 'treble.men';

type Db = typeof sql;
interface Row { item_id: string; enabled: boolean; tags: string[]; payload: unknown; created_at: Date; updated_at: Date }
export interface MenList { id: string; on: boolean; waits: boolean; takenOut: boolean; roster: Roster; changes: MenChange[]; at: Date }

/** Pure: a stored row as a list; null when the game could not play it. */
export function listOf(r: Row): MenList | null {
  const roster = rosterSchema.safeParse(r.payload);
  if (!roster.success || !rosterFits(roster.data)) return null;
  const changes = menChangeSchema.array().safeParse((r.payload as { changes?: unknown }).changes);
  return { id: r.item_id, on: r.enabled, waits: r.tags.includes(WAITS), takenOut: r.tags.includes(TAKEN_OUT), roster: roster.data, changes: changes.success ? changes.data : [], at: r.created_at };
}

const rows = (db: Db) => db<Row[]>`
  SELECT item_id, enabled, tags, payload, created_at, updated_at FROM room_pool WHERE game = ${POOL} AND tags @> ${[ROSTER_TAG]}::text[] ORDER BY enabled DESC, created_at DESC, item_id DESC LIMIT 60`;
const listsOf = async (db: Db): Promise<MenList[]> => (await rows(db)).flatMap((r) => listOf(r) ?? []);
/** The same lock as the script: two at once would each leave their own list on. */
const alone = <T>(work: (tx: Db) => Promise<T>): Promise<T> => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('football_treble:roster'))`;
  return work(tx);
}) as Promise<T>;

export const leagueItem = (list: string, league: string): string => `${list}:${league}`;

async function stateOf(db: Db, list: MenList): Promise<MenState> {
  const ids = list.roster.leagues.map((l) => leagueItem(list.id, l.id));
  const said = await db<Array<Omit<LeagueWord, 'league'> & { item_id: string }>>`SELECT item_id, verdict, doubt, why FROM harness.quality_readings WHERE game = ${GAME} AND shelf = ${SHELF} AND item_id = ANY(${ids}::text[])`;
  const marked = await db<Array<{ item_id: string }>>`SELECT DISTINCT item_id FROM harness.content_marks WHERE game = ${GAME} AND shelf = ${SHELF} AND mark = 'bad' AND settled_at IS NULL AND item_id = ANY(${ids}::text[])`;
  const league = (id: string) => id.slice(list.id.length + 1);
  return menState(list.roster, said.map((w) => ({ ...w, league: league(w.item_id) })), marked.map((m) => league(m.item_id)));
}

async function switchTo(tx: Db, list: MenList, by: 'person' | 'reader'): Promise<void> {
  // Only a list a person takes back out counts as refused; one that a newer list follows does not.
  const older = by === 'person' && !list.waits;
  await tx`UPDATE room_pool SET enabled = false, updated_at = now(), tags = CASE WHEN ${older} THEN array_append(array_remove(tags, ${TAKEN_OUT}), ${TAKEN_OUT}) ELSE tags END
            WHERE game = ${POOL} AND tags @> ${[ROSTER_TAG]}::text[] AND enabled AND item_id <> ${list.id}`;
  await tx`UPDATE room_pool SET enabled = true, updated_at = now(), tags = array_remove(array_remove(tags, ${WAITS}), ${TAKEN_OUT}) WHERE game = ${POOL} AND item_id = ${list.id}`;
}

const autoOn = async (db: Db): Promise<boolean> => (await db<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = ${AUTO}), false) AS on`)[0]!.on;

export type MenAnswer = { result: 'same' | 'waits' | 'refused'; says: string; list?: string };

export const trebleMen = {
  lists: (): Promise<MenList[]> => listsOf(sql),
  stateOf: (list: MenList): Promise<MenState> => stateOf(sql, list),

  /** For the maker: the list in the game, which it starts from, and the languages a league needs a name in. */
  async forMaker(): Promise<{ now: Roster | null; waiting: Roster | null; locales: readonly string[] }> {
    const all = await listsOf(sql);
    return { now: all.find((l) => l.on)?.roster ?? null, waiting: all.find((l) => l.waits)?.roster ?? null, locales: ROOM_LOCALES };
  },

  /** The maker's new list: kept, switched off, when it breaks no rule. An earlier one that still waits makes room for it. */
  async receive(body: TrebleMenBody): Promise<MenAnswer> {
    const roster: Roster = { leagues: body.leagues, players: body.players };
    return alone(async (tx) => {
      const all = await listsOf(tx);
      const now = all.find((l) => l.on);
      const waiting = all.filter((l) => l.waits);
      if (waiting.some((l) => sameList(l.roster, roster))) return { result: 'same', says: 'This list waits already' };
      const same = !!now && sameList(now.roster, roster);
      if (!same) {
        const aliases = await leaderboardClubs.aliasMap(tx);
        const troubles = menTroubles(roster, now?.roster ?? null, body.changes, aliases);
        if (troubles.length) return { result: 'refused', says: troubles.join('. ').slice(0, 1_000) };
        if (all.some((l) => l.takenOut && sameList(l.roster, roster))) return { result: 'refused', says: 'A person took this very list out of the game' };
      }
      // What waited is out of date either way, and was never in the game.
      for (const old of waiting) {
        await tx`DELETE FROM harness.quality_readings WHERE game = ${GAME} AND shelf = ${SHELF} AND item_id LIKE ${`${old.id}:%`}`;
        await tx`DELETE FROM room_pool WHERE game = ${POOL} AND item_id = ${old.id} AND NOT enabled`;
      }
      if (same) return { result: 'same', says: 'Everybody is still at his club' };
      const payload = { ...roster, changes: body.changes };
      const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 40);
      // Named after what is in it: a word of the reader on a list that has left can never count for another one.
      const id = `roster-${body.day}-${fingerprint.slice(0, 6)}`;
      if (all.some((l) => l.id === id)) return { result: 'refused', says: 'This very list was in the game today already' };
      await tx`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags, enabled) VALUES (${POOL}, ${id}, 'easy', ${`${id}:${fingerprint}`.slice(0, 60)}, ${tx.json(payload as never)}, ${[ROSTER_TAG, WAITS]}, false)`;
      return { result: 'waits', list: id, says: `${body.changes.length} new, waits for the reader` };
    });
  },

  /** A person's choice: the list that waits, or an earlier one again. After an earlier one nothing goes in by itself until a person allows it again. */
  async put(id: string, userId?: string): Promise<{ list: string; auto: boolean }> {
    const auto = await alone(async (tx) => {
      const list = (await listsOf(tx)).find((l) => l.id === id);
      if (!list) throw new NotFoundError('This list is not there any more');
      if (list.on) throw new ConflictError('This list is in the game already');
      await switchTo(tx, list, 'person');
      if (list.waits) return autoOn(tx);
      await tx`UPDATE harness.policies SET value = 'false'::jsonb, updated_at = now() WHERE key = ${AUTO}`;
      return false;
    });
    logger.info({ list: id, userId }, 'Football Treble: a person chose the list of footballers');
    return { list: id, auto };
  },

  /** The loop's round: a list the reader has read and finds nothing wrong with goes in, when a person has allowed that. */
  async runDue(): Promise<string | null> {
    if (!(await autoOn(sql))) return null;
    const id = await alone(async (tx) => {
      const all = await listsOf(tx);
      const next = all.find((l) => l.waits);
      if (!next || !(await autoOn(tx)) || (await stateOf(tx, next)).state !== 'good') return null;
      // The list in the game may have changed since this one was sent.
      const aliases = await leaderboardClubs.aliasMap(tx);
      if (menTroubles(next.roster, all.find((l) => l.on)?.roster ?? null, next.changes, aliases).length) return null;
      await switchTo(tx, next, 'reader');
      return next.id;
    });
    if (id) logger.info({ list: id }, 'Football Treble has a new list of footballers');
    return id;
  },

  /** The leagues of the list that waits and that nobody has read. */
  async unread(limit: number): Promise<string[]> {
    const next = (await listsOf(sql)).find((l) => l.waits);
    if (!next) return [];
    const ids = next.roster.leagues.map((l) => leagueItem(next.id, l.id));
    const read = new Set((await sql<Array<{ item_id: string }>>`SELECT item_id FROM harness.quality_readings WHERE game = ${GAME} AND shelf = ${SHELF} AND item_id = ANY(${ids}::text[])`).map((r) => r.item_id));
    return ids.filter((i) => !read.has(i)).slice(0, limit);
  },

  /** Checks whether any active footballer on Football Treble's live list changed club (bounded to active roster candidates, resolving clubs on both sides via `leaderboard_club_aliases`). */
  async staleClubs(db: Db = sql, today: string = releaseDay(new Date())): Promise<{ listId: string | null; moved: MovedMan[]; unplaced: UnplacedMan[] }> {
    const active = (await listsOf(db)).find((l) => l.on);
    if (!active) return { listId: null, moved: [], unplaced: [] };
    const names = rosterLookupNames(active.roster);
    if (names.length === 0) return { listId: active.id, moved: [], unplaced: [] };
    const rosterDay = /^roster-(\d{4}-\d{2}-\d{2})/.exec(active.id)?.[1] ?? releaseDay(active.at);
    const aliases = await leaderboardClubs.aliasMap(db);
    const transfers = await db<Array<{ name: string; from_club: string; to_club: string; day: string | null; day_kind: 'moved' | 'news' | null; state: 'counted' | 'missing' | 'waits'; sent_at: Date }>>`
      SELECT name, from_club, to_club, day::text AS day, day_kind, state, sent_at
        FROM harness.transfers
       WHERE season = (SELECT max(season) FROM harness.transfers)
         AND state IN ('counted', 'missing', 'waits')
         AND day_kind = 'moved'
         AND day IS NOT NULL
         AND day <= ${today}::date
         AND lower(btrim(name)) = ANY(${names}::text[])`;
    const clubs = await db<Array<{ name: string; current_club: string | null; active_status: string; updated_at: Date }>>`
      SELECT name, current_club, active_status, updated_at
        FROM public.football_players
       WHERE lower(btrim(name)) = ANY(${names}::text[])
         AND (active_status = 'retired' OR nullif(btrim(current_club), '') IS NOT NULL)`;
    const { moved, unplaced } = checkRosterClubs(
      active.roster,
      transfers.map((t) => ({ name: t.name, fromClub: t.from_club, toClub: t.to_club, day: t.day, dayKind: t.day_kind, state: t.state, sentAt: t.sent_at.toISOString() })),
      clubs.map((c) => ({ name: c.name, currentClub: c.current_club, activeStatus: c.active_status, updatedAt: c.updated_at.toISOString() })),
      { rosterDay, rosterAt: active.at.toISOString(), today, aliases },
    );
    return { listId: active.id, moved, unplaced };
  },

  /** For the alarm: whether the game has a list at all, and what waits for whom. */
  async standing(db: Db = sql): Promise<{ last: Date | null; waiting: { since: Date; forPerson: boolean; says: string } | null }> {
    const stored = await rows(db);
    const all = stored.flatMap((r) => listOf(r) ?? []);
    const next = all.find((l) => l.waits);
    const now = stored.find((r) => r.enabled && all.some((l) => l.id === r.item_id));
    if (!next) return { last: now?.updated_at ?? null, waiting: null };
    const state = await stateOf(db, next);
    const auto = await autoOn(db);
    return { last: now?.updated_at ?? null, waiting: { since: next.at, forPerson: state.state === 'person' || (state.state === 'good' && !auto), says: state.state === 'person' ? state.says : '' } };
  },
};

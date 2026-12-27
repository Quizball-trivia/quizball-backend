import { sql } from '../../db/index.js';
import { MATCHER_VERSION } from '../footballers/footballers.universe.js';
import { TENABLE_MATCHER_VERSION, type EntityKind } from '../tenable/tenable.identify.js';

// Which list of names each game uses. A game's answers are read with a list of footballers (or clubs, managers,
// countries), and a stored day keeps the list it was made with. A day made from now on takes the newest list that is
// finished; days that are stored and matches under way stay on theirs.
//
// Finished means that a player can type every name of it in every alphabet: a list is loaded in steps, and one without
// its Russian, Greek and Arabic names would take answers away. The list a game uses already always counts, so a game
// never goes back to an older one because of names that changed. An undo gives the list it takes back an older date.

type Db = typeof sql;
const ALPHABETS = ['ru', 'el', 'ar'] as const;

/** Whether every footballer of a list has his name in all three alphabets. Compared man by man: that takes a second or two. */
async function isNamed(tx: Db, id: string): Promise<boolean> {
  const [row] = await tx.unsafe<Array<{ named: boolean }>>(`SELECT ${ALPHABETS.map((l) => `(EXISTS (SELECT 1 FROM wordgame_${l}_versions WHERE active) AND NOT EXISTS (SELECT 1 FROM wordgame_players p WHERE p.release_id = $1
    AND NOT EXISTS (SELECT 1 FROM wordgame_${l}_names n WHERE n.version = (SELECT version FROM wordgame_${l}_versions WHERE active) AND n.pid = p.pid)))`).join(' AND ')} AS named`, [id]);
  return row!.named;
}

/**
 * The list of footballers a word game's new day is made with; `current`: the one it uses now. Null: there is none.
 * Only a list that came after the one in use is looked at closely, so on most days this is one small read.
 */
export async function playersList(tx: Db, current: string | null): Promise<string | null> {
  const lists = await tx<Array<{ id: string }>>`SELECT id FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION} ORDER BY created_at DESC, id DESC`;
  for (const { id } of lists) if (id === current || (lists.length > 1 && await isNamed(tx, id))) return id;
  return lists[0]?.id ?? null;
}

/**
 * The list a new Top 10 or Darts 501 day of this kind is made with. Its names in the three alphabets are tied to it by
 * hand once all of them are there (a server keeps the list of every stored day, so that is also a decision about memory), and so are the spellings of the languages the list in use has.
 */
export async function entityList(tx: Db, kind: EntityKind, current: string | null): Promise<{ id: string; since: Date } | null> {
  const player = kind === 'player';
  const [row] = await tx.unsafe<Array<{ id: string; since: Date }>>(`
    SELECT r.id, greatest(r.created_at, ${ALPHABETS.map((l) => `(SELECT created_at FROM tenable_${l}_releases WHERE kind = $2 AND release_id = r.id)`).join(', ')}) AS since
      FROM ${player ? 'wordgame_releases' : 'tenable_entity_releases'} r
     WHERE r.id = $3 OR (r.matcher_version = $1 ${player ? '' : 'AND (r.counts ->> $2)::int > 0'}
       ${ALPHABETS.map((l) => `AND EXISTS (SELECT 1 FROM tenable_${l}_releases WHERE kind = $2 AND release_id = r.id)`).join(' ')}
       AND NOT EXISTS (SELECT 1 FROM tenable_alias_releases a WHERE a.kind = $2 AND a.release_id = $3
         AND NOT EXISTS (SELECT 1 FROM tenable_alias_releases b WHERE b.kind = a.kind AND b.locale = a.locale AND b.release_id = r.id)))
     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`, [player ? MATCHER_VERSION : TENABLE_MATCHER_VERSION, kind, current]);
  return row ?? null;
}

// ── the check HQ shows ──

/** What one game's coming days or rooms were made with. */
export interface MadeWith { key: string; kind: EntityKind | 'pack'; place: 'day' | 'room'; list: string | null; n: number; last: Date }
/** The newest finished list for a game and kind. */
export interface Newest { key: string; kind: MadeWith['kind']; id: string; since: Date }
export interface ListUse {
  key: string;
  name: string;
  kind: MadeWith['kind'];
  newest: string;
  /** Coming days and rooms on another list than the newest one. */
  days: number;
  rooms: number;
  /** One of those days was made although the newest list was there: something still makes them with the old one. */
  wrong: boolean;
}

const NAMES: Readonly<Record<string, string>> = { 'name-chain': 'Name Chain', 'shared-player': 'Played for Both', tenable: 'Top 10', darts501: 'Darts 501', draft: 'Football Draft' };
/** A job that began before the list was there may store its days after it. A game that goes on with the old one is seen a day later. */
const GRACE_MS = 26 * 3_600_000;

/** Pure: each game against the newest list it could use. */
export function listUse(made: readonly MadeWith[], newest: readonly Newest[]): ListUse[] {
  return newest.map((l) => {
    const other = made.filter((m) => m.key === l.key && m.kind === l.kind && m.list !== l.id);
    const count = (place: MadeWith['place']) => other.filter((m) => m.place === place).reduce((n, m) => n + m.n, 0);
    return {
      key: l.key, name: NAMES[l.key] ?? l.key, kind: l.kind, newest: l.id, days: count('day'), rooms: count('room'),
      wrong: other.some((m) => m.place === 'day' && m.last.getTime() > l.since.getTime() + GRACE_MS),
    };
  });
}

// Days first, then the rooms. Connections, Odd One Out, Minesweeper and Horserace look their list up when a day is made.
const readMade = (today: string) => sql<MadeWith[]>`
  WITH days AS (
    SELECT 'name-chain' AS key, 'player' AS kind, chain ->> 'release' AS list, created_at FROM name_chain_days WHERE day >= ${today}::date
    UNION ALL SELECT 'shared-player', 'player', pairs ->> 'release', created_at FROM shared_player_days WHERE day >= ${today}::date
    UNION ALL SELECT 'tenable', list ->> 'kind', list ->> 'release', created_at FROM tenable_days WHERE day >= ${today}::date
    UNION ALL SELECT 'darts501', 'player', category ->> 'release', created_at FROM darts501_days WHERE day >= ${today}::date
    UNION ALL SELECT 'draft', 'pack', setup ->> 'release', created_at FROM draft_days WHERE day >= ${today}::date)
  SELECT key, kind, 'day' AS place, list, count(*)::int AS n, max(created_at) AS last FROM days GROUP BY 1, 2, 4
  UNION ALL
  SELECT replace(game, '_', '-'), CASE WHEN game = 'tenable' THEN payload ->> 'kind' ELSE 'player' END, 'room', payload ->> 'release', count(*)::int, max(created_at)
    FROM room_pool WHERE enabled AND game IN ('name_chain', 'shared_player', 'tenable', 'darts501') GROUP BY 1, 2, 4`;

/** Since when a list could be used: it was there, and so were the names that are on. */
const readSince = (id: string) => sql<Array<{ newest: string; at: Date; since: Date }>>`
  SELECT (SELECT id FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION} ORDER BY created_at DESC, id DESC LIMIT 1) AS newest,
         (SELECT created_at FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION} ORDER BY created_at DESC, id DESC LIMIT 1) AS at,
         greatest(r.created_at, (SELECT created_at FROM wordgame_ru_versions WHERE active), (SELECT created_at FROM wordgame_el_versions WHERE active), (SELECT created_at FROM wordgame_ar_versions WHERE active)) AS since
    FROM wordgame_releases r WHERE r.id = ${id}`;

/** `unfinished`: the newest list of footballers when its names are not all there. No game takes it, and nobody would notice. */
export interface ListCheck { games: ListUse[]; unfinished: { id: string; at: string } | null }

export async function checkLists(today: string): Promise<ListCheck> {
  const made = await readMade(today);
  const newest: Newest[] = [];
  let unfinished: ListCheck['unfinished'] = null;
  /** The list most of a game's coming days are on. */
  const uses = (key: string, kind: MadeWith['kind']) => made.filter((m) => m.key === key && m.kind === kind && m.list).sort((a, z) => Number(a.place === 'room') - Number(z.place === 'room') || z.last.getTime() - a.last.getTime())[0]?.list ?? null;
  for (const key of ['name-chain', 'shared-player']) {
    const id = await playersList(sql, uses(key, 'player'));
    const [row] = id ? await readSince(id) : [];
    if (!id || !row) continue;
    newest.push({ key, kind: 'player', id, since: row.since });
    if (row.newest !== id) unfinished = { id: row.newest, at: row.at.toISOString() };
  }
  for (const [key, kind] of [['tenable', 'player'], ['tenable', 'club'], ['tenable', 'manager'], ['tenable', 'nation'], ['darts501', 'player']] as const) {
    const list = await entityList(sql, kind, uses(key, kind));
    if (list) newest.push({ key, kind, id: list.id, since: list.since });
  }
  const [pack] = await sql<Array<{ id: string; since: Date }>>`SELECT release AS id, created_at AS since FROM draft_packs WHERE active ORDER BY release DESC LIMIT 1`;
  if (pack) newest.push({ key: 'draft', kind: 'pack', ...pack });
  return { games: listUse(made, newest), unfinished };
}

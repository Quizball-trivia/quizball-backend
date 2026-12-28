import { sql, withStatementTimeout } from '../../db/index.js';
import { MATCHER_VERSION } from '../footballers/footballers.universe.js';
import { TENABLE_MATCHER_VERSION, type EntityKind } from '../tenable/tenable.identify.js';
import { databaseNow, noteSince, shortly, sinceWhen } from './harness.since.js';

// Which list of names each game uses. A game's answers are read with a list of footballers (or clubs, managers,
// countries), and a stored day keeps the list it was made with. A day made from now on takes the newest list that is
// finished; days that are stored and matches under way stay on theirs.
//
// Finished means that a player can type every name of it in every alphabet: a list is loaded in steps, and one without
// its Russian, Greek and Arabic names would take answers away. The list in use already always counts, so a game never
// goes back to an older one because of names that changed, and while no other list is finished it stays on that one.
// An undo gives the list it takes back an older date.

type Db = typeof sql;
const ALPHABETS = ['ru', 'el', 'ar'] as const;

/** Every server reads which names are on once a minute, and loading them takes a while: a new list is first asked for when all have had the time. */
const SETTLED_MS = 30 * 60_000;
/** One that is still being loaded is not counted again on every round. */
const UNFINISHED_MS = 10 * 60_000;

/** Older ones are not looked at: what nobody finished in all that time is not coming. */
const NEWEST = 5;

interface List { id: string; players: number; ru: string | null; el: string | null; ar: string | null }
/** The newest lists, and the one in use however old it is. */
const readLists = (tx: Db, current: string | null = null) => tx<List[]>`
  SELECT id, players, (SELECT version FROM wordgame_ru_versions WHERE active) AS ru, (SELECT version FROM wordgame_el_versions WHERE active) AS el, (SELECT version FROM wordgame_ar_versions WHERE active) AS ar
    FROM (SELECT id, players, row_number() OVER (ORDER BY created_at DESC, id DESC) AS place FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION}) r
   WHERE place <= ${NEWEST} OR id = ${current}::text ORDER BY place`;
/** The names of one version never change, and men who are added change the number: what was counted for this holds. */
const stateOf = (l: List) => [l.id, l.players, l.ru, l.el, l.ar].join('|');
const counted = new Map<string, { named: boolean; at: number }>();
let counting: Promise<unknown> = Promise.resolve();

/**
 * Whether all footballers of a list are there, each with his name in all three alphabets, and every alphabet has as many
 * names as it says (the games refuse one that has not). Compared man by man: that takes a second or two, so one at a time.
 */
function isNamed(tx: Db, list: List, now: number): Promise<boolean> {
  const { ru, el, ar } = list;
  if (!ru || !el || !ar) return Promise.resolve(false);
  const key = stateOf(list);
  const count = async (): Promise<boolean> => {
    const known = counted.get(key);
    if (known && (known.named || now - known.at < UNFINISHED_MS)) return known.named;
    const [row] = await tx.unsafe<Array<{ named: boolean }>>(`SELECT (SELECT count(*) FROM wordgame_players WHERE release_id = $1) = $2::int ${ALPHABETS.map((l, i) => `
      AND (SELECT count(*) FROM wordgame_${l}_names WHERE version = $${i + 3}) = (SELECT players FROM wordgame_${l}_versions WHERE version = $${i + 3})
      AND NOT EXISTS (SELECT 1 FROM wordgame_players p WHERE p.release_id = $1 AND NOT EXISTS (SELECT 1 FROM wordgame_${l}_names n WHERE n.version = $${i + 3} AND n.pid = p.pid))`).join('')} AS named`, [list.id, list.players, ru, el, ar]);
    // A few lists and their names at most: more are old ones.
    if (counted.size >= 50) counted.clear();
    counted.set(key, { named: row!.named, at: now });
    return row!.named;
  };
  const mine = counting.then(count);
  counting = mine.catch(() => undefined);
  return mine;
}

/** As long as the check HQ shows may count the names. */
const COUNT_MS = 15_000;

/**
 * Notes which lists are finished: how long they have been is known when a day is made, and the same on every server.
 * Only those newer than what the games use, that one, and the one before it, which an undo goes back to at once. Each
 * is counted once per server, one that is unfinished again on a later round.
 */
export async function noteLists(now?: Date): Promise<void> {
  const { finished, readAt } = await withStatementTimeout(async (t) => {
    const tx = t as unknown as Db;
    const readAt = now ?? await databaseNow(tx);
    const used = [await listOf(tx, 'name-chain'), await listOf(tx, 'shared-player'), await listInUse(tx)];
    const lists = await readLists(tx);
    const places = used.map((id) => lists.findIndex((l) => l.id === id));
    const near = places.includes(-1) ? lists : lists.slice(0, Math.max(...places) + 2);
    const named: string[] = [];
    for (const l of near) if (await isNamed(tx, l, readAt.getTime())) named.push(stateOf(l));
    return { finished: named, readAt };
  }, COUNT_MS);
  await shortly(async (tx) => noteSince(tx, 'lists', finished, readAt));
}
/** Tests only: a server that has just started. */
export function forgetLists(): void { counted.clear(); }

/**
 * The list of footballers a word game's new day is made with; `current`: the one it uses now. Null: none may be used.
 * Only a list that came after the one in use is looked at closely, so on most days this is one small read.
 */
export async function playersList(tx: Db, current: string | null, now: number = Date.now()): Promise<string | null> {
  const lists = await readLists(tx, current);
  if (current !== null && lists[0]?.id === current) return current;
  const since = await sinceWhen(tx, 'lists');
  for (const l of lists) {
    if (l.id === current) return l.id;
    const at = since.get(stateOf(l));
    if (at && now - at.getTime() >= SETTLED_MS && await isNamed(tx, l, now)) return l.id;
  }
  return null;
}

const DAYS_OF = { 'name-chain': ['name_chain_days', 'chain'], 'shared-player': ['shared_player_days', 'pairs'] } as const;
/** The list a word game uses now: of those its days were made with the one that came last. Not that of its last day: a day somebody asked for may have changed places with an older one. */
export async function listOf(tx: Db, game: keyof typeof DAYS_OF): Promise<string | null> {
  const [table, column] = DAYS_OF[game];
  const [row] = await tx.unsafe<Array<{ id: string }>>(`SELECT id FROM wordgame_releases WHERE matcher_version = $1 AND id IN (SELECT ${column} ->> 'release' FROM ${table}) ORDER BY created_at DESC, id DESC LIMIT 1`, [MATCHER_VERSION]);
  return row?.id ?? null;
}

/** The newest list a stored word game day was made with: what the games that store none go by. */
export async function listInUse(tx: Db): Promise<string | null> {
  const [row] = await tx<Array<{ list: string }>>`
    SELECT d.list FROM (SELECT chain ->> 'release' AS list FROM name_chain_days UNION ALL SELECT pairs ->> 'release' FROM shared_player_days) d
      JOIN wordgame_releases r ON r.id = d.list AND r.matcher_version = ${MATCHER_VERSION} ORDER BY r.created_at DESC, r.id DESC LIMIT 1`;
  return row?.list ?? null;
}

/**
 * The newest list Top 10 or Darts 501 could use for this kind. Its names in the three alphabets are tied to it by hand
 * once all of them are there, and so are the spellings of the languages the list in use has. A server keeps the names a
 * list had when it loaded it, so a person moves these two games, and HQ only says that a newer one is there.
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
  /** The same in Top 10 and Darts 501, which a person moves to a newer list. */
  byHand: boolean;
}

/** `entityList`: only a person moves these. */
const BY_HAND: ReadonlySet<string> = new Set(['tenable', 'darts501']);
const NAMES: Readonly<Record<string, string>> = { 'name-chain': 'Name Chain', 'shared-player': 'Played for Both', tenable: 'Top 10', darts501: 'Darts 501', draft: 'Football Draft' };
/** A job that began before the list was there may store its days after it. A game that goes on with the old one is seen a day later. */
const GRACE_MS = 26 * 3_600_000;

/** Pure: each game against the newest list it could use. */
export function listUse(made: readonly MadeWith[], newest: readonly Newest[]): ListUse[] {
  return newest.map((l) => {
    const other = made.filter((m) => m.key === l.key && m.kind === l.kind && m.list !== l.id);
    const count = (place: MadeWith['place']) => other.filter((m) => m.place === place).reduce((n, m) => n + m.n, 0);
    const late = other.some((m) => m.place === 'day' && m.last.getTime() > l.since.getTime() + GRACE_MS);
    return {
      key: l.key, name: NAMES[l.key] ?? l.key, kind: l.kind, newest: l.id, days: count('day'), rooms: count('room'),
      wrong: late && !BY_HAND.has(l.key), byHand: late && BY_HAND.has(l.key),
    };
  });
}

// Days first, then the rooms. Connections, Odd One Out, Minesweeper and Horserace look their list up when a day is made.
const readMade = (tx: Db, today: string) => tx<MadeWith[]>`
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
const readSince = (tx: Db, id: string) => tx<Array<{ newest: string; at: Date; since: Date }>>`
  SELECT (SELECT id FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION} ORDER BY created_at DESC, id DESC LIMIT 1) AS newest,
         (SELECT created_at FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION} ORDER BY created_at DESC, id DESC LIMIT 1) AS at,
         greatest(r.created_at, (SELECT created_at FROM wordgame_ru_versions WHERE active), (SELECT created_at FROM wordgame_el_versions WHERE active), (SELECT created_at FROM wordgame_ar_versions WHERE active)) AS since
    FROM wordgame_releases r WHERE r.id = ${id}`;

/**
 * `unfinished`: the newest list of footballers when its names are not all there. No game takes it, and nobody would notice.
 * `lacks`: new days of these games are made with this list although it has not all its names, because no other has; null in it: there is none at all.
 */
export interface ListCheck { games: ListUse[]; unfinished: { id: string; at: string } | null; lacks: { list: string | null; games: string[] } | null }

export async function checkLists(today: string, tx: Db = sql, now: number = Date.now()): Promise<ListCheck> {
  const made = await readMade(tx, today);
  const newest: Newest[] = [];
  let unfinished: ListCheck['unfinished'] = null;
  /** The list most of a game's coming days are on. */
  const uses = (key: string, kind: MadeWith['kind']) => made.filter((m) => m.key === key && m.kind === kind && m.list).sort((a, z) => Number(a.place === 'room') - Number(z.place === 'room') || z.last.getTime() - a.last.getTime())[0]?.list ?? null;
  const lacking = new Map<string | null, string[]>();
  const finished = await sinceWhen(tx, 'lists');
  // The other word games store no list: they go by the newest stored day of these two.
  for (const [key, current] of [['name-chain', await listOf(tx, 'name-chain')], ['shared-player', await listOf(tx, 'shared-player')], ['others', await listInUse(tx)]] as const) {
    const id = await playersList(tx, current, now);
    const list = id ? (await readLists(tx, id)).find((l) => l.id === id) : undefined;
    if (!list || !(await isNamed(tx, list, now))) lacking.set(id, [...(lacking.get(id) ?? []), NAMES[key] ?? 'the other word games']);
    const [row] = id && key !== 'others' ? await readSince(tx, id) : [];
    if (!id || !row) continue;
    // Its names may have been finished long after it came in: no game could take it before.
    const ready = list && finished.get(stateOf(list));
    newest.push({ key, kind: 'player', id, since: new Date(Math.max(row.since.getTime(), ready ? ready.getTime() + SETTLED_MS : 0)) });
    if (row.newest !== id) unfinished = { id: row.newest, at: row.at.toISOString() };
  }
  // No list at all is worse than one with holes.
  const [worst] = [...lacking].sort(([a], [z]) => Number(a !== null) - Number(z !== null));
  const lacks: ListCheck['lacks'] = worst ? { list: worst[0], games: worst[1] } : null;
  for (const [key, kind] of [['tenable', 'player'], ['tenable', 'club'], ['tenable', 'manager'], ['tenable', 'nation'], ['darts501', 'player']] as const) {
    const latest = await entityList(tx, kind, uses(key, kind));
    if (latest) newest.push({ key, kind, id: latest.id, since: latest.since });
  }
  const [pack] = await tx<Array<{ id: string; since: Date }>>`SELECT release AS id, created_at AS since FROM draft_packs WHERE active ORDER BY release DESC LIMIT 1`;
  if (pack) newest.push({ key: 'draft', kind: 'pack', ...pack });
  return { games: listUse(made, newest), unfinished, lacks };
}

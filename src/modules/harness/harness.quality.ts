import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { SWITCHED_OFF } from '../football-grid/football-grid-hq.repo.js';
import { englishHash } from '../room/content-checks.js';
import { SAME_AS } from './harness.games.js';
import { kickoffItem, LINES, SHELF_PAGE, SHELVES, TYPE_NAMES, upTo, type QualityWord, type ShelfKey, type ReadVerdict, type ShelfDef, type ShelfItem, type ShelfPage, type ShelfQuery } from './harness.game-shelves.js';
import { listedGames } from './harness.content-map.js';
import { setSince } from './harness.since.js';
import { READ_PLACES, type ReadPlace } from './harness.quality-rules.js';
import { checkedOf, checksOn, isOpen, lastCheck, wordOf, type CheckRow } from './harness.doubts.words.js';

// The Quality Reader: an AI editor reads a part of what every game asks, every day, and says whether a fan would enjoy
// it, why not, and what looks untrue (agent `quality-reader`, job `quality_read`; quizball-agents, src/harness/
// quality-reader.ts). HQ shows it at the question and counts it per game. It decides nothing: what looks untrue goes
// to the Doubt Checker (harness.doubts.ts), and a question leaves a game only by a person or by the checkers of facts.

export interface GameQuality {
  read: number;
  good: number;
  medium: number;
  bad: number;
  /** Something in it looks untrue, and nobody has settled it. */
  doubts: number;
  /** Of them: two AIs look them up (none while that is switched off), and only a person can decide. */
  checking: number;
  person: number;
  /** A program outside HQ corrects them. */
  maker: number;
  lastAt: string;
  /** Why the weak ones are weak, the most common first. */
  why: Array<{ reason: string; n: number }>;
}

const AGENT = 'quality-reader';
const AT_ONCE = 20;
/** Of them, at most this many that wait for the word to get into a game: what is in it is read again too. */
const WAITING = 15;
/** What was read stays read this long, unless its text changes. */
export const AGAIN_DAYS = 180;
/** A part of a game that had nothing new to read is left alone this long. */
export const REST_HOURS = 20;
/** One that could not be read is tried again after this: that says nothing about what is in it. */
const TRY_AGAIN_HOURS = 1;
/** The name the parts that cannot be read are noted under, and since when. */
export const CANNOT_READ = 'unread';
/** Places in a reading for the newest of what nobody has read, and as many for what has waited longest. */
const EACH_END = 8;
const TITLE = 600;
/** Room for some fifty names in one line. */
const LINE_TEXT = 1500;
export const homeOf = (game: string) => SAME_AS[game] ?? game;
const titleOf = (s: string) => s.trim().slice(0, TITLE);
/** Pure: all that was read of an item. With other clues, options or another right answer it is a new thing to read. */
export const readWords = (i: Pick<ShelfItem, 'title' | 'lines'>): string => [titleOf(i.title), ...i.lines.slice(0, LINES).map((l) => `${l.mark ?? ''}|${l.text.trim()}`)].join('\n');
/** What is asked now: fixed pieces of SQL, one per list that is kept in a table. `id` as the shelf gives it, `grp` its group, `born` when it came into the game. */
export const LIVE: Readonly<Partial<Record<ShelfKey, string>>> = {
  kickoff: `SELECT item_id AS id, 'zone-match' AS game, '' AS grp, created_at AS born FROM room_pool WHERE game = 'zone_match' AND enabled`,
  room: `SELECT game || ':' || item_id AS id, replace(game, '_', '-') AS game, '' AS grp, created_at AS born FROM room_pool WHERE game <> 'zone_match' AND enabled`,
  duel: `SELECT game || ':' || item_id AS id, 'duels' AS game, game AS grp, created_at AS born FROM duel_pool WHERE enabled`,
  bank: `SELECT id::text AS id, 'ranked' AS game, '' AS grp, created_at AS born FROM questions WHERE type = 'mcq_single' AND status = 'published' AND visibility = 'public'`,
  types: `SELECT q.id::text AS id, 'daily-challenges' AS game, q.type AS grp, coalesce(d.published_at, q.created_at) AS born FROM questions q LEFT JOIN harness.type_drafts d ON d.question_id = q.id AND d.state = 'published'
           WHERE q.type <> 'mcq_single' AND q.status = 'published' AND q.visibility = 'public'`,
  partner: `SELECT p.question_id::text AS id, 'partner-games' AS game, p.game_id AS grp, p.added_at AS born FROM partner_content_pool p JOIN questions q ON q.id = p.question_id AND q.status = 'published' WHERE p.active`,
  sky: `SELECT id::text AS id, 'sky-shot' AS game, '' AS grp, created_at AS born FROM sky_shot_questions WHERE status = 'ready'`,
  cards: `SELECT id::text AS id, 'auction' AS game, '' AS grp, created_at AS born FROM player_clue_cards WHERE status = 'published'`,
  spins: `SELECT id::text AS id, 'squad-spin' AS game, '' AS grp, created_at AS born FROM squad_spin_combos WHERE active`,
  boards: `WITH off AS MATERIALIZED (${SWITCHED_OFF})
           SELECT b.id::text AS id, 'football-grid' AS game, b.theme AS grp, b.created_at AS born FROM football_grid_boards b
             JOIN football_grid_board_certifications c ON c.board_id = b.id AND c.status = 'certified' JOIN football_grid_judge_versions v ON v.id = c.judge_version_id AND v.status = 'active'
            WHERE b.id NOT IN (SELECT board_id FROM off WHERE board_id IS NOT NULL) AND b.release_id NOT IN (SELECT release_id FROM off WHERE board_id IS NULL)`,
  goals: `SELECT id::text AS id, 'guess-the-goal' AS game, '' AS grp, created_at AS born FROM goal_choreographies WHERE status = 'published'`,
};
const KEPT_IN_TABLES = Object.keys(LIVE);
/** Lists of many right answers ("61 answers: …"), which grow and change order by themselves: that is no correction. */
const LONG_LISTS: readonly ShelfKey[] = ['sky', 'spins'];
const answersIn = (lines: ShelfItem['lines']): number => Number(lines.find((l) => l.mark === 'right')?.text.match(/^\d+/)?.[0] ?? 0);
/** Pure: whether an item was put right since it was read: other words, or on a long list another question or an answer less. */
export function corrected(shelf: ShelfKey, was: Pick<ShelfItem, 'title' | 'lines'>, now: Pick<ShelfItem, 'title' | 'lines'>): boolean {
  return LONG_LISTS.includes(shelf) ? titleOf(was.title) !== titleOf(now.title) || answersIn(now.lines) < answersIn(was.lines) : readWords(was) !== readWords(now);
}
export const placeKey = (p: Pick<ReadPlace, 'game' | 'shelf' | 'group'>) => [p.game, p.shelf, p.group ?? ''].join(':');

/** Pure: how a game's questions were read, all of it. */
export function qualityOf(rows: ReadonlyArray<{ game: string; verdict: ReadVerdict; reasons: string[]; doubts: number; person?: number; maker?: number; n: number; last: Date }>, checked = false): Map<string, GameQuality> {
  const out = new Map<string, GameQuality & { count: Map<string, number> }>();
  for (const r of rows) {
    const q = out.get(r.game) ?? { read: 0, good: 0, medium: 0, bad: 0, doubts: 0, checking: 0, person: 0, maker: 0, lastAt: r.last.toISOString(), why: [], count: new Map<string, number>() };
    q.read += r.n;
    q[r.verdict] += r.n;
    q.doubts += r.doubts;
    q.person += r.person ?? 0;
    q.maker += r.maker ?? 0;
    q.checking = checked ? q.doubts - q.person - q.maker : 0;
    if (r.last.toISOString() > q.lastAt) q.lastAt = r.last.toISOString();
    if (r.verdict === 'bad') for (const reason of r.reasons) q.count.set(reason, (q.count.get(reason) ?? 0) + r.n);
    out.set(r.game, q);
  }
  return new Map([...out].map(([game, { count, ...q }]) => [game, { ...q, why: [...count].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n).slice(0, 5) }]));
}

/** Pure: a day whose parts are one puzzle, as one thing to read. It stands at its first part. */
export function asOne(items: readonly ShelfItem[]): ShelfItem[] {
  const [first, ...rest] = items;
  if (!first) return [];
  return [{ ...first, lines: [...first.lines, ...rest.flatMap((i) => [{ text: [i.title, i.lines.map((l) => l.text).join(', ')].filter(Boolean).join(': '), mark: null }])] }];
}

const dayOf = (id: string) => id.slice(0, id.lastIndexOf(':'));

/** Pure: an item as the reader gets it. Without marks where only one answer is listed anyway. */
export function readText(item: Pick<ShelfItem, 'title' | 'lines' | 'tags'>, level = ''): string {
  const marked = new Set(item.lines.map((l) => l.mark)).size > 1;
  return [`${level ? `[${level}] ` : ''}${item.title.trim().slice(0, 400)}`, ...upTo(item.lines, LINES).map((l) => `${marked && l.mark === 'right' ? '*' : ''}${l.text.length > LINE_TEXT ? `${l.text.slice(0, LINE_TEXT)}… (cut here, it goes on)` : l.text}`)].join('\n   ');
}

async function unread(place: ReadPlace): Promise<ShelfItem[]> {
  const waiting = await waitingItems(place);
  if (waiting.length === 0) return unreadLive(place);
  const ids = new Set(waiting.map((i) => i.id));
  return [...waiting, ...(await unreadLive(place)).filter((i) => !ids.has(i.id))].slice(0, AT_ONCE);
}

/** What comes from a past day gets into friends' games by the reader's word, so most of a reading is for it. */
async function waitingItems(place: ReadPlace): Promise<ShelfItem[]> {
  const ids = place.shelf === 'duel' && place.group ? await (await import('./harness.duel-days.js')).duelDays.unread(place.group, WAITING)
    : place.shelf === 'room' && place.game === 'darts501' ? await (await import('./harness.room-days.js')).roomDays.unread(WAITING) : [];
  return ids.length > 0 ? (await SHELVES[place.shelf].items(place.game, { page: 0, ids })).items : [];
}

/** What nobody has read of a list kept in a table: the newest and the one that waits longest by turns, so new ones never keep an old one waiting for good. */
async function inTurn(place: ReadPlace): Promise<string[]> {
  const live = LIVE[place.shelf];
  if (!live) return [];
  const rows = await sql.unsafe<Array<{ id: string }>>(`
    WITH new AS MATERIALIZED (SELECT l.id, l.born FROM (${live}) l WHERE l.game = $1 AND ($2 = '' OR l.grp = $2)
      AND NOT EXISTS (SELECT 1 FROM harness.quality_readings r WHERE r.game = $1 AND r.shelf = $3 AND r.item_id = l.id AND r.read_at > now() - make_interval(days => ${AGAIN_DAYS})))
    SELECT id FROM ((SELECT id, row_number() OVER (ORDER BY born DESC, id) AS n, 1 AS side FROM new ORDER BY 2 LIMIT ${EACH_END})
                    UNION ALL (SELECT id, row_number() OVER (ORDER BY born, id), 2 FROM new ORDER BY 2 LIMIT ${EACH_END})) x ORDER BY n, side`, [homeOf(place.game), place.group ?? '', place.shelf]);
  return [...new Set(rows.map((r) => r.id))];
}

async function unreadLive(place: ReadPlace): Promise<ShelfItem[]> {
  const def: ShelfDef = SHELVES[place.shelf];
  const groups = (await def.groups(place.game)).filter((g) => g.live > 0 && (!place.group || g.key === place.group));
  if (groups.length === 0) return [];
  const byDay = place.shelf === 'days' || place.shelf === 'show';
  const today = new Date().toISOString().slice(0, 10);
  const turn = byDay ? [] : await inTurn(place);
  // Days still to come, the nearest first. For the rest what nobody has read, then any three pages: only there is seen what changed since.
  const pages: ShelfQuery[] = byDay
    ? groups.filter((g) => g.key >= today).sort((a, b) => a.key.localeCompare(b.key)).slice(0, 40).map((g) => ({ group: g.key, page: 0 }))
    : [...(turn.length ? [{ group: place.group, page: 0, ids: turn }] : []), ...Array.from({ length: 3 }, () => {
        const g = groups[Math.floor(Math.random() * groups.length)]!;
        return { group: g.key, page: Math.floor(Math.random() * Math.ceil(g.live / SHELF_PAGE)) };
      })];
  const out = new Map<string, ShelfItem>();
  for (const page of pages) {
    if (out.size >= AT_ONCE) break;
    const { items } = await def.items(place.game, page);
    const live = (place.whole ? asOne(items) : items).filter((i) => i.live && i.title);
    if (live.length === 0) continue;
    if (page.ids) live.sort((a, b) => turn.indexOf(a.id) - turn.indexOf(b.id));
    const known = new Map((await sql<Array<{ item_id: string; title: string; lines: ShelfItem['lines'] }>>`
      SELECT item_id, title, lines FROM harness.quality_readings
       WHERE game = ${homeOf(place.game)} AND shelf = ${place.shelf} AND item_id = ANY(${live.map((i) => i.id)}::text[]) AND read_at > now() - make_interval(days => ${AGAIN_DAYS})`).map((r) => [r.item_id, readWords(r)]));
    for (const i of live) if (out.size < AT_ONCE && known.get(i.id) !== readWords(i)) out.set(i.id, i);
  }
  return [...out.values()];
}

export const qualityReader = {
  /** Per game (games that ask the same questions share theirs): what was said of what was read. */
  async byGame(): Promise<Map<string, GameQuality>> {
    const on = await checksOn();
    const rows = await sql<Array<{ game: string; verdict: ReadVerdict; reasons: string[]; doubts: number; person: number; maker: number; n: number; last: Date }>>`
      SELECT r.game, r.verdict, r.reasons, count(*) FILTER (WHERE ${isOpen(on)})::int AS doubts, count(*) FILTER (WHERE ${isOpen(on)} AND c.state = 'person')::int AS person, count(*) FILTER (WHERE ${isOpen(on)} AND c.state = 'maker')::int AS maker, count(*)::int AS n, max(r.read_at) AS last
        FROM harness.quality_readings r ${lastCheck(on, true)} WHERE NOT r.gone GROUP BY 1, 2, 3`;
    return qualityOf(rows, on);
  },

  /** Kick Off has a judge of its own, before a question gets in (content_quality). His word is kept with the others', so every page of HQ shows it the same way. */
  async copyKickOff(): Promise<number> {
    let copied = 0;
    for (let after = ''; ;) {
      const rows = await sql<Array<Parameters<typeof kickoffItem>[0] & { text_hash: string; verdict: ReadVerdict; reasons: string[]; models: string[]; judged_at: Date }>>`
        SELECT p.item_id, p.difficulty, p.enabled, p.payload, p.created_at, q.text_hash, q.verdict, q.reasons, q.models, q.judged_at
          FROM content_quality q JOIN room_pool p ON p.game = q.game AND p.item_id = q.item_id AND p.enabled
          LEFT JOIN harness.quality_readings r ON r.game = 'zone-match' AND r.shelf = 'kickoff' AND r.item_id = q.item_id
         WHERE q.game = 'zone_match' AND q.item_id > ${after} AND (r.item_id IS NULL OR r.read_at < date_trunc('milliseconds', q.judged_at)) ORDER BY q.item_id LIMIT 300`;
      // His word is about one wording: a question reworded since counts as not judged.
      const said = rows.filter((r) => englishHash(r.payload as Record<string, unknown>) === r.text_hash).map((r) => {
        const item = kickoffItem(r);
        return { item_id: item.id, item_group: item.tags[item.tags.length - 1] ?? '', title: titleOf(item.title), lines: item.lines, tags: item.tags, made_by: item.madeBy.slice(0, 160), verdict: r.verdict, reasons: r.reasons, model: r.models.join(', ').slice(0, 80), read_at: r.judged_at };
      });
      if (said.length) await sql`
        INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, model, read_at)
        SELECT 'zone-match', 'kickoff', s.* FROM jsonb_to_recordset(${sql.json(said as never)}::jsonb) AS s(item_id text, item_group text, title text, lines jsonb, tags text[], made_by text, verdict text, reasons text[], model text, read_at timestamptz)
        ON CONFLICT (game, shelf, item_id) DO UPDATE SET item_group = excluded.item_group, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
          verdict = excluded.verdict, reasons = excluded.reasons, right_share = NULL, doubt = '', why = '', model = excluded.model, read_at = excluded.read_at, gone = false`;
      copied += said.length;
      if (rows.length < 300) return copied;
      after = rows[rows.length - 1]!.item_id;
    }
  },

  /** What left a game is not counted there any more, and is again if it comes back. Days are left alone: a played day was asked. */
  async markGone(): Promise<number> {
    let changed = 0;
    for (const [shelf, live] of Object.entries(LIVE)) {
      changed += (await sql.unsafe(`
        WITH live AS MATERIALIZED (${live}), now AS (SELECT q.game, q.item_id, q.item_id NOT IN (SELECT id FROM live) AS gone FROM harness.quality_readings q WHERE q.shelf = $1)
        UPDATE harness.quality_readings q SET gone = n.gone FROM now n WHERE q.shelf = $1 AND q.game = n.game AND q.item_id = n.item_id AND q.gone <> n.gone`, [shelf])).count;
    }
    return changed;
  },

  /**
   * What was called weak or untrue and has been corrected since: that word was about words nobody is asked any more, so
   * it goes, and the question is new to the reader. (A good one that changed is found when its page is read.)
   * Rounds that wait to get into friends' games are out of them, and are looked at all the same.
   */
  async dropOld(): Promise<number> {
    let dropped = 0;
    const rows = await sql<Array<{ game: string; shelf: ShelfKey; item_id: string; title: string; lines: ShelfItem['lines']; read_at: string }>>`
      SELECT game, shelf, item_id, title, lines, read_at::text AS read_at FROM harness.quality_readings WHERE (NOT gone OR shelf IN ('duel', 'room')) AND shelf = ANY(${KEPT_IN_TABLES}::text[]) AND (verdict <> 'good' OR doubt <> '') ORDER BY game, shelf, item_id`;
    for (let i = 0; i < rows.length;) {
      const { game, shelf } = rows[i]!;
      const part = rows.slice(i, i + SHELF_PAGE).filter((r) => r.game === game && r.shelf === shelf);
      i += part.length;
      const def: ShelfDef = SHELVES[shelf];
      const now = new Map((await def.items(game, { page: 0, ids: part.map((r) => r.item_id) })).items.map((x) => [x.id, x]));
      const old = part.filter((r) => now.has(r.item_id) && corrected(shelf, r, now.get(r.item_id)!));
      // One read again in the meantime stays.
      if (old.length) dropped += (await sql`
        DELETE FROM harness.quality_readings q USING unnest(${old.map((r) => r.item_id)}::text[], ${old.map((r) => r.read_at)}::text[]) AS o(item_id, read_at)
         WHERE q.game = ${game} AND q.shelf = ${shelf} AND q.item_id = o.item_id AND q.read_at = o.read_at::timestamptz`).count;
    }
    return dropped;
  },

  /** What was called weak or untrue under rules that have changed since goes too, and is read again. */
  async dropOutdated(places: readonly ReadPlace[] = READ_PLACES): Promise<number> {
    let dropped = 0;
    for (const p of places) if (p.since) dropped += (await sql`
      DELETE FROM harness.quality_readings WHERE game = ${homeOf(p.game)} AND shelf = ${p.shelf} AND read_at < ${p.since}::timestamptz AND (verdict <> 'good' OR doubt <> '')
        ${p.group ? sql`AND (item_id LIKE ${`${p.group}:%`} OR ${TYPE_NAMES[p.group] ?? ''} = ANY(tags))` : sql``}`).count;
    return dropped;
  },

  /** The page with the reader's word at each item it has read as it is now. Without it the page still opens. */
  async onPage<P extends ShelfPage>(game: string, shelf: string, page: P): Promise<P> {
    if (page.items.length === 0 || shelf === 'judged') return page;
    try {
      const on = await checksOn();
      const rows = await sql<Array<{ item_id: string; title: string; lines: ShelfItem['lines']; verdict: ReadVerdict; reasons: string[]; right_share: number | null; doubt: string; why: string; read_at: Date; checked: CheckRow | null }>>`
        SELECT r.item_id, r.title, r.lines, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.read_at, ${checkedOf(on)} AS checked FROM harness.quality_readings r ${lastCheck(on)}
         WHERE r.game = ANY(${[...new Set([homeOf(game), ...(shelf === 'duel' ? ['duels'] : [])])]}::text[]) AND r.shelf = ${shelf} AND r.item_id = ANY(${page.items.map((i) => i.id)}::text[])`;
      const by = new Map(rows.map((r) => [r.item_id, r]));
      const whole = READ_PLACES.some((p) => p.whole && p.game === homeOf(game) && p.shelf === shelf);
      return { ...page, items: page.items.map((i) => {
        const r = by.get(i.id);
        // Where a day is one puzzle, all its parts were read as one.
        const now = r && whole ? asOne(page.items.filter((x) => dayOf(x.id) === dayOf(i.id)))[0]! : i;
        return r && readWords(r) === readWords(now) ? { ...i, quality: { verdict: r.verdict, reasons: r.reasons, right: r.right_share, doubt: r.doubt, why: r.why, at: r.read_at.toISOString(), ...(r.checked && { check: wordOf(r.checked) }) } satisfies QualityWord } : i;
      }) };
    } catch (error) {
      logger.warn({ err: error, game, shelf }, 'Quality readings unavailable');
      return page;
    }
  },

  /** Gives the reader its next twenty, from the part of a game that has waited longest. */
  async runDue(): Promise<string | null> {
    await qualityReader.copyKickOff().catch((error: unknown) => logger.warn({ err: error }, 'Quality Reader: the word on Kick Off could not be copied'));
    if (Date.now() - lookedForGone > REST_HOURS * 3_600_000) {
      lookedForGone = Date.now();
      await qualityReader.markGone().catch((error: unknown) => logger.warn({ err: error }, 'Quality Reader: could not see what left the games'));
      await qualityReader.dropOld().catch((error: unknown) => logger.warn({ err: error }, 'Quality Reader: could not see what was corrected'));
      await qualityReader.dropOutdated().catch((error: unknown) => logger.warn({ err: error }, 'Quality Reader: could not see what was read under older rules'));
    }
    const [rules] = await sql<Array<{ on: boolean; perDay: number }>>`
      SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'quality.on'), false) AS on, coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'quality.per_day'), 0) AS "perDay"`;
    if (!rules?.on) return null;
    const asked = await sql<Array<{ place: string; at: Date; open: boolean }>>`
      SELECT input ->> 'place' AS place, max(created_at) AS at, bool_or(status IN ('queued', 'running')) AS open FROM harness.jobs WHERE kind = 'quality_read' AND created_at > now() - interval '60 days' GROUP BY 1`;
    // One at a time: a reader without a free account must not pile up work.
    if (asked.some((a) => a.open)) return null;
    const [today] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.jobs WHERE kind = 'quality_read' AND created_at > now() - interval '24 hours'`;
    if (today!.n >= rules.perDay) return null;
    for (const place of nextPlaces(asked, new Set(listedGames().map((g) => g.key)), Date.now()).slice(0, TRIES)) {
      const key = placeKey(place);
      const items = await unread(place).catch((error: unknown) => { logger.warn({ err: error, place: key }, 'Quality Reader: this part of a game could not be read'); return null; });
      await setSince(sql, CANNOT_READ, key, items === null).catch((error: unknown) => logger.warn({ err: error, place: key }, 'Quality Reader: whether it can be read could not be noted'));
      if (!items?.length) { rested.set(key, Date.now() - (items ? 0 : REST_HOURS - TRY_AGAIN_HOURS) * 3_600_000); continue; }
      const said = await sql.begin(async (t) => {
        const tx = t as unknown as typeof sql;
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_quality_read'))`;
        // Another server may have been first.
        const [open] = await tx<Array<{ yes: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.jobs WHERE kind = 'quality_read' AND (status IN ('queued', 'running') OR created_at > now() - interval '5 minutes')) AS yes`;
        if (open!.yes) return null;
        await tx`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('quality_read', ${AGENT}, 6, 1, ${tx.json({
          place: placeKey(place), game: homeOf(place.game), shelf: place.shelf, name: place.name, about: place.about,
          items: items.map((i) => ({ id: i.id, group: i.tags[i.tags.length - 1] ?? '', title: titleOf(i.title), lines: i.lines.slice(0, LINES), tags: i.tags.slice(0, 20), madeBy: i.madeBy.slice(0, 160), text: readText(i) })),
        } as never)})`;
        return `${place.name}: ${items.length} given to the Quality Reader`;
      });
      return said as string | null;
    }
    return null;
  },
};

const TRIES = 4;
let lookedForGone = 0;
/** Parts that had nothing to read, on this server: looked at again after a rest. */
const rested = new Map<string, number>();

/** Pure: the parts of open games in the order they are read: never read first, then the longest ago. */
export function nextPlaces(asked: ReadonlyArray<{ place: string; at: Date }>, open: ReadonlySet<string>, now: number, rests: ReadonlyMap<string, number> = rested): ReadPlace[] {
  const at = new Map(asked.map((a) => [a.place, a.at.getTime()]));
  return READ_PLACES.filter((p) => open.has(p.game) && now - Math.max(rests.get(placeKey(p)) ?? 0, at.get(placeKey(p)) ?? 0) >= REST_HOURS * 3_600_000)
    .sort((a, b) => (at.get(placeKey(a)) ?? 0) - (at.get(placeKey(b)) ?? 0));
}

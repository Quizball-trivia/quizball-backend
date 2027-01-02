import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { checkedOf, checksOn, isOpen, lastCheck, wordOf, type CheckRow, type DoubtWord } from './harness.doubts.words.js';
import { cardDetectiveToday } from '../daily-challenges/card-detective.days.js';
import { DAILY_CHALLENGE_DEFINITIONS } from '../daily-challenges/daily-challenges.definitions.js';
import { missingXiServedSlots, type MissingXiLayoutSlot } from '../daily-challenges/missing-xi-layout.js';
import { byNewGame } from '../games/new-games.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { SWITCHED_OFF } from '../football-grid/football-grid-hq.repo.js';
import { footballGridHqService } from '../football-grid/football-grid-hq.service.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { orderClues } from '../pistas/pistas.content.js';
import { contentMap, DAY_READERS, directoryOf, entityNames, pageLines, type DayReader, type DaySection } from './harness.content-map.js';
import { daysWithWeak, judgedDay, judgeSays, turnedDown } from './harness.days.judge.js';
import { lookNotes, looksWeak } from './harness.days.look.js';
import { READ_GAMES, readerNotes } from './harness.days.readers.js';
import { releasesInUse, standingOf, TOP_TEN, usedLists, type TopList } from './harness.days.top10.js';
import { SAME_AS } from './harness.games.js';
import { GOAL_MAKER } from './harness.goal-boards.rules.js';
import { IMPORTED_MAKER, isImported } from './harness.import-origin.js';
import { DAILY_GAMES, notPlayable } from './harness.runway.js';

// Everything a game asks, wherever it is stored, in one shape: a shelf holds groups (a category, a kind, a day) and a
// group holds things a person can read, with the right answer marked. HQ → Content → Games made by reads only this.
//
// A new place where content is kept needs one entry in SHELVES and its key at its game in GAME_SHELVES.

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const en = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v).en) || str(Object.values(obj(v))[0]));
const missingIn = (v: unknown): string[] => ROOM_LOCALES.filter((l) => !str(obj(v)[l]).trim());

export interface ShelfGroup {
  key: string;
  name: string;
  /** In the game now; and stored without being played (switched off, a draft, not offered). */
  live: number;
  off: number;
  /** Added in the last 14 days. */
  fresh: number;
  lastAt: string | null;
  /** Its parts, such as easy, medium and hard. */
  split: Array<{ name: string; n: number }>;
  note: string;
}
export type LineMark = 'right' | 'wrong' | null;
export type ReadVerdict = 'good' | 'medium' | 'bad';
/** What the Quality Reader said of an item (harness.quality.ts). `right`: of 100 fans, how many would get it right. `doubt`: what looks untrue in it. */
export interface QualityWord { verdict: ReadVerdict; reasons: string[]; right: number | null; doubt: string; why: string; at: string; /** What became of the doubt. */ check?: DoubtWord }
export interface ShelfItem {
  id: string;
  title: string;
  lines: Array<{ text: string; mark: LineMark }>;
  tags: string[];
  /** Languages the question itself is not written in. */
  missing: string[];
  madeBy: string;
  madeAt: string | null;
  live: boolean;
  sources: string[];
  /** Why it is not in the game, or what somebody said about it. */
  note: string;
  /** What the team said about it (harness.marks.ts), once read. */
  marks?: Array<{ mark: 'good' | 'bad'; reasons: string[]; note: string; by: string; at: string; mine: boolean }>;
  quality?: QualityWord;
  /** The list it belongs to, where it is shown in another one. */
  shelf?: string;
}
export interface ShelfPage { total: number; items: ShelfItem[] }
export interface ShelfQuery { group?: string; q?: string; page: number; /** These alone, a page of them at most: how something that was read reads now. Lists kept in a table know them; days do not. */ ids?: readonly string[] }
export const SHELF_PAGE = 30;
const only = (column: ReturnType<typeof sql>, ids: readonly string[] | undefined) => (ids ? sql`AND ${column} = ANY(${[...ids]}::text[])` : sql``);

const right = (text: string) => ({ text, mark: 'right' as const });
const wrong = (text: string) => ({ text, mark: 'wrong' as const });
const plain = (text: string) => ({ text, mark: null });
const many = (names: string[], shown = 60) => names.slice(0, shown).join(', ') + (names.length > shown ? ` and ${names.length - shown} more` : '');

/** What is shown and read of one thing at most: the longest lists of answers have about sixty. */
export const LINES = 60;
/** Pure: the first lines. When there are more, the last one says how many, so nobody takes a list for complete that is not. */
export const upTo = (lines: ShelfItem['lines'], most: number): ShelfItem['lines'] =>
  (lines.length > most ? [...lines.slice(0, most - 1), { text: `and ${lines.length - most + 1} more`, mark: lines[most - 1]!.mark }] : lines);

/** The positions as the player sees them: older line-ups are stored mirrored and turned round when they are served. */
function lineUp(p: J): J[] {
  const slots = arr(p.slots).map(obj);
  if (!slots.every((s) => typeof s.x === 'number' && typeof s.y === 'number' && typeof s.position === 'string')) return slots;
  return missingXiServedSlots({ slots: slots as Array<J & MissingXiLayoutSlot>, verified: { source: str(obj(p.verified).source) }, layout_version: Number(p.layout_version) || null });
}

/** Pure: what a question asks beside its text, with the right answer marked, for every kind of question we store. `most`: lines at most, and with Infinity no line is cut either. */
export function questionLines(type: string, payload: unknown, most = LINES): ShelfItem['lines'] {
  const p = obj(payload);
  const lines = ((): ShelfItem['lines'] => {
    switch (type) {
      case 'mcq_single': case 'true_false': case 'imposter_multi_select':
        return arr(p.options).map(obj).map((o) => (o.is_correct === true ? right(en(o.text)) : wrong(en(o.text))));
      case 'clue_chain':
        return [...arr(p.clues).map(obj).map((c, i) => plain(`${i + 1}. ${en(c.content)}`)), right(en(p.display_answer))];
      case 'career_path':
        return [plain(arr(p.clubs).map(en).join(' → ')), right(en(p.display_answer))];
      case 'football_logic':
        return [right(en(p.display_answer))];
      // sort_value is the place in the right order, whichever way the values run (matches.service).
      case 'put_in_order':
        return arr(p.items).map(obj).sort((a, b) => Number(a.sort_value) - Number(b.sort_value)).map((x, i) => right(`${i + 1}. ${en(x.label)}`));
      case 'high_low':
        return arr(p.matchups).map(obj).map((m) => plain(`${en(m.left_name)} ${str(m.left_value)}, ${en(m.right_name)} ${str(m.right_value)}`));
      case 'stat_sniper':
        return [right(`${str(p.value)} ${en(p.unit)}`.trim())];
      case 'countdown_list':
        return arr(p.answer_groups).map(obj).map((g) => right(en(g.display)));
      case 'missing_xi':
        return lineUp(p).map((s) => right([str(s.number), en(s.name), str(s.position)].filter(Boolean).join(' ')));
      case 'pass_chain':
        return [plain(`Shortest way: ${str(p.par)} passes`), right(arr(p.solution).map(obj).flatMap((s) => [en(s.via), en(s.name)]).filter(Boolean).join(' → '))];
      default: return [];
    }
  })();
  return upTo(lines.map((l) => ({ ...l, text: l.text.trim().slice(0, most === Infinity ? undefined : 400) })).filter((l) => l.text), most);
}

/** Pure: the question itself. Some kinds keep it in the payload, and a few have none of their own. */
export function questionTitle(type: string, prompt: unknown, payload: unknown, most = 400): string {
  const p = obj(payload);
  if (type === 'high_low') return en(p.stat_label) || en(prompt);
  if (type === 'missing_xi') return en(p.match_label) || en(prompt);
  return (en(prompt) || en(p.prompt)).slice(0, most);
}

/** Pure: the pages a question was written from. HQ keeps them per claim, others as plain links. */
export function sourceLinks(value: unknown): string[] {
  const found = arr(value).flatMap((s) => (typeof s === 'string' ? [s] : [str(obj(s).url), str(obj(s).source), ...arr(obj(s).sources).map(str)]));
  return [...new Set(found.filter((u) => /^https?:\/\//.test(u)))].slice(0, 8);
}

export const issueText = (v: unknown) => arr(v).map((i) => str(i) || str(obj(i).problem) || str(obj(i).message)).filter(Boolean).join('. ').slice(0, 600);
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

interface CountRow { key: string | null; name: string | null; split: string | null; live: number; off: number; fresh: number; last: Date | null; note?: string | null }
/** Pure: counted rows (one per group and part) as groups. */
export function groupsOf(rows: readonly CountRow[]): ShelfGroup[] {
  const by = new Map<string, ShelfGroup>();
  for (const r of rows) {
    const key = r.key ?? '';
    const g = by.get(key) ?? { key, name: r.name || key || 'No group', live: 0, off: 0, fresh: 0, lastAt: null, split: [], note: r.note ?? '' };
    g.live += r.live;
    g.off += r.off;
    g.fresh += r.fresh;
    const last = iso(r.last);
    if (last && (!g.lastAt || last > g.lastAt)) g.lastAt = last;
    if (r.split && r.live) g.split.push({ name: r.split, n: r.live });
    by.set(key, g);
  }
  const order = ['easy', 'medium', 'normal', 'hard'];
  for (const g of by.values()) g.split.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name) || b.n - a.n);
  return [...by.values()];
}
const byStock = (a: ShelfGroup, b: ShelfGroup) => b.live - a.live || b.off - a.off || a.name.localeCompare(b.name);

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export interface ShelfDef {
  title: string;
  /** What a group is, and what is in it, one and many. */
  group: [string, string];
  item: [string, string];
  /** A page of its own, where more can be done with it. */
  href?: string;
  /** Words can be looked for across all its groups. */
  search?: boolean;
  /** What a group's key looks like, where the database would refuse anything else. */
  groupIs?: RegExp;
  groups: (game: string) => Promise<ShelfGroup[]>;
  items: (game: string, query: ShelfQuery) => Promise<ShelfPage>;
}

// ── the question bank ──

export const TYPE_NAMES: Readonly<Record<string, string>> = {
  mcq_single: 'Multiple choice', true_false: DAILY_CHALLENGE_DEFINITIONS.trueFalse.title.en, clue_chain: DAILY_CHALLENGE_DEFINITIONS.clues.title.en,
  countdown_list: DAILY_CHALLENGE_DEFINITIONS.countdown.title.en, put_in_order: DAILY_CHALLENGE_DEFINITIONS.putInOrder.title.en,
  imposter_multi_select: DAILY_CHALLENGE_DEFINITIONS.imposter.title.en, career_path: DAILY_CHALLENGE_DEFINITIONS.careerPath.title.en,
  high_low: DAILY_CHALLENGE_DEFINITIONS.highLow.title.en, football_logic: DAILY_CHALLENGE_DEFINITIONS.footballLogic.title.en,
  missing_xi: DAILY_CHALLENGE_DEFINITIONS.missingXi.title.en, pass_chain: DAILY_CHALLENGE_DEFINITIONS.passChain.title.en, stat_sniper: DAILY_CHALLENGE_DEFINITIONS.statSniper.title.en,
};
const FREECROCO_GAMES: Readonly<Record<string, string>> = { 'higher-lower': 'Higher or Lower', 'true-false': 'True or False', 'pick-em': "Pick'em", countdown: 'Countdown', 'career-path': 'Career Path' };

/** Who puts drafts of the Daily Challenges into the game by itself (harness.daily-types.ts). */
export const DAILY_MAKER = 'Daily questions maker';
/** Players without an account share one set a day, kept until midnight UTC (daily-challenges.service.ts). Taking a question out does not reach into it. */
export const GUESTS_TODAY = 'Players without an account may still get it until 04:00 at night (Georgia): their set of the day is already made. Everybody else stops getting it at once.';
/** Pure: whether a question taken out at this moment may still be in the set of players without an account. */
export const guestsMayHaveIt = (out: Date, now = new Date()): boolean => out.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
/** A draft may have waited for months: a question that maker published is as old as the day it went live. (Of `questions q`.) */
const fromLine = () => sql`LEFT JOIN harness.type_drafts d ON d.question_id = q.id AND d.state = 'published'`;
const madeAt = () => sql`coalesce(d.published_at, q.created_at)`;
const publishedNote = (said: unknown) => {
  const changes = arr(obj(said).changes).map(str).filter(Boolean);
  return `Judged, answered blind, checked on web pages and read in all languages before it went live${changes.length ? `. Put right: ${changes.join('; ')}` : ''}`.slice(0, 600);
};

interface QuestionRow { id: string; type: string; difficulty: string; visibility: string; prompt: unknown; payload: unknown; made_at: Date; category: string | null; total: number; said: unknown }
async function questionPage(where: ReturnType<typeof sql>, page: number): Promise<ShelfPage> {
  const rows = await sql<QuestionRow[]>`
    SELECT q.id, q.type, q.difficulty, q.visibility, q.prompt, p.payload, ${madeAt()} AS made_at, d.said, c.name ->> 'en' AS category, l.total
      FROM (SELECT q.id, count(*) OVER ()::int AS total FROM questions q ${fromLine()} WHERE q.status = 'published' AND ${where}
             ORDER BY ${madeAt()} DESC, q.id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}) l
      JOIN questions q ON q.id = l.id ${fromLine()} LEFT JOIN question_payloads p ON p.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
     ORDER BY ${madeAt()} DESC, q.id`;
  const made = rows.length ? await sql<Array<{ question_id: string; sources: unknown; scope: unknown }>>`SELECT question_id, sources, scope FROM harness.items WHERE question_id = ANY(${rows.map((r) => r.id)})` : [];
  const byAgents = new Map(made.map((m) => [m.question_id, m]));
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map((r) => {
      const itemRow = byAgents.get(r.id);
      const madeBy = r.said ? (isImported(r.said) ? IMPORTED_MAKER : DAILY_MAKER) : itemRow ? (isImported(itemRow.scope) ? IMPORTED_MAKER : 'HQ agents') : 'Loaded by a person';
      return {
        id: r.id, title: questionTitle(r.type, r.prompt, r.payload), lines: questionLines(r.type, r.payload),
        tags: [r.difficulty, ...(r.type === 'mcq_single' ? [] : [TYPE_NAMES[r.type] ?? r.type]), r.category ?? ''].filter(Boolean),
        missing: missingIn(r.prompt), madeBy, madeAt: iso(r.made_at), live: r.visibility === 'public',
        sources: sourceLinks(r.said ? obj(r.said).sources : itemRow?.sources), note: r.visibility === 'local' ? 'Only for the players of its country: HQ → Local content says who gets it' : r.visibility !== 'public' ? 'Kept for a show, so players do not get it here' : r.said ? publishedNote(r.said) : '',
      };
    }),
  };
}
const words = (q: string | undefined, ids?: readonly string[]) => sql`${q ? sql`AND q.prompt ->> 'en' ILIKE ${like(q)}` : sql``} ${ids ? sql`AND q.id = ANY(${[...ids]}::uuid[])` : sql``}`;

const bank: ShelfDef = {
  title: 'Questions', group: ['category', 'categories'], item: ['question', 'questions'], search: true, groupIs: ID,
  groups: async () => {
    const rows = await sql<Array<CountRow & { active: boolean }>>`
      SELECT c.id AS key, c.name ->> 'en' AS name, c.is_active AS active, q.difficulty AS split,
             count(*) FILTER (WHERE q.visibility = 'public')::int AS live, count(*) FILTER (WHERE q.visibility <> 'public')::int AS off,
             count(*) FILTER (WHERE q.created_at > now() - interval '14 days')::int AS fresh, max(q.created_at) AS last
        FROM questions q JOIN categories c ON c.id = q.category_id
       WHERE q.status = 'published' AND q.type = 'mcq_single' GROUP BY 1, 2, 3, 4`;
    return groupsOf(rows.map((r) => ({ ...r, note: r.active ? '' : 'Players cannot choose it' }))).sort(byStock);
  },
  items: (_game, { group, q, page, ids }) => questionPage(sql`q.type = 'mcq_single' ${group ? sql`AND q.category_id = ${group}::uuid` : sql``} ${words(q, ids)}`, page),
};

const DAILY_TYPES = Object.keys(TYPE_NAMES).filter((t) => t !== 'mcq_single');
const types: ShelfDef = {
  title: 'Questions', group: ['kind', 'kinds'], item: ['question', 'questions'], search: true,
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT q.type AS key, NULL AS name, q.difficulty AS split, count(*) FILTER (WHERE q.visibility = 'public')::int AS live, count(*) FILTER (WHERE q.visibility <> 'public')::int AS off,
             count(*) FILTER (WHERE ${madeAt()} > now() - interval '14 days')::int AS fresh, max(${madeAt()}) AS last
        FROM questions q ${fromLine()} WHERE q.status = 'published' AND q.type = ANY(${DAILY_TYPES}) GROUP BY 1, 3`;
    const [{ dailyTypes }, { NO_DRAFTS }] = await Promise.all([import('./harness.daily-types.js'), import('./harness.daily-types.rules.js')]);
    const line = await dailyTypes.byKind().catch((error: unknown) => { logger.warn({ err: error }, 'Daily Challenges: what waits could not be counted'); return null; });
    return groupsOf(rows.map((r) => ({ ...r, name: TYPE_NAMES[r.key ?? ''] ?? r.key, note: NO_DRAFTS[r.key ?? ''] ?? lineNote(line?.get(r.key ?? '')) }))).sort(byStock);
  },
  items: (_game, { group, q, page, ids }) => questionPage(sql`q.type = ANY(${group ? [group] : DAILY_TYPES}) ${words(q, ids)}`, page),
};

/** Pure: what the maker did for a kind and what still waits, in a few words. */
export function lineNote(n: { waiting: number; checking: number; live: number; imported?: number; refused: number; lastLive: Date | null } | undefined): string {
  if (!n) return '';
  const by = n.live ? `${n.live} put in by the ${DAILY_MAKER}, the last on ${new Date(n.lastLive!).toLocaleDateString('en-GB', { timeZone: 'Asia/Tbilisi', day: 'numeric', month: 'long' })}` : '';
  return [`${n.waiting.toLocaleString('en-US')} drafts wait`, n.checking ? `${n.checking} being checked` : '', by, n.imported ? `${n.imported} imported` : '', n.refused ? `${n.refused} turned down` : ''].filter(Boolean).join(', ');
}

/** The drafts that maker did not let in, and why. */
const STOPPED: Readonly<Record<string, string>> = { refused: 'turned down', dropped: 'may come back', undone: 'taken out' };
const newest = () => sql`d.state = ANY(${Object.keys(STOPPED)}::text[]) AND NOT EXISTS (SELECT 1 FROM harness.type_drafts n WHERE n.question_id = d.question_id AND n.created_at > d.created_at)`;
const stopped: ShelfDef = {
  title: 'Drafts the checkers turned down', group: ['kind', 'kinds'], item: ['draft', 'drafts'],
  groups: async () => {
    const rows = await sql<Array<CountRow & { state: string }>>`
      SELECT d.kind AS key, NULL AS name, NULL AS split, 0 AS live, count(*)::int AS off, count(*) FILTER (WHERE d.updated_at > now() - interval '14 days')::int AS fresh, max(d.updated_at) AS last
        FROM harness.type_drafts d WHERE ${newest()} GROUP BY 1`;
    return groupsOf(rows.map((r) => ({ ...r, name: TYPE_NAMES[r.key ?? ''] ?? r.key }))).sort(byStock);
  },
  items: async (_game, { group, page, ids }) => {
    const rows = await sql<Array<{ question_id: string; kind: string; state: string; before: unknown; after: unknown; said: unknown; reason: string; undone_by: string | null; updated_at: Date; total: number }>>`
      SELECT d.question_id, d.kind, d.state, d.before, d.after, d.said, d.reason, d.undone_by, d.updated_at, count(*) OVER ()::int AS total FROM harness.type_drafts d
       WHERE ${newest()} ${group ? sql`AND d.kind = ${group}` : sql``} ${ids ? sql`AND d.question_id = ANY(${[...ids]}::uuid[])` : sql``} ORDER BY d.updated_at DESC, d.id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => {
        const text = obj(r.after ?? r.before);
        const facts = obj(obj(r.said).facts);
        return {
          id: r.question_id, title: questionTitle(r.kind, text.prompt, text.payload), lines: questionLines(r.kind, text.payload), tags: [str(obj(r.before).difficulty), TYPE_NAMES[r.kind] ?? r.kind, STOPPED[r.state]!].filter(Boolean),
          missing: [], madeBy: isImported(r.said) ? IMPORTED_MAKER : 'A waiting draft', madeAt: iso(r.updated_at), live: false, sources: sourceLinks(arr(facts.claims)),
          note: r.state === 'undone' ? `Taken out of the game: ${r.undone_by ?? 'nobody said why'}${guestsMayHaveIt(new Date(r.updated_at)) ? `. ${GUESTS_TODAY}` : ''}` : r.reason || 'No reason was kept',
        };
      }),
    };
  },
};

const partner: ShelfDef = {
  title: 'Questions given to the partner', group: ['game', 'games'], item: ['question', 'questions'], search: true,
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT p.game_id AS key, NULL AS name, q.difficulty AS split, count(*) FILTER (WHERE p.active)::int AS live, count(*) FILTER (WHERE NOT p.active)::int AS off,
             count(*) FILTER (WHERE p.added_at > now() - interval '14 days')::int AS fresh, max(p.added_at) AS last
        FROM partner_content_pool p JOIN questions q ON q.id = p.question_id GROUP BY 1, 3`;
    return groupsOf(rows.map((r) => ({ ...r, name: FREECROCO_GAMES[r.key ?? ''] ?? r.key }))).sort(byStock);
  },
  items: (_game, { group, q, page, ids }) => questionPage(sql`q.id IN (SELECT question_id FROM partner_content_pool WHERE active ${group ? sql`AND game_id = ${group}` : sql``}) ${words(q, ids)}`, page),
};

const refused: ShelfDef = {
  title: 'Thrown out by the checkers', group: ['category', 'categories'], item: ['question', 'questions'], groupIs: ID,
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT i.category_id AS key, c.name ->> 'en' AS name, CASE i.stage WHEN 'escalated' THEN 'waits for a person' ELSE 'thrown out' END AS split,
             0 AS live, count(*)::int AS off, count(*) FILTER (WHERE i.updated_at > now() - interval '14 days')::int AS fresh, max(i.updated_at) AS last
        FROM harness.items i LEFT JOIN categories c ON c.id = i.category_id WHERE i.stage IN ('rejected', 'escalated') GROUP BY 1, 2, 3`;
    return groupsOf(rows).sort(byStock);
  },
  items: async (_game, { group, page }) => {
    const rows = await sql<Array<{ id: string; stage: string; difficulty: string; payload: unknown; sources: unknown; scope: unknown; last_issues: unknown; updated_at: Date; category: string | null; total: number }>>`
      SELECT i.id, i.stage, i.difficulty, i.payload, i.sources, i.scope, i.last_issues, i.updated_at, c.name ->> 'en' AS category, count(*) OVER ()::int AS total
        FROM harness.items i LEFT JOIN categories c ON c.id = i.category_id
       WHERE i.stage IN ('rejected', 'escalated') ${group ? sql`AND i.category_id = ${group}::uuid` : sql``}
       ORDER BY i.updated_at DESC, i.id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => ({
        id: r.id, title: en(obj(r.payload).prompt), lines: questionLines('mcq_single', r.payload), tags: [r.difficulty, r.category ?? '', r.stage === 'escalated' ? 'waits for a person' : ''].filter(Boolean),
        missing: [], madeBy: isImported(r.scope) ? IMPORTED_MAKER : 'HQ agents', madeAt: iso(r.updated_at), live: false, sources: sourceLinks(r.sources), note: issueText(r.last_issues) || 'No reason was kept',
      })),
    };
  },
};

// ── the pools games draw from ──

export interface PoolRow { game: string; item_id: string; difficulty: string; enabled: boolean; payload: unknown; tags: string[]; created_at: Date; total: number; day_part?: string | null; held?: string | null }
const ROOM_GAME: Readonly<Record<string, string>> = { 'zone-match': 'zone_match', 'shared-player': 'shared_player', 'dato-falso': 'dato_falso', 'football-race': 'football_race', 'name-chain': 'name_chain' };
const roomGame = (game: string) => ROOM_GAME[game] ?? game;

const kickoff: ShelfDef = {
  title: 'Questions', group: ['category', 'categories'], item: ['question', 'questions'], search: true, href: '/hq/content/kick-off',
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT coalesce(payload -> 'category' ->> 'id', '') AS key, max(payload -> 'category' -> 'name' ->> 'en') AS name, difficulty AS split,
             count(*) FILTER (WHERE enabled)::int AS live, count(*) FILTER (WHERE NOT enabled)::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last
        FROM room_pool WHERE game = 'zone_match' GROUP BY 1, 3`;
    return groupsOf(rows).map((g) => (g.key ? g : { ...g, key: 'none', name: 'No category', note: 'Left from before they had one, never asked' })).sort(byStock);
  },
  items: async (_game, { group, q, page, ids }) => {
    const rows = await sql<PoolRow[]>`
      SELECT game, item_id, difficulty, enabled, payload, tags, created_at, count(*) OVER ()::int AS total FROM room_pool
       WHERE game = 'zone_match' ${only(sql`item_id`, ids)} ${group === 'none' ? sql`AND payload -> 'category' ->> 'id' IS NULL` : group ? sql`AND payload -> 'category' ->> 'id' = ${group}` : sql``}
         ${q ? sql`AND payload -> 'prompt' ->> 'en' ILIKE ${like(q)}` : sql``}
       ORDER BY enabled DESC, created_at DESC, item_id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return { total: rows[0]?.total ?? 0, items: rows.map(kickoffItem) };
  },
};

/** Pure: a Kick Off question or number question. */
export function kickoffItem(r: Pick<PoolRow, 'item_id' | 'difficulty' | 'enabled' | 'payload' | 'created_at'>): ShelfItem {
  const p = obj(r.payload);
  const options = arr(p.options);
  return {
    id: r.item_id, title: en(p.prompt), tags: [r.difficulty, options.length ? '' : 'number', en(obj(p.category).name)].filter(Boolean),
    lines: options.length ? options.map((o, i) => (i === Number(p.correctIndex) ? right(en(o)) : wrong(en(o)))) : [right(`${str(p.value)} ${en(p.unit)}`.trim())],
    missing: missingIn(p.prompt), madeBy: str(p.source) || 'Question bank', madeAt: iso(r.created_at), live: r.enabled, sources: [], note: r.enabled ? '' : 'Switched off',
  };
}

const ROOM_KINDS: Readonly<Record<string, string>> = { fee: 'Transfer fees', value: 'Market values', attendance: 'Attendances', goals: 'Goals', height: 'Heights', apps: 'Matches played', year: 'Years', points: 'Points', count: 'Other numbers' };
const languageName = (code: string) => new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;

/** How a set from the friends' pool is wrapped so the reader of the same game's days can read it. */
const AS_DAY: Readonly<Record<string, (p: J) => { payload: J; extra?: J }>> = {
  conexiones: (p) => ({ payload: { board: p } }),
  dato_falso: (p) => ({ payload: { cards: [p] } }),
  shared_player: (p) => ({ payload: { pairs: [p], release: p.release } }),
  buscaminas: (p) => ({ payload: { rounds: [p] }, extra: { answers: { [str(p.id)]: p.ok } } }),
  pistas: (p) => ({ payload: { value: [p] } }),
  minuto: (p) => ({ payload: { value: [p] } }),
};
const READER_OF: Readonly<Record<string, string>> = { dato_falso: 'dato-falso', shared_player: 'shared-player' };

type Reading = { reader: DayReader; payload: J; extra: J } | null;
export function readingOf(r: Pick<PoolRow, 'game' | 'payload'>): Reading {
  const reader = DAY_READERS[READER_OF[r.game] ?? r.game];
  const wrapped = AS_DAY[r.game]?.(obj(r.payload));
  return reader && r.game !== 'codenames' ? { reader, payload: wrapped?.payload ?? obj(r.payload), extra: wrapped?.extra ?? {} } : null;
}

/** A page of stored sets. The names of all of them are read at once, one read per directory. */
export async function poolItems(rows: readonly PoolRow[]): Promise<ShelfItem[]> {
  const readings = rows.map(readingOf);
  const placeOf = (payload: J) => { const from = directoryOf(payload); return `${from.kind}|${from.release}`; };
  const wanted = new Map<string, { kind: string; release: string; ids: string[] }>();
  for (const x of readings) {
    if (!x?.reader.entities) continue;
    const key = placeOf(x.payload);
    wanted.set(key, { ...directoryOf(x.payload), ids: [...(wanted.get(key)?.ids ?? []), ...x.reader.entities(x.payload)] });
  }
  // Kept apart: one id can be another man in another release.
  const names = new Map<string, Map<string, string>>();
  for (const [key, { ids, ...from }] of wanted) names.set(key, await entityNames(from, ids));
  return rows.map((r, i) => { const x = readings[i] ?? null; return poolItem(r, x, x ? names.get(placeOf(x.payload)) : undefined); });
}

/** Why what came from a past day is not asked with friends. */
const HELD: Readonly<Record<string, string>> = { '': 'Asked only when the Quality Reader calls it good', language: 'Not there in every language yet', repeat: 'Duels have the same one already' };

/** Pure: one stored set, read by the reader of the same game's days. */
export function poolItem(r: PoolRow, reading: Reading, names: ReadonlyMap<string, string> = new Map()): ShelfItem {
  const p = obj(r.payload);
  const base = { id: `${r.game}:${r.item_id}`, tags: [r.difficulty].filter(Boolean), madeBy: r.day_part ? `From the day of ${dayText(r.day_part.slice(0, 10))}` : 'Loaded by a person', madeAt: iso(r.created_at), live: r.enabled, sources: [], note: r.enabled ? '' : r.day_part ? HELD[r.held ?? ''] ?? HELD['']! : 'Switched off' };
  if (r.game === 'aproximado') return { ...base, ...(r.tags?.includes('kick-off') ? { madeBy: 'Taken from Kick Off' } : {}), title: en(p.prompt), lines: [right(`${str(p.value)} ${en(p.unit)}`.trim())], missing: missingIn(p.prompt) };
  if (r.game === 'codenames') return { ...base, title: str(p.word), tags: [languageName(str(p.lang))], lines: [`In football: ${str(p.football)}`, `Otherwise: ${str(p.other)}`, `Clues: ${arr(p.clues).map(str).join(', ')}`].map(plain), missing: [] };
  if (r.game === 'ultimo') return { ...base, title: en(p.title), lines: [plain(en(p.hint)), right(many(arr(p.answers).map(obj).map((a) => en(a.display))))].filter((l) => l.text), missing: missingIn(p.title) };
  if (!reading) return { ...base, title: r.item_id, lines: [plain(str(p.tournament) || 'The game reads this set by its number')], missing: [] };
  const sections = reading.reader.read(reading.payload, (id) => names.get(id) ?? id, reading.extra).sections.map((s) => ({ ...s, lines: pageLines(s.lines) }));
  const [first, ...rest] = sections;
  if (r.game === 'conexiones') return { ...base, title: `Board ${r.item_id}`, lines: sections.map((s) => right(`${s.title}: ${s.lines.join(', ')}`)), missing: [] };
  return { ...base, title: first?.title ?? r.item_id, lines: [...(first?.lines ?? []), ...rest.flatMap((s) => [s.title, ...s.lines])].map(markSection).slice(0, 40), missing: [] };
}

/** Pure: a line of a day's section with its mark, where the reader says which one is right or false. */
export function markSection(line: string): { text: string; mark: LineMark } {
  if (line.startsWith('Fit: ') || /^Minute \d/.test(line)) return right(line);
  if (line.startsWith('Mines: ') || line.endsWith(' (the false one)')) return wrong(line);
  return plain(line);
}

/** Pure: which languages have the fewest sets to draw from, when not all have the same. */
export function fewestSets(counts: ReadonlyMap<string, number>): string {
  const least = Math.min(...counts.values());
  if (counts.size === 0 || least === Math.max(...counts.values())) return '';
  const who = [...counts].filter(([, n]) => n === least).map(([code]) => languageName(code)).sort();
  return `Only ${least} of them for ${who.length > 4 ? `${who.slice(0, 3).join(', ')} and ${who.length - 3} more languages` : who.join(', ')}: a set made for one country is dealt only there`;
}
/** Per level, how many sets a table can be dealt in each language: one without a country of its own is for everybody. */
async function setsByLanguage(game: string): Promise<Map<string, string>> {
  const rows = await sql<Array<{ level: string; lang: string; n: number }>>`
    SELECT p.difficulty AS level, l.lang, count(*) FILTER (WHERE 'aud:all' = ANY(p.tags) OR 'aud:' || l.lang = ANY(p.tags) OR NOT EXISTS (SELECT 1 FROM unnest(p.tags) AS t WHERE t LIKE 'aud:%'))::int AS n
      FROM room_pool p CROSS JOIN unnest(${[...ROOM_LOCALES]}::text[]) AS l(lang) WHERE p.game = ${roomGame(game)} AND p.enabled GROUP BY 1, 2`;
  const by = new Map<string, Map<string, number>>();
  for (const r of rows) by.set(r.level, (by.get(r.level) ?? new Map<string, number>()).set(r.lang, r.n));
  return new Map([...by].map(([level, counts]) => [level, fewestSets(counts)]));
}

const room: ShelfDef = {
  title: 'Sets for playing with friends and online', group: ['level', 'levels'], item: ['set', 'sets'],
  groups: async (game) => {
    const key = game === 'aproximado' ? sql`coalesce(payload ->> 'kind', 'other')` : game === 'codenames' ? sql`payload ->> 'lang'` : sql`difficulty`;
    const rows = await sql<CountRow[]>`
      SELECT ${key} AS key, NULL AS name, ${game === 'aproximado' ? sql`difficulty` : sql`NULL`} AS split, count(*) FILTER (WHERE enabled)::int AS live, count(*) FILTER (WHERE NOT enabled)::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last
        FROM room_pool WHERE game = ${roomGame(game)} ${game === 'codenames' ? sql`AND payload ->> 'lang' IS NOT NULL` : sql``} GROUP BY 1, 3`;
    const name = (k: string) => (game === 'aproximado' ? (ROOM_KINDS[k] ?? k) : game === 'codenames' ? languageName(k) : k);
    const notes = game === 'tenable' ? await setsByLanguage(game) : null;
    return groupsOf(rows.map((r) => ({ ...r, name: name(r.key ?? ''), note: notes?.get(r.key ?? '') }))).sort(byStock);
  },
  items: async (game, { group, page, ids }) => {
    // Codenames had picture cards before its words: those have no language and are not words.
    const all = game === 'codenames' ? sql`AND payload ->> 'lang' IS NOT NULL` : sql``;
    const where = !group ? all : game === 'aproximado' ? sql`AND coalesce(payload ->> 'kind', 'other') = ${group}` : game === 'codenames' ? sql`AND payload ->> 'lang' = ${group}` : sql`AND difficulty = ${group}`;
    const rows = await sql<PoolRow[]>`
      SELECT game, item_id, difficulty, enabled, payload, tags, created_at, (SELECT substr(t, 5) FROM unnest(tags) t WHERE t LIKE 'day:%' LIMIT 1) AS day_part, count(*) OVER ()::int AS total FROM room_pool
       WHERE game = ${roomGame(game)} ${where} ${only(sql`game || ':' || item_id`, ids)} ORDER BY enabled DESC, created_at DESC, item_id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return { total: rows[0]?.total ?? 0, items: await poolItems(rows) };
  },
};

const DUEL_NAMES: Readonly<Record<string, string>> = { buscaminas: 'Minesweeper', pistas: 'Who Am I?', minuto: 'What Minute?', ultimo: 'Last Answer Standing' };
const duel: ShelfDef = {
  title: 'Rounds for friend duels', group: ['game', 'games'], item: ['round', 'rounds'],
  groups: async (game) => {
    const own = game !== 'duels';
    const rows = await sql<CountRow[]>`
      SELECT ${own ? sql`difficulty` : sql`game`} AS key, NULL AS name, ${own ? sql`NULL` : sql`difficulty`} AS split, count(*) FILTER (WHERE enabled)::int AS live, count(*) FILTER (WHERE NOT enabled)::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last
        FROM duel_pool WHERE ${own ? sql`game = ${game}` : sql`true`} GROUP BY 1, 3`;
    return groupsOf(rows.map((r) => ({ ...r, name: DUEL_NAMES[r.key ?? ''] ?? r.key }))).sort(byStock);
  },
  items: async (game, { group, page, ids }) => {
    const own = game !== 'duels';
    const rows = await sql<PoolRow[]>`
      SELECT game, item_id, difficulty, enabled, payload, '{}'::text[] AS tags, created_at, day_part, held, count(*) OVER ()::int AS total FROM duel_pool
       WHERE ${own ? sql`game = ${game}` : sql`true`} ${group ? (own ? sql`AND difficulty = ${group}` : sql`AND game = ${group}`) : sql``} ${only(sql`game || ':' || item_id`, ids)}
       ORDER BY enabled DESC, created_at DESC, item_id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return { total: rows[0]?.total ?? 0, items: await poolItems(rows) };
  },
};

// ── the calendar, and what the agents are making for it ──

export const dayText = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const sectionItem = (day: string, stored: string | null) => (s: DaySection, i: number): ShelfItem => ({
  id: `${day}:${i}`, title: s.title, lines: s.lines.map(markSection), tags: [], missing: [], madeBy: '', madeAt: stored, live: true, sources: [], note: '',
});
const todayIn = (game: string): string => (game === 'card-detective' ? cardDetectiveToday(new Date()) : releaseDay(new Date()));
const days: ShelfDef = {
  title: 'Days', group: ['day', 'days'], item: ['part', 'parts'],
  groups: async (game) => {
    const daily = DAILY_GAMES.find((d) => d.key === game);
    // A game whose new days table is not in this database yet has no days to show.
    const [has] = daily ? await sql<Array<{ yes: boolean }>>`SELECT to_regclass(${`public.${daily.table}`}) IS NOT NULL AS yes` : [];
    if (!daily || !has?.yes) return [];
    const today = todayIn(game);
    // The table's name comes from the fixed list, never from the request.
    const rows = await sql.unsafe<Array<{ day: string; number: number; added: Date | null }>>(
      `SELECT day::text AS day, number, created_at AS added FROM public.${daily.table} WHERE day >= $1::date - 7${notPlayable(game)} ORDER BY day`, [today]);
    const fresh = Date.now() - 14 * 86_400_000;
    // The calendar matters more than this note. Limit the lookup to the upcoming dates shown by the shelf.
    const shown = rows.filter((r) => r.day >= today).map((r) => r.day);
    const weak = await daysWithWeak(game, daily.table, shown).catch((error: unknown) => { logger.warn({ err: error, game }, 'Which days hold a weak puzzle is unavailable'); return null; });
    const looked = await looksWeak(game, shown).catch((error: unknown) => { logger.warn({ err: error, game }, 'Which days were found weak is unavailable'); return new Set<string>(); });
    const next = rows.find((r) => r.day >= today)?.day;
    const note = (day: string) => (day < today ? 'Played' : [...(day === today ? ['Today'] : []), ...(weak?.has(day) ? ['One weak puzzle'] : looked.has(day) ? ['Looks weak'] : []), ...(!weak && day === next ? ['Which days hold a weak puzzle could not be looked up'] : [])].join(' · '));
    return rows.map((r) => ({ key: r.day, name: dayText(r.day), live: 1, off: 0, fresh: r.added && new Date(r.added).getTime() > fresh ? 1 : 0, lastAt: iso(r.added), split: [], note: note(r.day) }));
  },
  items: async (game, { group }) => {
    const day = await contentMap.day(game, group || todayIn(game));
    const daily = DAILY_GAMES.find((d) => d.key === game);
    // The day itself matters more than what the judge said of it.
    const said = daily && !READ_GAMES.some((g) => g === game) ? await judgedDay(game, day.day, daily.table).catch((error: unknown) => { logger.warn({ err: error, game }, 'What the Day Judge said is unavailable'); return null; }) : new Map<number, never>();
    const found = await (READ_GAMES.some((g) => g === game) ? readerNotes : lookNotes)(game, day.day).catch((error: unknown) => { logger.warn({ err: error, game }, 'What was found of this day is unavailable'); return null; });
    const unknown = !said ? 'What the Day Judge said could not be looked up' : !found ? 'What was found of this day could not be looked up' : '';
    // A board is judged as a whole; its word stands at the first group.
    return { total: day.sections.length, items: day.sections.map(sectionItem(day.day, day.storedAt)).map((item, i) => { const v = said?.get(i); const note = v ? judgeSays(v) : found?.get(i) ?? (i === 0 ? unknown : ''); return note ? { ...item, note } : item; }) };
  },
};

const ROUND_GROUPS: ReadonlyArray<[string, string]> = [
  ['planned', 'Waits to be written'], ['written', 'Waits for the fact check'], ['checked', 'Waits for translation'], ['localized', 'Waits for the language check'],
  ['ready', 'Ready for a day'], ['used', 'In a day'], ['dropped', 'Thrown out'],
];
const rounds: ShelfDef = {
  title: 'What the agents wrote', group: ['step', 'steps'], item: ['round', 'rounds'],
  groups: async (game) => {
    const rows = await sql<CountRow[]>`
      SELECT status AS key, NULL AS name, difficulty AS split, count(*) FILTER (WHERE status <> 'dropped')::int AS live, count(*) FILTER (WHERE status = 'dropped')::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(updated_at) AS last
        FROM harness.day_rounds WHERE game = ${game} GROUP BY 1, 3`;
    const found = new Map(groupsOf(rows).map((g) => [g.key, g]));
    return ROUND_GROUPS.flatMap(([key, name]) => { const g = found.get(key); return g ? [{ ...g, name }] : []; });
  },
  items: async (game, { group, page }) => {
    const rows = await sql<Array<{ id: string; status: string; difficulty: string; subject: string; hint: string | null; note: string | null; draft: unknown; checked: unknown; used_on: string | null; created_at: Date; total: number }>>`
      SELECT id, status, difficulty, subject, hint, note, draft, checked, used_on::text AS used_on, created_at, count(*) OVER ()::int AS total FROM harness.day_rounds
       WHERE game = ${game} ${group ? sql`AND status = ${group}` : sql``} ORDER BY updated_at DESC, id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return { total: rows[0]?.total ?? 0, items: rows.map(roundItem) };
  },
};

const PLAYS: ReadonlyMap<string, string> = new Map([['GK', 'Goalkeeper'], ['DF', 'Defender'], ['MF', 'Midfielder'], ['FW', 'Forward']]);
/**
 * Pure: the clues of a Who Am I? round in the order players open them: the three short ones storedRound (harness.days.ts)
 * picks, dealt out between the written ones by the game's own rule. Empty while they are not written, and for the other games.
 */
export function roundClues(draft: Record<string, unknown>): string[] {
  const written = arr(draft.facts).map((f) => str(f) || str(obj(f).text)).filter(Boolean);
  if (!written.length || !str(draft.confed)) return [];
  const born = typeof draft.born === 'number' ? draft.born : 0;
  const foot = draft.foot === 'left' || draft.foot === 'right' ? { kind: 'foot' as const, text: `Plays with the ${draft.foot} foot` } : null;
  const decade = Number.isInteger(born) && born > 0 ? { kind: 'decade' as const, text: `Born in the ${Math.floor(born / 10) * 10}s` } : null;
  const third = foot && (born >= 1990 || !decade) ? foot : decade;
  const short = [{ kind: 'confed' as const, text: `From a ${str(draft.confed)} country` }, { kind: 'position' as const, text: PLAYS.get(str(draft.position)) ?? str(draft.position) }, ...(third ? [third] : [])];
  return orderClues([...short.filter((c) => c.text), ...written.map((text) => ({ kind: 'fact' as const, text }))]).map((c) => c.text);
}

/** Pure: a round the agents wrote for a day, as far as it got. */
export function roundItem(r: { id: string; status: string; difficulty: string; subject: string; hint: string | null; note: string | null; draft: unknown; checked: unknown; used_on: string | null; created_at: Date }): ShelfItem {
  const draft = Object.keys(obj(r.checked)).length ? obj(r.checked) : obj(r.draft);
  const facts = arr(draft.facts).map(obj);
  const clues = roundClues(draft);
  const answers = arr(draft.answers).map((a) => str(a) || str(obj(a).display) || str(obj(a).name)).filter(Boolean);
  return {
    id: r.id, title: r.subject, madeBy: 'Day Builder', madeAt: iso(r.created_at), live: r.status === 'used', missing: [],
    tags: [r.difficulty, r.used_on ? `in the game of ${dayText(r.used_on)}` : ''].filter(Boolean),
    // In Who Am I? the `hint` is the planner's note to the writer, no clue: it is shown only until there are clues.
    lines: [...(clues.length ? clues.map((c, i) => plain(`${i + 1}. ${c}`)) : [...(r.hint ? [plain(r.hint)] : []), ...facts.map((f) => plain(str(f.text)))]), ...(answers.length ? [right(many(answers))] : [])].filter((l) => l.text).slice(0, 40),
    sources: [...new Set([...sourceLinks(facts), ...sourceLinks(draft.sources), ...sourceLinks(draft.answers)])].slice(0, 8), note: whyFailed(r.note),
  };
}

/** Pure: a worker's error in plain words. It can hold a whole web page or a command, which helps nobody here. */
export function whyFailed(error: string | null | undefined): string {
  const e = (error ?? '').trim();
  if (!e) return '';
  if (/usage limit|rate.?limit|quota/i.test(e)) return 'The AI account had reached its limit';
  if (/exit 137|\bkilled\b/i.test(e)) return 'The checking program was stopped because the server ran out of memory';
  if (/timed? ?out|timeout|exit 143/i.test(e)) return 'It took too long and was stopped';
  if (/did not match the schema|no JSON/i.test(e)) return 'The AI answered in a form the program could not read';
  if (/waiting for an account/i.test(e)) return /^waiting for an account \(busy\)/i.test(e) ? 'Its AI account is busy: it goes on in a minute' : 'It waits for a free AI account';
  if (/gave up:|exit \d+/i.test(e)) return 'The program stopped with an error';
  return e.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 300);
}

// ── the rest ──

const SKY_KINDS: Readonly<Record<string, string>> = { footballer: 'Footballers', club: 'Clubs', country: 'Countries', term: 'Words and things', manager: 'Managers', stadium: 'Stadiums', competition: 'Competitions' };
const sky: ShelfDef = {
  title: 'Question library', group: ['kind', 'kinds'], item: ['question', 'questions'], search: true, href: '/hq/content/sky-shot',
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT coalesce(content ->> 'kind', 'other') AS key, NULL AS name, NULL AS split, count(*) FILTER (WHERE status = 'ready')::int AS live, count(*) FILTER (WHERE status <> 'ready')::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last FROM sky_shot_questions GROUP BY 1`;
    return groupsOf(rows.map((r) => ({ ...r, name: SKY_KINDS[r.key ?? ''] ?? r.key }))).sort(byStock);
  },
  items: async (_game, { group, q, page, ids }) => {
    const rows = await sql<Array<{ id: string; status: string; source: string; content: unknown; note: string | null; created_at: Date; total: number }>>`
      SELECT id, status, source, content, note, created_at, count(*) OVER ()::int AS total FROM sky_shot_questions
       WHERE true ${only(sql`id::text`, ids)} ${group ? sql`AND coalesce(content ->> 'kind', 'other') = ${group}` : sql``} ${q ? sql`AND content -> 'question' ->> 'en' ILIKE ${like(q)}` : sql``}
       ORDER BY created_at DESC, id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => {
        const c = obj(r.content);
        const answers = arr(c.answers).map(obj).map((a) => en(a.name));
        return {
          id: r.id, title: en(c.question), lines: [plain(str(c.rule)), right(`${answers.length} answers: ${many(answers)}`)].filter((l) => l.text), tags: [], missing: missingIn(c.question),
          madeBy: r.source === 'agent' ? 'Sky Shot builder' : 'A person', madeAt: iso(r.created_at), live: r.status === 'ready', sources: [], note: str(r.note),
        };
      }),
    };
  },
};

const euros = (v: string): string => (Number(v) < 1_000_000 ? `€${Math.round(Number(v) / 1_000).toLocaleString('en-US')},000` : `€${Math.round(Number(v) / 100_000) / 10} million`);
/** What players bid on in Auction: footballers by name, in packs. Their figures are worked out from our records. */
const packs: ShelfDef = {
  title: 'Packs', group: ['pack', 'packs'], item: ['footballer', 'footballers'], search: true,
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT p.slug AS key, p.title ->> 'en' AS name, coalesce(c.position_group, f.position_group) AS split, count(c.*) FILTER (WHERE p.status = 'active')::int AS live, count(c.*) FILTER (WHERE p.status <> 'active')::int AS off,
             count(*) FILTER (WHERE c.created_at > now() - interval '14 days')::int AS fresh, max(c.created_at) AS last,
             coalesce('For players ' || nullif(concat_ws(' or ', CASE WHEN cardinality(p.audience_countries) > 0 THEN 'in ' || array_to_string(p.audience_countries, ', ') END,
                                                          CASE WHEN cardinality(p.audience_languages) > 0 THEN 'who read ' || array_to_string(p.audience_languages, ', ') END), ''), '') AS note
        FROM auction_packs p JOIN auction_pack_cards c ON c.pack_id = p.id JOIN football_players f ON f.id = c.football_player_id GROUP BY p.id, 3 ORDER BY p.sort_order, p.slug`;
    return groupsOf(rows.map((r) => ({ ...r, split: r.split && (POSITIONS[r.split] ?? r.split) })));
  },
  // One row for a footballer, whatever the number of packs he is in.
  items: async (_game, { group, q, page, ids }) => {
    const rows = await sql<Array<{ id: string; name: string; packs: string[]; live: boolean; lines: string[] | null; club: string | null; nation: string | null; now_eur: string | null; best_eur: string | null; rating: number | null; prime: number | null; made_at: Date; total: number }>>`
      SELECT f.id, f.name, array_agg(p.title ->> 'en' ORDER BY p.sort_order, p.slug) AS packs, bool_or(p.status = 'active') AS live, array_agg(DISTINCT coalesce(c.position_group, f.position_group)) FILTER (WHERE coalesce(c.position_group, f.position_group) IS NOT NULL) AS lines, f.current_club AS club, f.nationality AS nation,
             nullif(f.current_value_eur, 0) AS now_eur, nullif(greatest(f.peak_value_eur, f.current_value_eur), 0) AS best_eur, f.auction_rating AS rating, f.auction_prime_rating AS prime, max(c.created_at) AS made_at, count(*) OVER ()::int AS total
        FROM football_players f JOIN auction_pack_cards c ON c.football_player_id = f.id JOIN auction_packs p ON p.id = c.pack_id
       WHERE true ${only(sql`f.id::text`, ids)} ${q ? sql`AND f.name ILIKE ${like(q)}` : sql``}
       GROUP BY f.id ${group ? sql`HAVING bool_or(p.slug = ${group})` : sql``}
       ORDER BY f.current_value_eur DESC NULLS LAST, f.name, f.id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => ({
        id: r.id, title: r.name,
        lines: [
          [(r.lines ?? []).map((l) => POSITIONS[l] ?? l).join(' or '), r.club ?? '', r.nation ?? ''].filter(Boolean).join(', '),
          [r.club && r.now_eur && `Worth ${euros(r.now_eur)} now`, r.best_eur && (!r.club || r.best_eur !== r.now_eur) && `${euros(r.best_eur)} at his best`, r.rating !== null && `rating ${r.rating}`, r.prime !== null && `rating at his best ${r.prime}`].filter(Boolean).join(', '),
        ].filter(Boolean).map(plain),
        tags: r.packs, missing: [], madeBy: 'Code, from our records', madeAt: iso(r.made_at), live: r.live, sources: [], note: '',
      })),
    };
  },
};

const cards: ShelfDef = {
  title: 'Clue cards (older Auction)', group: ['level', 'levels'], item: ['card', 'cards'], search: true,
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT difficulty AS key, NULL AS name, NULL AS split, count(*) FILTER (WHERE status = 'published')::int AS live, count(*) FILTER (WHERE status <> 'published')::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last FROM player_clue_cards WHERE locale = 'en' GROUP BY 1`;
    return groupsOf(rows).sort(byStock);
  },
  items: async (_game, { group, q, page, ids }) => {
    const rows = await sql<Array<{ id: string; name: string | null; clue_1: string; clue_2: string; clue_3: string; difficulty: string; status: string; source: string; model: string | null; urls: unknown; note: string | null; created_at: Date; total: number }>>`
      SELECT c.id, f.name, c.clue_1, c.clue_2, c.clue_3, c.difficulty, c.status, c.source, c.generation_model AS model, c.evidence #> '{verification,source_urls}' AS urls, c.rejection_reason AS note, c.created_at, count(*) OVER ()::int AS total
        FROM player_clue_cards c LEFT JOIN football_players f ON f.id = c.football_player_id
       WHERE c.locale = 'en' ${only(sql`c.id::text`, ids)} ${group ? sql`AND c.difficulty = ${group}` : sql``} ${q ? sql`AND f.name ILIKE ${like(q)}` : sql``}
       ORDER BY (c.status = 'published') DESC, c.created_at DESC, c.id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => ({
        id: r.id, title: r.name ?? 'Unknown footballer', lines: [r.clue_1, r.clue_2, r.clue_3].filter(Boolean).map(plain), tags: [r.difficulty].filter(Boolean), missing: [],
        madeBy: r.source === 'generated' ? `A script with ${r.model ?? 'an AI model'}` : 'A person', madeAt: iso(r.created_at), live: r.status === 'published', sources: sourceLinks(r.urls), note: str(r.note),
      })),
    };
  },
};

const TIERS: Readonly<Record<string, string>> = { t3e: 'Three reels, easy', t3m: 'Three reels, medium', t4: 'Four reels', t5: 'Five reels' };
const POSITIONS: Readonly<Record<string, string>> = { GK: 'goalkeeper', DEF: 'defender', MID: 'midfielder', FWD: 'forward' };
const spins: ShelfDef = {
  title: 'Spins', group: ['size', 'sizes'], item: ['spin', 'spins'],
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT tier AS key, NULL AS name, NULL AS split, count(*) FILTER (WHERE active)::int AS live, count(*) FILTER (WHERE NOT active)::int AS off,
             count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last FROM squad_spin_combos GROUP BY 1`;
    return groupsOf(rows.map((r) => ({ ...r, name: TIERS[r.key ?? ''] ?? r.key }))).sort((a, b) => Object.keys(TIERS).indexOf(a.key) - Object.keys(TIERS).indexOf(b.key));
  },
  items: async (_game, { group, page, ids }) => {
    const rows = await sql<Array<{ id: string; tier: string; active: boolean; position: string; criteria: string[]; answers: string[]; n: number; created_at: Date; total: number }>>`
      WITH l AS (SELECT c.*, count(*) OVER ()::int AS total FROM squad_spin_combos c WHERE ${group ? sql`tier = ${group}` : sql`true`} ${only(sql`c.id::text`, ids)} ORDER BY id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE})
      SELECT l.id, l.tier, l.active, l.position_group AS position, l.n_answers AS n, l.created_at, l.total,
             ARRAY(SELECT k.label_en FROM unnest(ARRAY[l.club_id, l.nation_id] || l.extra_ids) WITH ORDINALITY u(id, o) JOIN squad_spin_criteria k ON k.id = u.id ORDER BY u.o) AS criteria,
             ARRAY(SELECT p.name_en FROM squad_spin_players p WHERE p.id = ANY(l.answer_ids) ORDER BY p.peak_value_eur DESC NULLS LAST) AS answers
        FROM l ORDER BY l.id`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => ({
        id: r.id, title: [...r.criteria, POSITIONS[r.position] ?? r.position].join(' + '), lines: [right(`${r.n} answers: ${many(r.answers)}`)], tags: [], missing: [],
        madeBy: 'Code, from our records', madeAt: iso(r.created_at), live: r.active, sources: [], note: r.active ? '' : 'Switched off',
      })),
    };
  },
};

const goals: ShelfDef = {
  title: 'Goals', href: '/hq/content?tab=goals', group: ['state', 'states'], item: ['goal', 'goals'],
  groups: async () => {
    const rows = await sql<CountRow[]>`
      SELECT status AS key, CASE status WHEN 'published' THEN 'In the game' WHEN 'draft' THEN 'Drafts, not in the game' ELSE status END AS name, difficulty AS split, count(*) FILTER (WHERE status = 'published')::int AS live,
             count(*) FILTER (WHERE status <> 'published')::int AS off, count(*) FILTER (WHERE created_at > now() - interval '14 days')::int AS fresh, max(created_at) AS last FROM goal_choreographies GROUP BY 1, 2, 3`;
    return groupsOf(rows).sort(byStock);
  },
  items: async (_game, { group, page, ids }) => {
    const rows = await sql<Array<{ id: string; status: string; difficulty: string; title: unknown; options: unknown; scorer: string | null; match_label: string | null; year: number | null; video_url: string | null; created_at: Date; drawn: boolean; total: number }>>`
      SELECT id, status, difficulty, title, options, scorer, match_label, year, video_url, created_at, EXISTS (SELECT 1 FROM harness.goal_boards b WHERE b.goal_id = goal_choreographies.id AND b.state = 'live') AS drawn, count(*) OVER ()::int AS total FROM goal_choreographies
       WHERE ${group ? sql`status = ${group}` : sql`true`} ${only(sql`id::text`, ids)} ORDER BY (status = 'published') DESC, created_at DESC, id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => ({
        id: r.id, title: en(r.title), lines: [right([r.scorer, r.match_label, r.year].filter(Boolean).join(', '))], tags: [r.difficulty].filter(Boolean), missing: missingIn(r.title),
        madeBy: r.drawn ? GOAL_MAKER : 'A person', madeAt: iso(r.created_at), live: r.status === 'published', sources: r.video_url && /^https?:/.test(r.video_url) ? [r.video_url] : [], note: r.status === 'published' ? '' : 'A draft',
      })),
    };
  },
};

const show: ShelfDef = {
  title: 'Shows', group: ['show', 'shows'], item: ['question', 'questions'], href: '/hq/content?tab=show', groupIs: DAY,
  groups: async () => {
    const rows = await sql<Array<{ day: string; n: number; at: Date }>>`
      SELECT event_date::text AS day, (SELECT coalesce(sum(jsonb_array_length(r -> 'questions')), 0) FROM jsonb_array_elements(pack -> 'rounds') r WHERE jsonb_typeof(r -> 'questions') = 'array')::int AS n, updated_at AS at
        FROM wl_show_packs WHERE slug = 'orshabatoba' ORDER BY event_date DESC LIMIT 30`;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' }).format(new Date());
    return rows.map((r) => ({ key: r.day, name: dayText(r.day), live: r.n, off: 0, fresh: 0, lastAt: iso(r.at), split: [], note: r.day < today ? 'Played' : 'Coming' }));
  },
  items: async (_game, { group }) => {
    const [row] = await sql<Array<{ day: string; pack: unknown; at: Date }>>`
      SELECT event_date::text AS day, pack, updated_at AS at FROM wl_show_packs WHERE slug = 'orshabatoba' ${group ? sql`AND event_date::text = ${group}` : sql``} ORDER BY event_date DESC LIMIT 1`;
    const items = row ? showItems(row.day, row.pack, iso(row.at)) : [];
    return { total: items.length, items };
  },
};

/** Pure: a show's questions, whatever round they are in. */
export function showItems(day: string, pack: unknown, at: string | null): ShelfItem[] {
  return arr(obj(pack).rounds).map(obj).flatMap((round, r) => arr(round.questions).map(obj).map((q, i): ShelfItem => {
    const sky = obj(q.sky);
    const answers = arr(sky.answers).map(obj).map((a) => en(a.n ?? a.name)).filter(Boolean);
    const options = arr(q.options).map((o, n) => {
      const isRight = obj(o).is_correct === true || obj(o).isCorrect === true || n === Number(q.correctIndex ?? q.correct_index ?? NaN);
      return isRight ? right(en(obj(o).text ?? o)) : wrong(en(obj(o).text ?? o));
    });
    return {
      id: `${day}:${r}:${i}`, title: en(q.prompt) || `Question ${i + 1}`, lines: answers.length ? [right(`${answers.length} answers: ${many(answers)}`)] : options.length ? options : [en(q.answer ?? q.display_answer)].filter(Boolean).map(right),
      tags: [en(round.title) || str(round.kind).replace(/_/g, ' ')].filter(Boolean), missing: [], madeBy: '', madeAt: at, live: true, sources: [], note: '',
    };
  }));
}

const boards: ShelfDef = {
  title: 'Boards', group: ['theme', 'themes'], item: ['board', 'boards'], search: true, href: '/hq/content/tic-tac-toe',
  groups: async () => {
    const rows = await sql.unsafe<CountRow[]>(`
      WITH off AS MATERIALIZED (${SWITCHED_OFF})
      SELECT b.theme AS key, NULL AS name, b.difficulty AS split, count(*) FILTER (WHERE b.id NOT IN (SELECT board_id FROM off WHERE board_id IS NOT NULL))::int AS live,
             count(*) FILTER (WHERE b.id IN (SELECT board_id FROM off WHERE board_id IS NOT NULL))::int AS off, count(*) FILTER (WHERE b.created_at > now() - interval '14 days')::int AS fresh, max(b.created_at) AS last
        FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published'
       WHERE b.release_id NOT IN (SELECT release_id FROM off WHERE board_id IS NULL) GROUP BY 1, 3`);
    return groupsOf(rows.map((r) => ({ ...r, name: (r.key ?? '').replace(/^./, (c) => c.toUpperCase()) }))).sort(byStock);
  },
  items: async (_game, { group, q, page }) => {
    const { total, boards: found } = await footballGridHqService.boards({ ...(group ? { theme: group } : {}), ...(q ? { q } : {}), limit: SHELF_PAGE, offset: page * SHELF_PAGE });
    return {
      total,
      items: found.map((b) => ({
        id: b.id, title: `${b.rows.join(', ')} × ${b.columns.join(', ')}`, lines: b.cells.length === 9 ? b.rows.map((row, i) => right(`${row}: ${b.columns.map((c, j) => `${c} ${b.cells[i * 3 + j]}`).join(', ')}`)) : [], tags: [b.difficulty].filter(Boolean), missing: [],
        madeBy: 'Code, from our records', madeAt: null, live: b.state === 'live', sources: [], note: b.offReason ?? b.blockedWhy.join('. '),
      })),
    };
  },
};

// ── what the Quality Reader said, across all lists of a game ──

const SAID: ReadonlyArray<[string, string, string]> = [
  ['doubt', 'Looks untrue', 'The reader can be wrong. The Doubt Checker looks it up, and what it cannot settle waits for a person'], ['bad', 'Weak', ''], ['medium', 'So-so', ''], ['good', 'Good', ''],
];
const homeOf = (game: string) => SAME_AS[game] ?? game;
const saidWhere = (on: boolean, group?: string) => (group === 'doubt' ? sql`AND ${isOpen(on)}` : group ? sql`AND r.verdict = ${group}` : sql``);
const judged: ShelfDef = {
  title: 'What the Quality Reader said', group: ['answer', 'answers'], item: ['question', 'questions'], search: true, groupIs: /^(doubt|bad|medium|good)$/,
  groups: async (game) => {
    // Without this list the game's page still opens.
    const rows = await checksOn().then((on) => sql<Array<{ key: string; n: number; last: Date }>>`
      SELECT k.key, count(*)::int AS n, max(r.read_at) AS last
        FROM harness.quality_readings r ${lastCheck(on, true)} CROSS JOIN LATERAL (SELECT r.verdict AS key UNION ALL SELECT 'doubt' WHERE ${isOpen(on)}) k WHERE r.game = ${homeOf(game)} AND NOT r.gone GROUP BY 1`).catch((error: unknown) => { logger.warn({ err: error, game }, 'What the Quality Reader said is unavailable'); return []; });
    const by = new Map(rows.map((r) => [r.key, r]));
    return SAID.flatMap(([key, name, note]) => { const r = by.get(key); return r ? [{ key, name, live: r.n, off: 0, fresh: 0, lastAt: iso(r.last), split: [], note }] : []; });
  },
  items: async (game, { group, q, page }) => {
    const on = await checksOn();
    const rows = await sql<Array<{ shelf: string; item_id: string; item_group: string; title: string; lines: ShelfItem['lines']; tags: string[]; made_by: string; verdict: ReadVerdict; reasons: string[]; right_share: number | null; doubt: string; why: string; read_at: Date; checked: CheckRow | null; total: number }>>`
      SELECT r.shelf, r.item_id, r.item_group, r.title, r.lines, r.tags, r.made_by, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.read_at, ${checkedOf(on)} AS checked, count(*) OVER ()::int AS total FROM harness.quality_readings r ${lastCheck(on)}
       WHERE r.game = ${homeOf(game)} AND NOT r.gone ${saidWhere(on, group)} ${q ? sql`AND r.title ILIKE ${like(q)}` : sql``}
       ORDER BY ${group === 'doubt' ? sql`(c.state = 'person') DESC NULLS LAST,` : sql``} r.read_at DESC, r.shelf, r.item_id LIMIT ${SHELF_PAGE} OFFSET ${page * SHELF_PAGE}`;
    return {
      total: rows[0]?.total ?? 0,
      items: rows.map((r) => ({
        // Where it is asked: its day, its category or its kind.
        tags: [...new Set([r.shelf === 'days' ? dayText(r.item_id.slice(0, 10)) : r.item_group, ...r.tags])].filter(Boolean),
        id: r.item_id, shelf: r.shelf, title: r.title, lines: r.lines, missing: [], madeBy: r.made_by, madeAt: null, live: true, sources: [], note: '',
        quality: { verdict: r.verdict, reasons: r.reasons, right: r.right_share, doubt: r.doubt, why: r.why, at: r.read_at.toISOString(), ...(r.checked && { check: wordOf(r.checked) }) },
      })),
    };
  },
};

/** A pool two very different games share has its own words for each. */
const WORDS: Readonly<Record<string, Pick<ShelfDef, 'title' | 'group' | 'item'>>> = {
  'aproximado:room': { title: 'Number questions', group: ['kind', 'kinds'], item: ['question', 'questions'] },
  'codenames:room': { title: 'Words', group: ['language', 'languages'], item: ['word', 'words'] },
  'name-chain:room': { title: 'Starting sets', group: ['level', 'levels'], item: ['set', 'sets'] },
};
export const shelfWords = (game: string, key: ShelfKey): Pick<ShelfDef, 'title' | 'group' | 'item'> => WORDS[`${game}:${key}`] ?? (game !== 'duels' && key === 'duel' ? { ...SHELVES.duel, group: ['level', 'levels'] } : SHELVES[key]);

/** The ways a script counts a Top 10 list (harness.top_lists.family), as HQ names them. */
const LIST_KINDS: Readonly<Record<string, string>> = {
  'season-scorers': 'Top scorers of a season', 'big-five-scorers': 'Top scorers of the five big leagues', 'window-scorers': 'Most goals over the years', 'window-apps': 'Most matches over the years',
  'club-scorers': "A club's top scorers", 'club-apps': 'Most matches for a club', 'country-scorers': 'Most goals from one country', 'country-apps': 'Most matches from one country', countries: 'Countries by goals',
  'best-season': 'Best scoring seasons', 'hat-tricks': 'Hat-tricks', penalties: 'Penalties', 'from-the-bench': 'Goals as a substitute', 'last-minute': 'Last-minute goals', young: 'Goals before 21', teenagers: 'Goals by teenagers',
  veterans: 'Goals after 35', against: 'Goals against one club', 'clean-sheets': 'Clean sheets', knockout: 'Goals in knockout rounds', table: 'Final tables', 'clubs-window': 'Clubs over the years', coaches: 'Coaches',
};
/** Why a waiting list can no longer be given to a day. */
const NOT_FREE = { 'taken out': 'Taken out', bad: 'The team called it bad', 'turned down': 'The Day Judge turned it down', used: 'Used already', 'in a room': 'Shares four or more names with a room list, which would give the day away', 'like a day': 'Nearly the same ten as another day' } as const;
interface WaitingRow { id: string; family: string; tier: string; created_at: Date; state: keyof typeof NOT_FREE | 'free' }
/** Every list and where it stands, the free ones first. */
async function waitingRows(): Promise<WaitingRow[]> {
  const rows = await sql<Array<Omit<WaitingRow, 'state'> & { off: boolean; bad: boolean; eids: string[] }>>`
    SELECT l.topic_key AS id, l.family, l.list->>'tier' AS tier, l.created_at, l.off_at IS NOT NULL AS off, ARRAY(SELECT s->>'eid' FROM jsonb_array_elements(l.list->'slots') AS s) AS eids,
           EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'tenable' AND m.shelf = 'waiting' AND m.item_id = l.topic_key AND m.mark = 'bad') AS bad
      FROM harness.top_lists l ORDER BY l.topic_key`;
  const stands = standingOf(await usedLists(sql));
  const down = await turnedDown(sql, 'tenable', TOP_TEN);
  const out = rows.map(({ off, bad, eids, ...r }): WaitingRow => { const at = stands(r.id, eids); return { ...r, state: at === 'used' ? at : off ? 'taken out' : bad ? 'bad' : down.has(r.id) ? 'turned down' : at }; });
  return [...out.filter((r) => r.state === 'free'), ...out.filter((r) => r.state !== 'free')];
}
const waiting: ShelfDef = {
  title: 'Lists waiting for a day', group: ['kind', 'kinds'], item: ['list', 'lists'],
  groups: async () => {
    const fortnight = Date.now() - 14 * 86_400_000;
    const counts = new Map<string, CountRow>();
    for (const r of await waitingRows()) {
      const at = `${r.family}|${r.tier}`;
      const c = counts.get(at) ?? { key: r.family, name: LIST_KINDS[r.family] ?? r.family, split: r.tier, live: 0, off: 0, fresh: 0, last: r.created_at };
      const free = r.state === 'free' ? 1 : 0;
      counts.set(at, { ...c, live: c.live + free, off: c.off + 1 - free, fresh: c.fresh + (r.created_at.getTime() > fortnight ? 1 : 0), last: c.last && c.last > r.created_at ? c.last : r.created_at });
    }
    return groupsOf([...counts.values()]).sort(byStock);
  },
  items: async (_game, { group, page, ids }) => {
    const all = (await waitingRows()).filter((r) => (!group || r.family === group) && (!ids || ids.includes(r.id)));
    const state = new Map(all.slice(page * SHELF_PAGE, (page + 1) * SHELF_PAGE).map((r) => [r.id, r.state]));
    const rows = await sql<Array<{ id: string; list: TopList['list']; said: string; finds: number | null; used: string | null; created_at: Date }>>`
      SELECT l.topic_key AS id, l.list, l.said, l.finds, l.created_at, (SELECT CASE WHEN count(*) > 0 THEN coalesce(min(t.day)::text, 'a room') END FROM tenable_content_ledger t WHERE t.topic_key = l.topic_key) AS used
        FROM harness.top_lists l WHERE l.topic_key = ANY(${sql.array([...state.keys()])}::text[]) ORDER BY array_position(${sql.array([...state.keys()])}::text[], l.topic_key)`;
    const release = rows.length ? await releasesInUse(sql) : new Map<string, string>();
    const names = new Map<string, string>();
    for (const kind of new Set(rows.map((r) => r.list.kind))) {
      const found = await entityNames({ kind, release: release.get(kind) ?? '' }, rows.filter((r) => r.list.kind === kind).flatMap((r) => r.list.slots.map((s) => s.eid)));
      for (const [id, name] of found) names.set(id, name);
    }
    return {
      total: all.length,
      items: rows.map((r) => ({
        id: r.id, title: en(r.list.title), lines: r.list.slots.map((s, i) => right(`${i + 1}. ${names.get(s.eid) ?? '?'} ${s.figure.value}`)), tags: [r.list.tier, ...(r.finds === null ? [] : [`a fan finds ${r.finds} of 10`])],
        missing: missingIn(r.list.title), madeBy: 'A script, from match records; read by an AI editor', madeAt: iso(r.created_at), live: state.get(r.id) === 'free', sources: [],
        note: ((s) => (r.used ? (r.used === 'a room' ? 'Used in a room' : `Used on ${dayText(r.used)}`) : !s || s === 'free' ? r.said : NOT_FREE[s]))(state.get(r.id)),
      })),
    };
  },
};

/** One list of Football Treble is a group, and each league square of it an item: that is what a player sees at once. */
const men: ShelfDef = {
  title: 'Footballers on sale', group: ['list', 'lists'], item: ['league', 'leagues'],
  groups: async () => {
    const { trebleMen } = await import('./harness.treble-men.js');
    return Promise.all((await trebleMen.lists()).map(async (l): Promise<ShelfGroup> => {
      const n = l.roster.leagues.length;
      const state = l.waits ? await trebleMen.stateOf(l) : null;
      const note = l.on ? 'In the game' : !state ? (l.takenOut ? 'A person took it out of the game' : 'An earlier list')
        : state.state === 'person' ? `Waits for a person. ${state.says}` : state.state === 'good' ? 'Waits; the reader found nothing wrong' : `Waits; the reader has read ${state.read} of ${n} leagues`;
      return { key: l.id, name: `List of ${dayText(l.id.slice(7, 17))}`, live: l.on ? n : 0, off: l.on ? 0 : n, fresh: Date.now() - l.at.getTime() < 14 * 86_400_000 ? n : 0, lastAt: iso(l.at), split: [], note };
    }));
  },
  items: async (_game, { group, page, ids }) => {
    const { leagueItem, trebleMen } = await import('./harness.treble-men.js');
    const all = (await trebleMen.lists()).filter((l) => !group || l.id === group).flatMap((l) => l.roster.leagues.map((league) => ({ l, league, id: leagueItem(l.id, league.id) }))).filter((x) => !ids || ids.includes(x.id));
    return {
      total: all.length,
      items: all.slice(page * SHELF_PAGE, (page + 1) * SHELF_PAGE).map(({ l, league, id }) => {
        const here = l.roster.players.filter((p) => p.league === league.id).sort((a, b) => b.points - a.points);
        const changes = l.changes.filter((c) => here.some((p) => p.id === c.id));
        return {
          id, title: en(league.name), lines: here.map((p) => plain(`${p.name}, ${p.club}: ${p.points} points`)), tags: [], missing: missingIn(league.name),
          madeBy: l.changes.length ? 'Football Treble footballers, from the football database' : 'Loaded by a person', madeAt: iso(l.at), live: l.on, sources: [],
          note: changes.map((c) => `${here.find((p) => p.id === c.id)!.name} instead of ${c.was}: ${c.why}`).join('. ').slice(0, 600),
        };
      }),
    };
  },
};

export const SHELVES = { bank, refused, types, stopped, partner, kickoff, days, waiting, rounds, room, duel, sky, packs, cards, spins, goals, show, boards, judged, men } as const satisfies Record<string, ShelfDef>;
export type ShelfKey = keyof typeof SHELVES;

/** Where each game's content is, the one players meet first. */
export const GAME_SHELVES: Readonly<Record<string, readonly ShelfKey[]>> = {
  ranked: ['bank', 'refused'], friendly: ['bank', 'refused'], 'party-quiz': ['bank', 'refused'], 'free-kicks': ['bank', 'refused'], 'weekend-league': ['bank', 'refused'],
  'daily-challenges': ['types', 'stopped'], 'partner-games': ['partner'], 'zone-match': ['kickoff'], orshabatoba: ['show'],
  'sky-shot': ['sky', 'days'], pistas: ['days', 'rounds', 'duel'], ultimo: ['rounds', 'duel'], minuto: ['days', 'duel'], buscaminas: ['days', 'duel'],
  tenable: ['days', 'waiting', 'room'], darts501: ['days', 'room'], conexiones: ['days', 'room'], 'dato-falso': ['days', 'room'], 'shared-player': ['days', 'room'],
  codenames: ['days', 'room'], draft: ['days'], 'football-race': ['days'], 'card-detective': ['days'], 'name-chain': ['days'], 'grid-daily': ['days'],
  'football-grid': ['boards'], auction: ['packs', 'cards'], 'football-treble': ['men', 'bank'], aproximado: ['room'], duels: ['duel'], 'squad-spin': ['spins'], 'guess-the-goal': ['goals'],
  ...byNewGame(() => ['days'] as const),
};

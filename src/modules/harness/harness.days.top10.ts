import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import type { sql } from '../../db/index.js';
import { brokenNote, brokenTexts } from '../questions/broken-words.js';
import { ENTITY_KINDS, TENABLE_MATCHER_VERSION, type Directory, type EntityKind } from '../tenable/tenable.identify.js';
import { listProblems, tenableListSchema, tenDifferent, TENABLE_LOCALES, type TenableList } from '../tenable/tenable.content.js';
import { tenableDirectories } from '../tenable/tenable.directories.js';
import { contentHash, OVERLAP_ENTITIES, TENABLE_CONTENT_LOCK } from '../tenable/tenable.seed.js';
import { tenableCalendar } from '../tenable-daily/tenable-daily.days.js';
import { PLACES, type Leans, type Place, type Unfit } from './harness.wishes.days.js';
import { daysApart, pacer, seeded, type DayMaker, type Held, type JudgedItem, type Kept, type MadeDay } from './harness.days.facts.js';

// Football Top 10 days, made by HQ. A day is one hidden list of ten. The lists wait in harness.top_lists: a script works
// them out from our match records (never a list whose tenth and eleventh are level) and an AI editor reads each one.
// This part chooses which of them comes on which day:
//
//   - another kind of list than the days around it: footballers, clubs, coaches and countries take turns;
//   - no league, club or country again within days, and few of the same names;
//   - never a topic any day or room ever had, nor a list that shares four names with a room list: a room reveal would
//     hand out the day's answers;
//   - never one the team called bad in HQ;
//   - only a list whose ten can all be typed or picked in every alphabet the game reads.

type Db = typeof sql;

export type Level = TenableList['tier'];
/** `family`: how the list is counted (a season's scorers, a final table). `about`: the league, club and country it is about. */
export interface TopList { key: string; family: string; about: string[]; list: Pick<TenableList, 'kind' | 'tier' | 'title' | 'note' | 'asOf' | 'slots'> }
export interface NearList { day: string; kind: EntityKind; tier: Level; family: string | null; about: string[]; eids: string[] }

/** What a waiting list holds: everything of a stored one except what is only known on the day it is used, in every language. */
export const waitingListSchema = tenableListSchema.innerType().omit({ id: true, release: true, matcher: true, topicKey: true }).superRefine((list, ctx) => {
  for (const [name, text] of [['title', list.title], ['note', list.note]] as const) {
    if (text) for (const locale of TENABLE_LOCALES) if (!text[locale]) ctx.addIssue({ code: 'custom', message: `no ${locale}`, path: [name] });
  }
  tenDifferent(list, ctx);
});
/** One that may go in: without a broken word. Whoever takes a list out reads it as it is. */
export const topListSchema = waitingListSchema.superRefine((list, ctx) => {
  for (const { path, words } of brokenTexts({ title: list.title, note: list.note })) ctx.addIssue({ code: 'custom', message: brokenNote(words), path: [path] });
});

/** Another list with this many of the same names, ever, is nearly the same list. */
const SAME_LIST = 8;
/** How far the days around one are looked at. */
const NEAR_DAYS = 30;
const SERIES_REST = 14;

const NATION_WORDS: Readonly<Record<string, string>> = {
  argentina: 'ar', argentine: 'ar', brazil: 'br', brazilian: 'br', england: 'uk', english: 'uk', scottish: 'uk', france: 'fr', french: 'fr', germany: 'de', german: 'de', italy: 'it', italian: 'it',
  portugal: 'pt', portuguese: 'pt', spain: 'es', spanish: 'es', turkey: 'tr', turkish: 'tr', dutch: 'nl', netherlands: 'nl', mexico: 'mexico', mexican: 'mexico',
};
const LEAGUE_WORDS: Readonly<Record<string, string>> = {
  pl: 'league:gb1', pfa: 'league:gb1', fwa: 'league:gb1', laliga: 'league:es1', bundesliga: 'league:l1', seriea: 'league:it1', ligue1: 'league:fr1', ucl: 'league:cl', wc: 'cup:wc', euro: 'cup:euro', copa: 'cup:copa', fifa: 'fifa', ballon: 'ballon-dor',
};
/**
 * Pure: how a list a person loaded is counted and what it is about, read from its topic: nobody wrote that down for them. One
 * series is the same topic for another year or another country.
 */
export function fromTopic(topic: string): Pick<TopList, 'family' | 'about'> {
  const words = topic.toLowerCase().split('-');
  const said = words.filter((w) => !NATION_WORDS[w] && !/^(?:\d+|(?:top|last)\d+|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/.test(w));
  const about = words.flatMap((w) => [...(LEAGUE_WORDS[w] ? [LEAGUE_WORDS[w]!] : []), ...(NATION_WORDS[w] ? (PLACES[NATION_WORDS[w]!]?.lists.filter((l) => l.startsWith('nation:')).slice(0, 1) ?? [`nation:${NATION_WORDS[w]}`]) : [])]);
  return { family: said.join('-') || topic, about: [...new Set(about)] };
}

/** Pure: how badly a list fits on a day, from the lists of the days around it. Zero: nothing speaks against it. */
export const clash = (day: string, option: TopList, around: readonly NearList[]): number => clashOf(nearOf(day, option), around);
function clashOf({ day, ...option }: NearList, around: readonly NearList[]): number {
  let bad = 0;
  const names = new Set(option.eids);
  for (const near of around) {
    const gap = Math.abs(daysApart(near.day, day));
    if (gap === 0 || gap > NEAR_DAYS) continue;
    if (near.kind === option.kind) bad += gap === 1 ? 14 : gap === 2 ? 6 : 0;
    // Coaches and countries are the smallest shelves and the least played: they are spread out.
    if (near.kind === option.kind && option.kind !== 'player' && gap <= 5) bad += 14;
    // Two tables of countries in a row read as the same day twice.
    if (near.kind === option.kind && option.kind === 'nation' && gap === 1) bad += 80;
    // The same table for another year (a FIFA ranking, a final standing) comes once in two weeks.
    if (near.family !== null && near.family === option.family) bad += gap < SERIES_REST && option.kind === 'nation' ? 60 : gap <= 2 ? 30 : gap <= 6 ? 12 : gap < SERIES_REST ? 4 : 0;
    if (near.tier === option.tier) bad += gap === 1 && near.tier === 'hard' ? 40 : gap === 1 ? 6 : 0;
    const same = option.about.filter((a) => near.about.includes(a)).length;
    if (same) bad += same * (gap <= 1 ? 40 : gap <= 3 ? 22 : gap <= 10 ? 7 : 0);
    const shared = near.eids.filter((e) => names.has(e)).length;
    if (shared >= 2) bad += (shared * 60) / (gap + 5);
  }
  return bad;
}

/** Pure: the most names one of the lists shares with the names asked about. */
export function mostShared(lists: ReadonlyArray<readonly string[]>): (eids: readonly string[]) => number {
  const inLists = new Map<string, number[]>();
  lists.forEach((l, i) => { for (const e of new Set(l)) (inLists.get(e) ?? inLists.set(e, []).get(e)!).push(i); });
  return (eids) => {
    const shared = new Map<number, number>();
    for (const e of new Set(eids)) for (const i of inLists.get(e) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
    return Math.max(0, ...shared.values());
  };
}

/** What was ever given out: `side` is 'day', 'room', or 'reserved' for a list anybody can read already. */
export interface Used { side: string; topic: string; eids: string[] }
export type Standing = 'free' | 'used' | 'in a room' | 'like a day';

/** Pure: whether a list may still be given to a day, or why not. */
export function standingOf(used: readonly Used[]): (key: string, eids: readonly string[]) => Standing {
  const topics = new Set(used.map((u) => u.topic));
  const rooms = mostShared(used.filter((u) => u.side !== 'day').map((u) => u.eids));
  const days = mostShared(used.filter((u) => u.side === 'day').map((u) => u.eids));
  return (key, eids) => (topics.has(key) ? 'used' : rooms(eids) >= OVERLAP_ENTITIES ? 'in a room' : days(eids) >= SAME_LIST ? 'like a day' : 'free');
}
export const usedLists = (tx: Db): Promise<Used[]> => tx<Used[]>`SELECT side, topic_key AS topic, eids FROM tenable_content_ledger`;

const eidsOf = (list: Pick<TenableList, 'slots'>): string[] => list.slots.map((s) => s.eid);

/** Pure: the list for a day, or null when none is left. The best fitting ones share the chance, so no two runs of the calendar look alike. */
export function pickList(day: string, options: readonly TopList[], around: readonly NearList[], seed: number): TopList | null {
  const random = seeded(seed);
  let best: TopList | null = null;
  let least = Infinity;
  for (const o of options) {
    const bad = clash(day, o, around) + 18 * random();
    if (bad < least) { least = bad; best = o; }
  }
  return best;
}

/** Pure: whether a list is about this country's league or footballers. */
export const isAboutPlace = (o: Pick<TopList, 'about'>, place: Place): boolean => o.about.some((a) => place.lists.includes(a));
/** Pure: the lists about the country the team asked for; all of them when none is left. */
export function forPlace(options: readonly TopList[], place?: Place): readonly TopList[] {
  const own = place ? options.filter((o) => isAboutPlace(o, place)) : [];
  return own.length ? own : options;
}

export const nearOf = (day: string, o: TopList): NearList => ({ day, kind: o.list.kind, tier: o.list.tier, family: o.family, about: o.about, eids: eidsOf(o.list) });

/** Pure: a chosen list as the game stores it. */
export function topDay(day: string, release: string, o: Pick<TopList, 'key' | 'list'>): MadeDay {
  const list = tenableListSchema.parse({ id: o.key, topicKey: o.key, release, matcher: TENABLE_MATCHER_VERSION, ...o.list });
  return { day, number: tenableCalendar.dayNumber(day), contentVersion: contentHash(list), content: list };
}

const listRow = z.object({ key: z.string(), family: z.string(), about: z.array(z.string()), list: topListSchema });

/** The release each kind of list is judged by: the one the newest stored list of its kind uses, so a server never holds two for this. */
export async function releasesInUse(tx: Db): Promise<Map<EntityKind, string>> {
  const rows = await tx<Array<{ kind: EntityKind; release: string }>>`
    SELECT DISTINCT ON (list->>'kind') list->>'kind' AS kind, list->>'release' AS release FROM (
      SELECT list, updated_at AS at FROM tenable_days UNION ALL SELECT payload, updated_at FROM room_pool WHERE game = 'tenable' AND enabled) l
     ORDER BY list->>'kind', list->>'release' DESC, at DESC`;
  return new Map(rows.map((r) => [r.kind, r.release]));
}

/** Whether all ten can be typed or picked in every alphabet the game reads. */
export const everyAlphabet = (list: TenableList, d: Directory): boolean => [d, d.russian, d.greek, d.arabic].every((x) => !x || listProblems(list, x).length === 0);

/** The lists that wait, without what was taken out and what the team called bad on their shelf. */
const waitingLists = (tx: Db, keys?: readonly string[]) => tx<Array<{ key: string; family: string; about: string[]; list: unknown }>>`
  SELECT topic_key AS key, family, about, list FROM harness.top_lists l
   WHERE off_at IS NULL AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'tenable' AND m.shelf = 'waiting' AND m.item_id = l.topic_key AND m.mark = 'bad')
     ${keys ? tx`AND topic_key = ANY(${tx.array([...keys])}::text[])` : tx``} ORDER BY topic_key`;

/** How many lists about a country no day and no room ever had. */
export async function freeAbout(tx: Db, place: Place, avoid: ReadonlySet<string>): Promise<number> {
  const lists = (await waitingLists(tx)).flatMap((r) => { const p = listRow.safeParse(r); return p.success ? [p.data as TopList] : []; });
  const stands = standingOf(await usedLists(tx));
  return lists.filter((o) => isAboutPlace(o, place) && !avoid.has(o.key) && stands(o.key, eidsOf(o.list)) === 'free').length;
}

/** The days whose list may not be stored any more: corrected, taken out or called bad since, or given away by a room list loaded since. */
export async function spoiltDays(tx: Db, rows: readonly MadeDay[]): Promise<Set<string>> {
  const made = rows.map((r) => ({ row: r, list: tenableListSchema.parse(r.content) }));
  const now = new Map((await waitingLists(tx, made.map((m) => m.list.topicKey))).flatMap((r) => { const p = listRow.safeParse(r); return p.success ? [[r.key, p.data as TopList] as const] : []; }));
  const stands = standingOf(await usedLists(tx));
  return new Set(made.filter(({ row, list }) => {
    const o = now.get(list.topicKey);
    return !o || contentHash(list) !== topDay(row.day, list.release, o).contentVersion || stands(o.key, eidsOf(list)) !== 'free';
  }).map((m) => m.row.day));
}

/** Stored lists that were corrected, taken out or called bad since. Of one HQ does not have, such as those from the first files, nothing can be said. */
async function wrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>): Promise<Held> {
  const made = rows.map((r) => ({ day: r.day, list: tenableListSchema.parse(r.content) }));
  const now = new Map((await tx<Array<{ key: string; family: string; about: string[]; list: unknown; off: boolean; bad: boolean }>>`
    SELECT topic_key AS key, family, about, list, off_at IS NOT NULL AS off,
           EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'tenable' AND m.shelf = 'waiting' AND m.item_id = l.topic_key AND m.mark = 'bad') AS bad
      FROM harness.top_lists l WHERE topic_key = ANY(${tx.array(made.map((m) => m.list.topicKey))}::text[])`).map((r) => [r.key, r]));
  /** The ten and their numbers, in their order: a better wording is no mistake. */
  const ten = (list: Pick<TenableList, 'slots'>) => JSON.stringify(list.slots.map((s) => [s.eid, s.figure.value, s.figure.unit, [...(s.also ?? [])].sort()]));
  const factKeys = new Map<string, string>();
  const wrong = new Map(made.flatMap(({ day, list }) => {
    const r = now.get(list.topicKey);
    if (!r) return [];
    const p = listRow.safeParse(r);
    const wrong = [...(r.off ? ['Its list was taken out'] : []), ...(r.bad ? ['Its list was called bad by the team'] : []), ...(!p.success ? ['Its list in HQ can no longer be read'] : ten(p.data.list) !== ten(list) ? ['Its list was corrected since: other names or numbers'] : [])];
    if (p.success && wrong.length === 1 && !r.off && !r.bad) factKeys.set(day, JSON.stringify([list.topicKey, ten(list), ten(p.data.list)]));
    return wrong.length ? [[day, wrong] as const] : [];
  }));
  return { wrong, factKeys, unseen: made.filter((m) => !now.has(m.list.topicKey)).length };
}

/** The stored lists from a month before one day to a month after another. */
export async function listsAround(tx: Db, first: string, last: string): Promise<NearList[]> {
  const rows = await tx<Array<NearList & { topic: string }>>`
    SELECT d.day::text AS day, d.list->>'kind' AS kind, d.list->>'tier' AS tier, d.list->>'topicKey' AS topic, t.family, t.about, ARRAY(SELECT s->>'eid' FROM jsonb_array_elements(d.list->'slots') AS s) AS eids
      FROM tenable_days d LEFT JOIN harness.top_lists t ON t.topic_key = d.list->>'topicKey'
     WHERE d.day BETWEEN ${first}::date - ${NEAR_DAYS}::int AND ${last}::date + ${NEAR_DAYS}::int ORDER BY d.day`;
  return rows.map(({ topic, ...l }) => (l.family === null ? { ...l, ...fromTopic(topic) } : l));
}

/** Pure: how badly the lists of these days sit beside those around them, each pair of neighbours counted once from each side. */
export const unrest = (days: readonly string[], lists: readonly NearList[]): number => { const at = new Set(days); return lists.reduce((bad, l) => bad + (at.has(l.day) ? clashOf(l, lists) : 0), 0); };

/** Rounds over all days, each trying every change of two places; and orders to begin from: the climb stops at the nearest top. */
const ORDER_ROUNDS = 12;
const ORDER_STARTS = 5;
/**
 * Pure: a better order for the lists of these days, by the rule new days are chosen with: two lists change places for as long as
 * that helps. Returns the day each list is on now, by the day it goes to; only those that move.
 */
export function betterOrder(days: readonly string[], lists: readonly NearList[], seed: number): Map<string, string> {
  const starts = Array.from({ length: ORDER_STARTS }, (_, n) => climb(days, lists, seeded((seed + n * 7919) >>> 0), n > 0));
  // The order they are in now comes first: another one has to be better.
  return [new Map<string, string>(), ...starts].map((order) => ({ order, bad: unrest(days, movedLists(lists, order)) })).sort((a, b) => a.bad - b.bad)[0]!.order;
}

/** Pure: the lists as they stand once an order is followed. */
export function movedLists<T extends { day: string }>(lists: readonly T[], order: ReadonlyMap<string, string>): T[] {
  const to = new Map([...order].map(([day, from]) => [from, day]));
  return lists.map((l) => ({ ...l, day: to.get(l.day) ?? l.day }));
}

function climb(days: readonly string[], lists: readonly NearList[], random: () => number, mixed: boolean): Map<string, string> {
  const fixed = lists.filter((l) => !days.includes(l.day));
  const from = new Map(days.map((d) => [d, lists.find((l) => l.day === d)!]));
  const at = new Map(from);
  /** What two days cost as they are: everything that changes when they change places. */
  const cost = (a: string, b: string) => {
    const now = [...fixed, ...[...at].map(([day, l]) => ({ ...l, day }))];
    return [a, b].reduce((bad, day) => bad + clashOf({ ...at.get(day)!, day }, now), 0);
  };
  const swap = (a: string, b: string) => { const x = at.get(a)!; at.set(a, at.get(b)!); at.set(b, x); };
  if (mixed) for (const d of days) swap(d, days[Math.floor(random() * days.length)]!);
  for (let round = 0; round < ORDER_ROUNDS; round += 1) {
    let better = false;
    const order = days.map((d) => ({ d, r: random() })).sort((x, y) => x.r - y.r).map((x) => x.d);
    for (const [i, a] of order.entries()) {
      for (const b of order.slice(i + 1)) {
        const before = cost(a, b);
        if (before === 0) continue;
        swap(a, b);
        if (cost(a, b) < before - 0.001) better = true; else swap(a, b);
      }
    }
    if (!better) break;
  }
  return new Map([...at].flatMap(([day, l]) => (l === from.get(day) ? [] : [[day, l.day] as const])));
}

/** Pure: how badly two stored lists would sit if they changed places, or one of them where none is. */
export function swapClash(lists: readonly NearList[]): Unfit {
  const at = new Map(lists.map((l) => [l.day, l]));
  return (from, to) => {
    const pair = [[from, to], [to, from]].flatMap(([day, there]) => { const l = at.get(day!); return l ? [{ ...l, day: there! }] : []; });
    const after = [...lists.filter((l) => l.day !== from && l.day !== to), ...pair];
    return pair.reduce((bad, l) => bad + clashOf(l, after), 0);
  };
}

export async function topRows(tx: Db, days: readonly string[], _today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), kept: Kept = new Map(), leans: Leans = new Map(), only?: (day: string, o: TopList) => boolean): Promise<MadeDay[]> {
  const stored = await waitingLists(tx);
  const all = stored.flatMap((r) => { const p = listRow.safeParse(r); return p.success ? [p.data as TopList] : []; });
  if (all.length < stored.length) {
    const why = stored.flatMap((r) => (listRow.safeParse(r).error?.issues ?? []).slice(0, 1).map((i) => `${r.key}: ${i.path.join('.')} ${i.message}`));
    logger.warn({ unreadable: why.slice(0, 20), count: stored.length - all.length }, 'Top 10 lists that cannot be read are left out');
  }
  const used = await usedLists(tx);
  const near = await listsAround(tx, days[0]!, days[days.length - 1]!);
  const turn = pacer();
  const stands = standingOf(used);
  let free = all.filter((o) => !avoid.has(o.key) && stands(o.key, eidsOf(o.list)) === 'free');
  await turn();
  const release = await releasesInUse(tx);
  const around = [...near];
  const out: MadeDay[] = [];
  const unreadable: string[] = [];
  // A list the judge liked, on a day that was put together again for another reason, stays on its day and is not read twice.
  const liked = new Map(days.flatMap((day) => { const o = free.find((f) => kept.get(day)?.keys.has(f.key) && (!only || only(day, f))); return o ? [[day, o] as const] : []; }));
  const held = new Set(liked.values());
  // The days before it are chosen with it in view.
  for (const [day, o] of liked) around.push(nearOf(day, o));
  for (const day of days) {
    while (free.length) {
      const mine = liked.get(day);
      const o = mine && free.includes(mine) ? mine : pickList(day, forPlace(free.filter((f) => !held.has(f) && (!only || only(day, f))), leans.get(day)), around, seedOf());
      if (!o) break;
      free = free.filter((f) => f !== o);
      const by = release.get(o.list.kind);
      const place = leans.get(day);
      const row = by && { ...topDay(day, by, o), ...(place && !isAboutPlace(o, place) && { plain: true as const }) };
      await turn();
      // A name the game cannot read makes the list unplayable: the next best takes the day.
      if (!row || !everyAlphabet(row.content as TenableList, await tenableDirectories.get(o.list.kind, by))) { unreadable.push(o.key); continue; }
      out.push(row);
      if (o !== mine) around.push(nearOf(day, o));
      // Two days made in one round must not be nearly the same list either.
      const alike = mostShared([eidsOf(o.list)]);
      free = free.filter((f) => alike(eidsOf(f.list)) < SAME_LIST);
      break;
    }
  }
  if (unreadable.length) logger.warn({ lists: unreadable }, 'Top 10 lists with a name the game cannot read');
  return out;
}

const UNITS: Partial<Record<TenableList['slots'][number]['figure']['unit'], string>> = { apps: 'matches', eur_m: 'million euros', none: '' };
async function topItems(tx: Db, rows: ReadonlyArray<{ content: object }>): Promise<JudgedItem[][]> {
  const lists = rows.map((r) => tenableListSchema.parse(r.content));
  const names = new Map<string, string>();
  for (const kind of ENTITY_KINDS) {
    const ids = [...new Set(lists.filter((l) => l.kind === kind).flatMap((l) => l.slots.map((s) => s.eid)))];
    if (ids.length === 0) continue;
    const found = kind === 'player'
      ? await tx<Array<{ id: string; name: string }>>`SELECT DISTINCT ON (pid) pid AS id, name FROM wordgame_players WHERE pid = ANY(${tx.array(ids)}::text[]) ORDER BY pid, release_id DESC`
      : await tx<Array<{ id: string; name: string }>>`SELECT DISTINCT ON (eid) eid AS id, name FROM tenable_entities WHERE kind = ${kind} AND eid = ANY(${tx.array(ids)}::text[]) ORDER BY eid, release_id DESC`;
    for (const f of found) names.set(`${kind}:${f.id}`, f.name);
  }
  return lists.map((l) => {
    const unit = l.slots[0]!.figure.unit;
    const word = UNITS[unit] ?? unit;
    return [{ key: l.topicKey, text: `${l.title.en}${word ? ` (${word})` : ''}${l.note ? ` | The note under the title: ${l.note.en}` : ''} | ${l.slots.map((s, i) => `${i + 1}. ${names.get(`${l.kind}:${s.eid}`) ?? s.eid} ${s.figure.value}`).join(', ')}` }];
  });
}

export const TOP_TEN: DayMaker = {
  label: 'Top 10', table: 'tenable_days', column: 'list', ahead: 30, calendar: tenableCalendar, lock: TENABLE_CONTENT_LOCK, rooms: { table: 'room_pool', game: 'tenable' }, rows: topRows, items: topItems, spoilt: spoiltDays, wrongNow,
  // The same line the seed script writes: no later list may have this topic, and no room list may share its names.
  stored: async (tx, row) => {
    const list = row.content as TenableList;
    await tx`INSERT INTO tenable_content_ledger (side, list_id, topic_key, kind, eids, day) VALUES ('day', ${list.id}, ${list.topicKey}, ${list.kind}, ${tx.array(list.slots.map((s) => s.eid))}, ${row.day})`;
  },
  unfit: async (tx, today) => swapClash(await listsAround(tx, today, tenableCalendar.LAST_DAY)),
  moved: async (tx, from, to) => {
    await tx`UPDATE tenable_content_ledger SET day = CASE WHEN day = ${from}::date THEN ${to}::date ELSE ${from}::date END WHERE side = 'day' AND day IN (${from}::date, ${to}::date)`;
  },
};

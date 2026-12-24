import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { SAME_AS } from './harness.games.js';
import { SHELVES, type ShelfDef, type ShelfItem, type ShelfPage, type ShelfQuery } from './harness.game-shelves.js';
import { listedGames } from './harness.content-map.js';
import { READ_PLACES, type ReadPlace } from './harness.quality-rules.js';

// The Quality Reader: an AI editor reads a part of what every game asks, every day, and says whether a fan would enjoy
// it, why not, and what looks untrue (agent `quality-reader`, job `quality_read`; quizball-agents, src/harness/
// quality-reader.ts). HQ shows it at the question and counts it per game. It decides nothing: a question leaves a game
// only by a person or by the checkers of facts.

export type ReadVerdict = 'good' | 'medium' | 'bad';
export interface QualityWord { verdict: ReadVerdict; reasons: string[]; right: number | null; doubt: string; why: string; at: string }
export interface GameQuality {
  read: number;
  good: number;
  medium: number;
  bad: number;
  /** Something in it looks untrue. */
  doubts: number;
  lastAt: string;
  /** Why the weak ones are weak, the most common first. */
  why: Array<{ reason: string; n: number }>;
}

const AGENT = 'quality-reader';
const AT_ONCE = 20;
/** What was read stays read this long, unless its text changes. */
const AGAIN_DAYS = 180;
/** A part of a game that had nothing new to read, or could not be read, is left alone this long. */
const REST_HOURS = 20;
const TITLE = 600;
const homeOf = (game: string) => SAME_AS[game] ?? game;
const titleOf = (s: string) => s.trim().slice(0, TITLE);
const placeKey = (p: Pick<ReadPlace, 'game' | 'shelf' | 'group'>) => [p.game, p.shelf, p.group ?? ''].join(':');

/** Pure: how a game's questions were read, all of it. */
export function qualityOf(rows: ReadonlyArray<{ game: string; verdict: ReadVerdict; reasons: string[]; doubts: number; n: number; last: Date }>): Map<string, GameQuality> {
  const out = new Map<string, GameQuality & { count: Map<string, number> }>();
  for (const r of rows) {
    const q = out.get(r.game) ?? { read: 0, good: 0, medium: 0, bad: 0, doubts: 0, lastAt: r.last.toISOString(), why: [], count: new Map<string, number>() };
    q.read += r.n;
    q[r.verdict] += r.n;
    q.doubts += r.doubts;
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

/** Pure: an item as the reader gets it. Without marks where only one answer is listed anyway. */
export function readText(item: Pick<ShelfItem, 'title' | 'lines' | 'tags'>, level = ''): string {
  const marked = new Set(item.lines.map((l) => l.mark)).size > 1;
  return [`${level ? `[${level}] ` : ''}${item.title.trim().slice(0, 400)}`, ...item.lines.slice(0, 30).map((l) => `${marked && l.mark === 'right' ? '*' : ''}${l.text.slice(0, 420)}`)].join('\n   ');
}

/** What is new comes first, then pages at random: every page has the same chance, and a big bank is never read to the end. */
async function unread(place: ReadPlace): Promise<ShelfItem[]> {
  const def: ShelfDef = SHELVES[place.shelf];
  const groups = (await def.groups(place.game)).filter((g) => g.live > 0 && (!place.group || g.key === place.group));
  if (groups.length === 0) return [];
  const byDay = place.shelf === 'days' || place.shelf === 'show';
  const today = new Date().toISOString().slice(0, 10);
  // Days still to come are worth reading; for the rest, one page of the newest and three of any.
  const pages: Array<{ group?: string; page: number }> = byDay
    ? groups.filter((g) => g.key >= today).slice(0, 40).map((g) => ({ group: g.key, page: 0 }))
    : [{ group: place.group, page: 0 }, ...Array.from({ length: 3 }, () => {
        const g = groups[Math.floor(Math.random() * groups.length)]!;
        return { group: g.key, page: Math.floor(Math.random() * Math.ceil(g.live / 30)) };
      })];
  const out = new Map<string, ShelfItem>();
  for (const { group, page } of pages) {
    if (out.size >= AT_ONCE) break;
    const { items } = await def.items(place.game, { group, page });
    const live = (place.whole ? asOne(items) : items).filter((i) => i.live && i.title);
    if (live.length === 0) continue;
    const known = new Map((await sql<Array<{ item_id: string; title: string }>>`
      SELECT item_id, title FROM harness.quality_readings
       WHERE game = ${homeOf(place.game)} AND shelf = ${place.shelf} AND item_id = ANY(${live.map((i) => i.id)}::text[]) AND read_at > now() - make_interval(days => ${AGAIN_DAYS})`).map((r) => [r.item_id, r.title]));
    for (const i of live) if (out.size < AT_ONCE && known.get(i.id) !== titleOf(i.title)) out.set(i.id, i);
  }
  return [...out.values()];
}

export const qualityReader = {
  /** Per game (games that ask the same questions share theirs): what was said of what was read. Kick Off has a judge of its own. */
  async byGame(): Promise<Map<string, GameQuality>> {
    const rows = await sql<Array<{ game: string; verdict: ReadVerdict; reasons: string[]; doubts: number; n: number; last: Date }>>`
      SELECT game, verdict, reasons, count(*) FILTER (WHERE doubt <> '')::int AS doubts, count(*)::int AS n, max(read_at) AS last FROM harness.quality_readings GROUP BY 1, 2, 3
      UNION ALL
      SELECT 'zone-match', q.verdict, q.reasons, 0, count(*)::int, max(q.judged_at) FROM content_quality q JOIN room_pool p ON p.game = q.game AND p.item_id = q.item_id AND p.enabled
       WHERE q.game = 'zone_match' GROUP BY 1, 2, 3`;
    return qualityOf(rows);
  },

  /** The page with the reader's word at each item it has read as it is now. Without it the page still opens. */
  async onPage<P extends ShelfPage>(game: string, shelf: string, page: P): Promise<P> {
    if (page.items.length === 0 || shelf === 'judged') return page;
    try {
      const rows = await sql<Array<{ item_id: string; title: string; verdict: ReadVerdict; reasons: string[]; right_share: number | null; doubt: string; why: string; read_at: Date }>>`
        SELECT item_id, title, verdict, reasons, right_share, doubt, why, read_at FROM harness.quality_readings
         WHERE game = ${homeOf(game)} AND shelf = ${shelf} AND item_id = ANY(${page.items.map((i) => i.id)}::text[])`;
      const by = new Map(rows.map((r) => [r.item_id, r]));
      return { ...page, items: page.items.map((i) => {
        const r = by.get(i.id);
        return r && r.title === titleOf(i.title) ? { ...i, quality: { verdict: r.verdict, reasons: r.reasons, right: r.right_share, doubt: r.doubt, why: r.why, at: r.read_at.toISOString() } satisfies QualityWord } : i;
      }) };
    } catch (error) {
      logger.warn({ err: error, game, shelf }, 'Quality readings unavailable');
      return page;
    }
  },

  /** Gives the reader its next twenty, from the part of a game that has waited longest. */
  async runDue(): Promise<string | null> {
    const [rules] = await sql<Array<{ on: boolean; per_day: number }>>`
      SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'quality.on'), false) AS on, coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'quality.per_day'), 0) AS per_day`;
    if (!rules?.on) return null;
    const jobs = await sql<Array<{ place: string; open: boolean; today: boolean; rests: boolean }>>`
      SELECT input ->> 'place' AS place, bool_or(status IN ('queued', 'running')) AS open, bool_or(created_at > now() - interval '24 hours') AS today, count(*)::int AS n,
             max(created_at) AS last FROM harness.jobs WHERE kind = 'quality_read' AND created_at > now() - interval '30 days' GROUP BY 1`.then((r) => r as never);
    void jobs;
    return null;
  },
};

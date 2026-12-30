import { z } from 'zod';
import { AuthorizationError, ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { hqService } from '../hq/hq.service.js';
import { SAME_AS } from './harness.games.js';
import type { ShelfItem, ShelfPage } from './harness.game-shelves.js';

// The team's word on what a game asks: good or bad, and why. The writing and judging agents read the latest ones
// (quizball-agents, src/harness/marks.ts); for what a script makes, the reasons say which rule to change.

/** What a person can say about it. HQ shows the words; the agents get them too. */
export const MARK_REASONS = {
  good: { interesting: 'Interesting', level: 'Right level', fresh: 'A new idea' },
  bad: {
    easy: 'Too easy', hard: 'Too hard', boring: 'Boring', given_away: 'Gives the answer away', wrong: 'The answer is wrong',
    unclear: 'Confusing', language: 'Bad translation', repeat: 'Asked before',
  },
} as const;
type Mark = keyof typeof MARK_REASONS;

/** Longer text is cut, never refused: some answers are sixty names in one line. */
const text = (max: number) => z.string().transform((s) => s.trim().slice(0, max));
export const TITLE = 600;
export const setMarkBodySchema = z.object({
  itemId: z.string().min(1).max(200),
  /** Null takes the person's own mark back. */
  mark: z.enum(['good', 'bad']).nullable(),
  reasons: z.array(z.string().max(20)).max(8).default([]),
  note: text(500).default(''),
  // The item as the person saw it.
  title: text(TITLE).default(''),
  lines: z.array(z.object({ text: text(600), mark: z.enum(['right', 'wrong']).nullable() })).max(60).default([]),
  tags: z.array(text(120)).max(20).default([]),
  madeBy: text(160).default(''),
  /** Reports of players that were shown with it, by the ids the list of reports gives them: the mark answers these and no others. */
  reports: z.array(z.string().uuid()).max(1_000).default([]),
  upTo: z.string().datetime({ offset: true }).optional(),
}).superRefine((b, ctx) => {
  if (b.mark && b.reasons.some((r) => !Object.hasOwn(MARK_REASONS[b.mark!], r))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reasons'], message: 'Unknown reason' });
});
export type SetMarkBody = z.infer<typeof setMarkBodySchema>;
export const settleMarkBodySchema = z.object({ settled: z.boolean() });
export const marksQuerySchema = z.object({ game: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).optional(), open: z.enum(['true', 'false']).default('true').transform((v) => v === 'true') });
export type MarksQuery = z.infer<typeof marksQuerySchema>;

export interface ItemMark { mark: Mark; reasons: string[]; note: string; by: string; at: string; /** The reader's own. */ mine: boolean }
export interface MarkRow extends ItemMark {
  id: string;
  game: string;
  shelf: string;
  itemId: string;
  title: string;
  lines: ShelfItem['lines'];
  madeBy: string;
  settledBy: string | null;
}
export interface MarkedMaker { game: string; madeBy: string; good: number; bad: number; /** Why the bad ones are bad, the most common first. */ why: Array<{ reason: string; n: number }> }
export interface MarksView {
  reasons: typeof MARK_REASONS;
  marks: MarkRow[];
  makers: MarkedMaker[];
  /** Bad ones nobody has dealt with, per game. */
  open: Record<string, number>;
}

/** Games that play the same questions share their marks; a round friends duel on belongs to its own game (`pistas:<id>`). */
const homeOf = (game: string, shelf?: string, itemId = ''): string => (shelf === 'duel' && itemId.includes(':') ? itemId.slice(0, itemId.indexOf(':')) : SAME_AS[game] ?? game);

interface Stored { id: string; game: string; shelf: string; item_id: string; mark: Mark; reasons: string[]; note: string; title: string; lines: ShelfItem['lines']; made_by: string; member: string; member_id: string; marked_at: Date; settled_by: string | null }
const markOf = (r: Pick<Stored, 'mark' | 'reasons' | 'note' | 'member' | 'member_id' | 'marked_at'>, me?: string): ItemMark => ({ mark: r.mark, reasons: r.reasons, note: r.note, by: r.member, at: r.marked_at.toISOString(), mine: r.member_id === me });

/** Pure: how each maker's work was marked. */
export function makersOf(rows: ReadonlyArray<{ game: string; made_by: string; mark: Mark; reasons: string[]; n: number }>): MarkedMaker[] {
  const by = new Map<string, MarkedMaker & { count: Map<string, number> }>();
  for (const r of rows) {
    const key = `${r.game}|${r.made_by}`;
    const m = by.get(key) ?? { game: r.game, madeBy: r.made_by, good: 0, bad: 0, why: [], count: new Map<string, number>() };
    m[r.mark] += r.n;
    if (r.mark === 'bad') for (const reason of r.reasons) m.count.set(reason, (m.count.get(reason) ?? 0) + r.n);
    by.set(key, m);
  }
  return [...by.values()].map(({ count, ...m }) => ({ ...m, why: [...count].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n) }))
    .sort((a, b) => b.bad - a.bad || b.good - a.good);
}

type Db = typeof sql;
const MARKS_LOCK = 'harness_good_marks';
/** Taken last, before the Good marks are read that keep something in a game, and held until what follows is in: a Good mark is either seen or comes after. */
export const holdMarks = async (tx: Db): Promise<unknown> => tx`SELECT pg_advisory_xact_lock(hashtext(${MARKS_LOCK}))`;
/** Whether a question is played now; null for what no checker takes off. */
async function isPlayed(tx: Db, shelf: string, itemId: string): Promise<boolean | null> {
  if (shelf === 'kickoff') return (await tx`SELECT 1 FROM room_pool WHERE game = 'zone_match' AND item_id = ${itemId} AND enabled`).length > 0;
  if (['bank', 'types', 'partner'].includes(shelf) && z.string().uuid().safeParse(itemId).success) return (await tx`SELECT 1 FROM questions WHERE id = ${itemId}::uuid AND status = 'published'`).length > 0;
  return null;
}

export const contentMarks = {
  /** The page with each item's marks. Without them (an unreadable table) the page still opens, and HQ shows no buttons. */
  async onPage<P extends ShelfPage>(game: string, shelf: string, page: P, userId?: string | null): Promise<P> {
    if (page.items.length === 0) return page;
    try {
      const me = userId ? (await hqService.actingMember(userId)).id : undefined;
      const rows = await sql<Array<Stored>>`
        SELECT shelf, item_id, mark, reasons, note, title, member, member_id, marked_at FROM harness.content_marks
         WHERE game = ANY(${[...new Set(page.items.map((i) => homeOf(game, i.shelf ?? shelf, i.id)))]}::text[]) AND shelf = ANY(${[...new Set(page.items.map((i) => i.shelf ?? shelf))]}::text[]) AND item_id = ANY(${page.items.map((i) => i.id)}::text[]) ORDER BY marked_at`;
      // A mark is about what the person read: a day stored again, or a reworded question, starts without one.
      return { ...page, items: page.items.map((i) => ({ ...i, marks: rows.filter((r) => r.item_id === i.id && r.shelf === (i.shelf ?? shelf) && r.title === i.title.trim().slice(0, TITLE)).map((r) => markOf(r, me)) })) };
    } catch (error) {
      logger.warn({ err: error, game, shelf }, 'Content marks unavailable');
      return page;
    }
  },

  async view({ game, open }: MarksQuery): Promise<MarksView> {
    const only = game ? sql`AND game = ${homeOf(game)}` : sql``;
    const rows = await sql<Stored[]>`
      SELECT id, game, shelf, item_id, mark, reasons, note, title, lines, made_by, member, member_id, marked_at, settled_by FROM harness.content_marks
       WHERE ${open ? sql`mark = 'bad' AND settled_at IS NULL` : sql`true`} ${only} ORDER BY marked_at DESC LIMIT 100`;
    const makers = await sql<Array<{ game: string; made_by: string; mark: Mark; reasons: string[]; n: number }>>`
      SELECT game, made_by, mark, reasons, count(*)::int AS n FROM harness.content_marks WHERE marked_at > now() - interval '90 days' ${only} GROUP BY 1, 2, 3, 4`;
    const waiting = await sql<Array<{ game: string; n: number }>>`SELECT game, count(*)::int AS n FROM harness.content_marks WHERE mark = 'bad' AND settled_at IS NULL GROUP BY 1`;
    return {
      reasons: MARK_REASONS,
      marks: rows.map((r) => ({ id: r.id, game: r.game, shelf: r.shelf, itemId: r.item_id, title: r.title, lines: r.lines, madeBy: r.made_by, settledBy: r.settled_by, ...markOf(r) })),
      makers: makersOf(makers),
      open: Object.fromEntries(waiting.map((w) => [w.game, w.n])),
    };
  },

  async set(game: string, shelf: string, body: SetMarkBody, userId: string | null | undefined): Promise<{ itemId: string; marks: ItemMark[] }> {
    const me = await member(userId, 'mark content');
    const home = homeOf(game, shelf, body.itemId);
    if (body.mark === null) {
      await sql`DELETE FROM harness.content_marks WHERE game = ${home} AND shelf = ${shelf} AND item_id = ${body.itemId} AND member_id = ${me.id}`;
    } else {
      const write = (db: Db) => db`
        INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id)
        VALUES (${home}, ${shelf}, ${body.itemId}, ${body.mark}, ${[...new Set(body.reasons)]}::text[], ${body.note}, ${body.title}, ${sql.json(body.lines)}, ${body.tags}::text[], ${body.madeBy}, ${me.name}, ${me.id})
        ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE SET member = excluded.member, mark = excluded.mark, reasons = excluded.reasons, note = excluded.note, title = excluded.title, lines = excluded.lines,
          tags = excluded.tags, made_by = excluded.made_by, marked_at = now(), settled_by = NULL, settled_at = NULL`;
      if (body.mark === 'bad') await write(sql);
      else await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        const before = await isPlayed(tx, shelf, body.itemId);
        await tx`SELECT pg_advisory_xact_lock_shared(hashtext(${MARKS_LOCK}))`;
        if (before && !(await isPlayed(tx, shelf, body.itemId))) throw new ConflictError('The checkers took it out of the game this very moment. Load the page again: it can be put back there.');
        await write(tx);
      });
      await (await import('./harness.player-reports.js')).playerReports.marked([game, home], shelf, body.itemId, body.mark, me.name, { reports: body.reports, upTo: body.upTo }).catch((err: unknown) => logger.warn({ err }, 'Players’ reports not settled by a mark'));
    }
    const rows = await sql<Stored[]>`
      SELECT mark, reasons, note, member, member_id, marked_at FROM harness.content_marks
       WHERE game = ${home} AND shelf = ${shelf} AND item_id = ${body.itemId} AND title = ${body.title.trim().slice(0, TITLE)} ORDER BY marked_at`;
    return { itemId: body.itemId, marks: rows.map((r) => markOf(r, me.id)) };
  },

  /** Somebody dealt with a bad one: it is corrected or out of the game. The agents still learn from it. */
  async settle(id: string, settled: boolean, userId: string | null | undefined): Promise<{ id: string; settledBy: string | null }> {
    const me = await member(userId, 'settle a mark');
    const [row] = await sql<Array<{ settled_by: string | null }>>`
      UPDATE harness.content_marks SET settled_by = ${settled ? me.name : null}, settled_at = CASE WHEN ${settled} THEN now() END WHERE id = ${id} RETURNING settled_by`;
    if (!row) throw new NotFoundError('That mark is gone');
    return { id, settledBy: row.settled_by };
  },
};

async function member(userId: string | null | undefined, what: string) {
  const me = await hqService.actingMember(userId);
  if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError(`Only active team members can ${what}.`);
  return me;
}

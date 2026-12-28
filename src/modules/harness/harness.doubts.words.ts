import { sql } from '../../db/index.js';
import { addDays, releaseDay } from '../buscaminas/buscaminas.days.js';
import { newGameKeys } from '../games/new-games.js';
import { OFF_PLAY } from './harness.quality-rules.js';

// What HQ shows of the Doubt Checker (harness.doubts.ts) wherever a doubt is counted or shown, and what a person can do about it. It loads none of the rest.

export type DoubtState = 'checking' | 'wrong' | 'fine' | 'fixed' | 'late' | 'person' | 'maker' | 'dropped';
export type DoubtVerdict = 'fine' | 'wrong' | 'unsure';
export interface Opinion {
  round: number; agent: string; model: string; at: string;
  verdict: DoubtVerdict; fault: string; why: string; right: string;
  /** What stands there, and the name or number that should. */
  was: string; now: string;
  out: string[]; add: string[];
  /** `opened`: a program could open it. `proves`: and found the right name or number there. */
  links: Array<{ url: string; says: string; opened: boolean; proves: boolean }>;
}
/** A check as HQ shows it beside its item. */
export interface DoubtWord { id: string; state: DoubtState; round: number; doubt: string; note: string; opinions: Array<Pick<Opinion, 'round' | 'model' | 'verdict' | 'why' | 'right'> & { links: Array<{ url: string; says: string }> }>; /** The person who had the last word. */ by: string | null; canOut: boolean; canUndo: boolean; at: string }

/** Pure: which day an item belongs to, by its id; empty for one of a pool. */
export const dayOfItem = (shelf: string, itemId: string): string => (shelf === 'days' || shelf === 'show' ? itemId.slice(0, 10) : '');
/** Pure: whether a day has begun or is over, by Georgia's clock and by the clock furthest ahead. */
export const hasBegun = (day: string, now: Date): boolean => day <= [releaseDay(now), new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10)].sort()[1]!;

export const BANK: readonly string[] = ['bank', 'types', 'partner'];
/** Kinds of question whose puzzles of the day are kept where a program cannot look them up, and of which not every published one is asked. */
const BY_HAND: readonly string[] = ['missing_xi', 'stat_sniper'];
const REMADE: readonly string[] = ['shared-player', 'conexiones', 'buscaminas', 'tenable', 'card-detective', ...newGameKeys];
/** Pure: why no program repairs a list, for a person to read; null when one does. */
export function whyPerson(game: string, shelf: string, type: string | null = null): string | null {
  if (type && BY_HAND.includes(type)) return 'No program takes out a question of this kind: it cannot see whose puzzle it is today. Take it out by hand.';
  if (shelf === 'show') return 'The Monday show is approved by a person, so a person has to change it.';
  if (shelf === 'sky') return 'Sky Shot has a page of its own where a question is corrected or taken out, in the library and in its day. Do it there.';
  if (shelf === 'goals') return 'There are few goals, so no program takes one out. Correct it under Goals.';
  if (shelf === 'days' && !REMADE.includes(game)) {
    return ({
      darts501: 'The Darts maker never changes a day that has a board. Take the day back on the page of the game, then another board comes.',
      'dato-falso': 'This check does not change a day of this game by itself. Make the day again on the page of the game.',
    } as Record<string, string>)[game] ?? 'This check does not change a day of this game by itself. Do it on the page of the game: every coming day can be made again or taken back there.';
  }
  return [...BANK, 'room', 'duel', 'days'].includes(shelf) ? null : 'No program changes this list. It has to be corrected by hand.';
}

/** Today in Georgia, as text. */
const TODAY = `to_char(now() AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD')`;
/**
 * The newest check of a reading `r`: about the same reading, not about an older text of the item. While the switch is off
 * nothing of the Doubt Checker is read: a doubt is what the Quality Reader wrote, as before. `open`: only for a doubt that stands.
 */
export const lastCheck = (on: boolean, open = false) => !on ? sql`CROSS JOIN (SELECT NULL::uuid AS id, NULL::text AS state) c` : sql`LEFT JOIN LATERAL (SELECT c.* FROM harness.doubt_checks c WHERE ${open ? sql`r.doubt <> '' AND` : sql``} c.game = r.game AND c.shelf = r.shelf AND c.item_id = r.item_id AND c.read_at = r.read_at ORDER BY c.created_at DESC LIMIT 1) c ON true`;
const off = (key: 'lists' | 'duels' | 'types') => Object.values(OFF_PLAY).flatMap((g) => g[key] ?? []);
/** Of `r`: it is asked only in games that are not on the Play page. What kind of question one is, only the question itself says. */
const offPlay = () => sql`CASE WHEN r.doubt = '' THEN false WHEN r.shelf = 'duel' THEN split_part(r.item_id, ':', 1) = ANY(${off('duels')}::text[])
  WHEN r.shelf = 'types' AND r.item_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN EXISTS (SELECT 1 FROM questions q WHERE q.id = r.item_id::uuid AND q.type = ANY(${off('types')}::text[]))
  ELSE r.game || ':' || r.shelf = ANY(${off('lists')}::text[]) END`;
/** Of `r` with its `lastCheck`: a doubt somebody still has to settle. On a day that began nothing can be changed any more. */
export const isOpen = (on: boolean) => !on ? sql`(r.doubt <> '' AND NOT ${offPlay()})` : sql`(r.doubt <> '' AND NOT ${offPlay()} AND NOT r.gone AND NOT (r.shelf IN ('days', 'show') AND left(r.item_id, 10) <= ${sql.unsafe(TODAY)}) AND coalesce(c.state NOT IN ('late', 'fixed', 'fine'), true))`;

export interface CheckRow { id: string; state: DoubtState; round: number; doubt: string; note: string; opinions: Opinion[]; decided_by: string | null; updated_at: Date | string; game: string; shelf: string; item_id: string; type: string | null }
/** Of `c`: which kind of question it is, for what the bank holds. */
export const typeOf = () => sql`(SELECT q.type FROM questions q WHERE q.id = CASE WHEN c.shelf = ANY(${[...BANK]}::text[]) AND c.item_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN c.item_id::uuid END)`;
/** Of `r` with its `lastCheck`: that check beside the item. One that came to nothing is not shown. */
export const checkedOf = (on: boolean) => !on ? sql`NULL::jsonb` : sql`CASE WHEN c.id IS NOT NULL AND c.state <> 'dropped' THEN jsonb_build_object('id', c.id, 'state', c.state, 'round', c.round, 'doubt', c.doubt, 'note', c.note, 'opinions', c.opinions, 'decided_by', c.decided_by, 'updated_at', c.updated_at, 'game', c.game, 'shelf', c.shelf, 'item_id', c.item_id, 'type', ${typeOf()}) END`;
/** Pure: today's and tomorrow's days are not changed back either. */
const tooNear = (c: CheckRow, now: Date): boolean => { const day = dayOfItem(c.shelf, c.item_id); return day !== '' && hasBegun(addDays(day, -1), now); };
/** Pure: the same wherever HQ shows it. */
export const wordOf = (c: CheckRow, now = new Date()): DoubtWord => ({
  id: c.id, state: c.state, round: c.round, doubt: c.doubt, note: c.note, by: c.decided_by, canOut: c.state === 'person' && whyPerson(c.game, c.shelf, c.type) === null, canUndo: c.state === 'fixed' && !tooNear(c, now), at: new Date(c.updated_at).toISOString(),
  opinions: c.opinions.map(({ round, model, verdict, why, right, links }) => ({ round, model, verdict, why, right, links: links.filter((l) => /^https?:\/\//.test(l.url)).map(({ url, says }) => ({ url, says })) })),
});

/** Whether the AI check is on: told with every count, so HQ never says a doubt is being checked when nobody does. */
export const checksOn = async (db: typeof sql = sql): Promise<boolean> =>
  (await db<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'doubts.on'), false) AS on`)[0]?.on === true;

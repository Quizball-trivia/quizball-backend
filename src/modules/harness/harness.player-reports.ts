import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { keptText } from '../game-reports/game-reports.service.js';
import { COMMENT_MAX, TYPED_MAX, type ReportKind } from '../game-reports/game-reports.schemas.js';
import { kickOffPoolId, kickOffStatPoolId } from '../room/content-checks.js';
import { CHECKERS, judgeWithEvidence, optionOrder, pairTrouble, reasonOf, standsIn, type Answer, type Asked, type Judged } from './harness.content-care.js';
import { GAME_SHELVES, SHELVES, TYPE_NAMES, type ShelfItem, type ShelfKey } from './harness.game-shelves.js';
import { SAME_AS } from './harness.games.js';
import { makerIsOn, reportMaker } from './harness.maker-switches.js';
import { READ_PLACES } from './harness.quality-rules.js';
import { asOne } from './harness.quality.js';
import { changedAt, nightOf, twoWay } from './harness.question-checker.js';

// The Report Reader: what players say is wrong (public.game_reports, the flag in every game) is read every night.
// "My answer was right" waits for the refused-answer check, which fetches it. The rest is put together per item:
//  - a question of the bank (or its Kick Off copy) goes first in the Question Checker's next round, which takes it off and
//    has it repaired when both of its checkers call it wrong;
//  - anything else is asked in a round of its own, and one both checkers call wrong gets the "Bad" mark a person would give.
// Players never take anything out by themselves: two accounts are easily made. How many they are decides who is asked
// about first, and an agent never sees what they wrote.

type Db = typeof sql;
type J = Record<string, unknown>;
export const REPORT_READER = 'report-reader';
const GAME = 'player_reports';
const LETTERS = 'ABCD';
/** Older reports taken in a night, from the tables nobody read. */
export const OLD_PER_NIGHT = 400;
/** Bank questions put first in the Question Checker's rounds a night; it asks about four doubted ones a round. */
const TO_CHECKER_PER_NIGHT = 20;
const PER_ROUND = 8;
const ASKED_PER_NIGHT = 40;
/** What the reader's own rounds may cost in a Georgian day (owner: $5). */
export const DAY_CENTS = 500;
/**
 * What one checker may cost per question, at the least: the dearest of a month of rounds came to 12.3 cents. A dearer one
 * counts from then on. This much is held back before a round is ordered, for both checkers, so that the day's money is
 * never spent on a guess.
 */
export const ITEM_CENTS = 16;
/** A checker's run has a price of its own, however few questions it gets. */
const LEAST_PER_ROUND = 4;
const GIVE_UP_HOURS = 6;
/** Rounds that came to nothing before an item waits for a person; days the Question Checker has for one. */
const TRIES = 3;
const CHECKER_DAYS = 14;
/** New reports taken in at once, and answers handed out at once; the rest a minute later. */
export const BATCH = 500;
/** How long a report keeps who wrote it and their words, whoever has read it. */
export const FORGET_DAYS = 90;
const KEEP_DAYS = 365;
const ROUNDS_KEPT_DAYS = 90;
/** After this long a new report opens an item again that was called fine or left to a person, and one that was taken out. */
const AGAIN_DAYS = { fine: 30, person: 30, out: 2, gone: 2 } as const;

export type ItemState = 'waiting' | 'asked' | 'out' | 'fine' | 'person' | 'gone';
interface ItemRow { game: string; shelf: ShelfKey; item_id: string; kinds: ReportKind[]; players: number; tries: number; asked_at: Date | null }
type Given = Asked & { game: string; shelf: ShelfKey };
interface Round { id: string; number: number; asked: Given[]; old: boolean }
const same = (r: Pick<ItemRow, 'game' | 'shelf' | 'item_id'>) => sql`game = ${r.game} AND shelf = ${r.shelf} AND item_id = ${r.item_id}`;
const keyOf = (r: { game: string; shelf: string; item_id: string }) => `${r.game}|${r.shelf}|${r.item_id}`;

async function settleItem(db: Db, r: Pick<ItemRow, 'game' | 'shelf' | 'item_id'>, state: ItemState, said = '', title?: string): Promise<void> {
  await db`UPDATE harness.report_items SET state = ${state}, said = ${said.slice(0, 600)}, title = coalesce(${title?.trim().slice(0, 600) ?? null}, title), round_id = NULL,
    decided_at = CASE WHEN ${state === 'waiting'} THEN NULL ELSE now() END WHERE ${same(r)}`;
}

// ── older reports ──────────────────────────────────────────────────────────

interface OldRow {
  source_ref: string; game: string; place: string; context: string; round: number | null; shelf: string | null; item_id: string | null; content_version: string | null;
  kind: ReportKind; typed: string | null; comment: string | null; subject: string | null; locale: string | null; platform: string | null; user_id: string | null; guest_id: string | null; created_at: string;
}
const OLD = 'NOT EXISTS (SELECT 1 FROM game_reports g WHERE g.source_ref =';

/** The games with an "I was right" button of their own: the runs of their daily, and whether HQ keeps a day as one item. */
const WORD_GAMES = [
  { game: 'shared_player', key: 'shared-player', item: "d.day || ':' || w.round" }, { game: 'tenable', key: 'tenable', item: "d.day || ':0'" }, { game: 'darts501', key: 'darts501', item: "d.day || ':0'" },
  { game: 'name_chain', key: 'name-chain', item: null }, { game: 'grid_daily', key: 'grid-daily', item: null },
] as const;

/** Copies the next of the reports that were written where nobody reads them. The old tables stay as they are, and older phone apps still write to them. */
export async function takeOld(tx: Db, limit = OLD_PER_NIGHT): Promise<number> {
  const rows: OldRow[] = [];
  const room = () => limit - rows.length;
  // (Names of tables and columns come from the list above.)
  const daily = WORD_GAMES.map((g) => `
    SELECT 'wordgame:' || w.id AS source_ref, '${g.key}' AS game, 'daily' AS place, coalesce(d.day::text, w.context_id::text) AS context, w.round::int AS round,
           ${g.item ? `CASE WHEN d.day IS NOT NULL THEN 'days' END` : 'NULL'} AS shelf, ${g.item ?? 'NULL'} AS item_id, w.release_id AS content_version, w.typed, w.subject, w.user_id, w.guest_id, w.created_at
      FROM wordgame_reports w LEFT JOIN ${g.game}_runs d ON d.id = w.context_id WHERE w.game = '${g.game}' AND w.source = 'daily' AND ${OLD} 'wordgame:' || w.id)`);
  const played = `
    SELECT 'wordgame:' || w.id, replace(w.game, '_', '-'), 'room', w.context_id::text, w.round::int,
           CASE WHEN w.game NOT IN ('name_chain', 'grid_daily') AND c.item_ids[w.round + 1] IS NOT NULL THEN 'room' END,
           CASE WHEN w.game NOT IN ('name_chain', 'grid_daily') THEN w.game || ':' || c.item_ids[w.round + 1] END, w.release_id, w.typed, w.subject, w.user_id, w.guest_id, w.created_at
      FROM wordgame_reports w LEFT JOIN room_match_content c ON c.match_id = w.context_id WHERE w.source = 'room' AND ${OLD} 'wordgame:' || w.id)`;
  rows.push(...await tx.unsafe<OldRow[]>(`SELECT x.*, 'answer_right' AS kind, NULL AS comment, NULL AS locale, NULL AS platform, x.created_at::text AS created_at FROM (${[...daily, played].join(' UNION ALL ')}) x ORDER BY x.created_at LIMIT $1`, [limit]));
  if (room() > 0) rows.push(...await tx.unsafe<OldRow[]>(`
    SELECT 'grid:' || r.id AS source_ref, 'football-grid' AS game, 'match' AS place, a.match_id::text AS context, a.cell_index::int AS round, 'boards' AS shelf, m.board_id::text AS item_id,
           m.content_release_id::text AS content_version, 'answer_right' AS kind, a.submitted_text AS typed, NULL AS comment, NULL AS subject, a.locale, NULL AS platform, r.reporting_user_id AS user_id, NULL AS guest_id, r.created_at::text AS created_at
      FROM football_grid_missing_answer_reports r JOIN football_grid_attempts a ON a.id = r.attempt_id JOIN football_grid_matches m ON m.match_id = a.match_id
     WHERE r.status = 'open' AND ${OLD} 'grid:' || r.id) ORDER BY r.created_at LIMIT $1`, [room()]));
  // A comment left with few stars: what is wrong is in the words, and only a person can say what it is about.
  if (room() > 0) rows.push(...await tx.unsafe<OldRow[]>(`
    SELECT 'feedback:' || f.id AS source_ref, f.game, 'daily' AS place, 'rating' AS context, NULL AS round, NULL AS shelf, NULL AS item_id, NULL AS content_version, 'other' AS kind, NULL AS typed,
           f.comment, NULL AS subject, f.locale, f.platform, f.user_id, f.guest_id, f.updated_at::text AS created_at
      FROM game_feedback f WHERE f.rating <= 3 AND length(btrim(coalesce(f.comment, ''))) > 0 AND ${OLD} 'feedback:' || f.id) ORDER BY f.updated_at LIMIT $1`, [room()]));
  if (rows.length === 0) return 0;
  // Nothing left of the words (a phone number, say): kept as read, so that it is not looked at again.
  const kept = rows.map((r) => ({ ...r, typed: keptText(r.typed ?? undefined, TYPED_MAX), comment: keptText(r.comment ?? undefined, COMMENT_MAX) }));
  await tx`
    INSERT INTO game_reports (source_ref, game, place, context, round, shelf, item_id, content_version, kind, typed, comment, subject, locale, platform, user_id, guest_id, created_at, read_at)
    SELECT r.source_ref, r.game, r.place, r.context, r.round, r.shelf, CASE WHEN r.shelf IS NOT NULL THEN r.item_id END, r.content_version, r.kind, r.typed, r.comment, left(r.subject, 200), r.locale, r.platform, r.user_id, r.guest_id, r.created_at,
           CASE WHEN r.typed IS NULL AND r.comment IS NULL THEN now() END
      FROM jsonb_to_recordset(${tx.json(kept as never)}) AS r(source_ref text, game text, place text, context text, round int, shelf text, item_id text, content_version text, kind text, typed text, comment text, subject text,
           locale text, platform text, user_id uuid, guest_id uuid, created_at timestamptz)
    ON CONFLICT DO NOTHING`;
  return rows.length;
}

// ── one row per item ───────────────────────────────────────────────────────

/** Adds what is new, the oldest first, to the items it is about. Returns how many reports it read. */
export async function groupReports(tx: Db, limit = BATCH): Promise<number> {
  const fresh = await tx<Array<{ game: string; shelf: string | null; item_id: string | null }>>`
    UPDATE game_reports SET read_at = now() WHERE id IN (SELECT id FROM game_reports WHERE read_at IS NULL AND kind <> 'answer_right' ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING game, shelf, item_id`;
  const items = [...new Map(fresh.filter((f) => f.item_id !== null).map((f) => [keyOf(f as ItemRow), f])).values()];
  if (items.length > 0) await tx`
    INSERT INTO harness.report_items AS i (game, shelf, item_id, kinds, players, first_at, last_at)
    SELECT r.game, r.shelf, r.item_id, array_agg(DISTINCT r.kind), greatest(count(DISTINCT coalesce(r.user_id, r.guest_id)), 1)::int, min(r.created_at), max(r.created_at)
      FROM game_reports r JOIN jsonb_to_recordset(${tx.json(items as never)}) AS k(game text, shelf text, item_id text) USING (game, shelf, item_id)
     WHERE r.kind <> 'answer_right' GROUP BY 1, 2, 3
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET kinds = excluded.kinds, players = greatest(i.players, excluded.players), last_at = excluded.last_at,
      state = CASE WHEN i.state IN ('waiting', 'asked') THEN i.state
        WHEN NOT excluded.kinds <@ i.kinds OR i.decided_at < now() - make_interval(days => CASE i.state WHEN 'fine' THEN ${AGAIN_DAYS.fine}::int WHEN 'person' THEN ${AGAIN_DAYS.person}::int WHEN 'out' THEN ${AGAIN_DAYS.out}::int ELSE ${AGAIN_DAYS.gone}::int END)
        THEN 'waiting' ELSE i.state END,
      tries = CASE WHEN i.state IN ('waiting', 'asked') THEN i.tries ELSE 0 END`;
  return fresh.length;
}

const CAN_BE_WRONG: readonly ReportKind[] = ['question_wrong', 'translation_wrong', 'picture_or_name_wrong'];
/** Pure: whether the checkers can say something about it, or why it is for a person. `bank`: they see every language of it. */
export function forPerson(kinds: readonly ReportKind[], shelf: string, bank: boolean): string | null {
  if (!kinds.some((k) => CAN_BE_WRONG.includes(k))) return 'Players say something else is wrong with it';
  if (shelf === 'packs') return 'A footballer in a pack: look at his club, his name and his picture';
  if (!bank && !kinds.some((k) => k === 'question_wrong' || k === 'picture_or_name_wrong')) return 'Players say a translation is wrong. The checkers are shown its English only';
  return null;
}
/** Pure: what stays open when both checkers call the words right. */
export function leftOver(kinds: readonly ReportKind[], bank: boolean): string | null {
  if (kinds.includes('picture_or_name_wrong')) return 'Both checkers call the words right. Look at the picture and the names';
  return kinds.includes('translation_wrong') && !bank ? 'Both checkers call the English right. Look at the translations' : null;
}

// ── questions of the bank: the Question Checker's ──────────────────────────

/** The bank question behind an item, where there is one: itself, or the one its Kick Off copy was made from. */
async function bankIds(db: Db, rows: readonly ItemRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const own = rows.filter((r) => r.shelf === 'bank' || r.shelf === 'types');
  if (own.length > 0) {
    const asked = new Set((await db<Array<{ id: string }>>`SELECT id FROM questions WHERE id::text = ANY(${own.map((r) => r.item_id)}::text[]) AND type IN ('mcq_single', 'true_false')`).map((q) => q.id));
    for (const r of own) if (asked.has(r.item_id)) out.set(keyOf(r), r.item_id);
  }
  const copies = rows.filter((r) => r.shelf === 'kickoff');
  if (copies.length > 0) {
    const ids = copies.map((r) => r.item_id);
    const found = await db<Array<{ id: string; pool: string; stat: string }>>`
      SELECT id, pool, stat FROM (SELECT q.id, ${kickOffPoolId(sql`q.id`)} AS pool, ${kickOffStatPoolId(sql`q.id`)} AS stat FROM questions q WHERE q.type = 'mcq_single') x WHERE pool = ANY(${ids}::text[]) OR stat = ANY(${ids}::text[])`;
    for (const r of copies) { const q = found.find((f) => f.pool === r.item_id || f.stat === r.item_id); if (q) out.set(keyOf(r), q.id); }
  }
  return out;
}

const waiting = (db: Db, limit: number) => db<ItemRow[]>`
  SELECT game, shelf, item_id, kinds, players, tries, asked_at FROM harness.report_items WHERE state = 'waiting' ORDER BY least(players, 2) DESC, tries, players DESC, first_at LIMIT ${limit}`;

/** Puts reported bank questions first in the checker's turn, where a question one checker doubted stands. */
export async function handToChecker(tx: Db, rows: readonly ItemRow[], banks: ReadonlyMap<string, string>, since: Date): Promise<number> {
  const [state] = await tx<Array<{ on: boolean; tonight: number }>>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'content_check.bank.on'), false) AS on,
           (SELECT count(*)::int FROM harness.report_items WHERE asked_at >= ${since} AND round_id IS NULL AND shelf IN ('bank', 'types', 'kickoff')) AS tonight`;
  if (!state!.on) return 0;
  let handed = 0;
  for (const r of rows.slice(0, Math.max(0, TO_CHECKER_PER_NIGHT - state!.tonight))) {
    const id = banks.get(keyOf(r))!;
    const [now] = await tx<Array<{ status: string; doubts: number; title: string }>>`
      INSERT INTO harness.question_watch AS w (question_id, asked_at, seen_at, doubts)
      SELECT q.id, 'epoch', ${changedAt()}, 1 FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid AND q.status = 'published' AND q.visibility = 'public'
      ON CONFLICT (question_id) DO UPDATE SET asked_at = 'epoch', doubts = greatest(w.doubts, 1)
      RETURNING w.doubts, (SELECT status FROM questions WHERE id = w.question_id) AS status, (SELECT left(coalesce(prompt->>'en', ''), 600) FROM questions WHERE id = w.question_id) AS title`;
    if (!now) { await settleItem(tx, r, 'gone', 'It is no longer in the game'); continue; }
    if (now.doubts >= 3) { await settleItem(tx, r, 'person', 'The Question Checker could not agree about it before', now.title); continue; }
    await tx`UPDATE harness.report_items SET state = 'asked', asked_at = now(), decided_at = NULL, round_id = NULL, title = ${now.title} WHERE ${same(r)}`;
    handed += 1;
  }
  return handed;
}

/** What the Question Checker has said since of the questions handed to it. */
async function settleHanded(tx: Db): Promise<void> {
  const rows = await tx<ItemRow[]>`SELECT game, shelf, item_id, kinds, players, tries, asked_at FROM harness.report_items WHERE state = 'asked' AND round_id IS NULL`;
  const banks = await bankIds(tx, rows);
  for (const r of rows) {
    const id = banks.get(keyOf(r));
    const [q] = id ? await tx<Array<{ status: string; asked: boolean; doubts: number; off: string | null; notes: string | null }>>`
      SELECT q.status, coalesce(w.asked_at > ${r.asked_at}, false) AS asked, coalesce(w.doubts, 0)::int AS doubts, CASE WHEN w.off_at > ${r.asked_at} THEN w.off_reason END AS off,
             (SELECT string_agg(c.note, ' · ') FROM content_checks c WHERE c.game = 'bank' AND c.item_id = q.id::text AND c.verdict NOT IN ('ok', 'unsure')) AS notes
        FROM questions q LEFT JOIN harness.question_watch w ON w.question_id = q.id WHERE q.id = ${id}::uuid` : [];
    if (!q) await settleItem(tx, r, 'gone', 'It is no longer in the game');
    else if (q.off !== null) await settleItem(tx, r, 'out', q.off);
    else if (q.status !== 'published') await settleItem(tx, r, 'gone', 'It is no longer in the game');
    else if (q.asked && q.doubts === 0) { const left = leftOver(r.kinds, true); await settleItem(tx, r, left ? 'person' : 'fine', left ?? 'Both checkers call it right'); }
    else if (q.asked && q.doubts >= 3) await settleItem(tx, r, 'person', q.notes ?? 'The checkers do not agree about it');
    else if (Date.now() - r.asked_at!.getTime() > CHECKER_DAYS * 86_400_000) await settleItem(tx, r, 'person', q.notes ?? `The Question Checker did not get to it in ${CHECKER_DAYS} days`);
  }
}

// ── everything else: a round of its own ────────────────────────────────────

/** How its game is played. A daily question says of itself which kind it is. */
const placeOf = (game: string, shelf: string, item: Pick<ShelfItem, 'id' | 'tags'>) =>
  READ_PLACES.find((p) => p.game === game && p.shelf === shelf && (!p.group || (shelf === 'types' ? item.tags.includes(TYPE_NAMES[p.group] ?? '') : item.id.startsWith(`${p.group}:`))));

/** The item as HQ shows it now, or null when it is not in the game any more. */
async function readItem(game: string, shelf: ShelfKey, itemId: string): Promise<ShelfItem | null> {
  if (!(GAME_SHELVES[game] ?? []).includes(shelf) || shelf === 'boards') return null;
  if (shelf !== 'days') return (await SHELVES[shelf].items(game, { page: 0, ids: [itemId] })).items.find((i) => i.id === itemId && i.live) ?? null;
  const { items } = await SHELVES.days.items(game, { page: 0, group: itemId.slice(0, 10) });
  return (READ_PLACES.some((p) => p.whole && p.game === game && p.shelf === shelf) ? asOne(items) : items).find((i) => i.id === itemId) ?? null;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** Pure: the item as one statement a checker calls true or false, so that the two answers can be compared like any other question's. */
export function statement(item: Pick<ShelfItem, 'title' | 'lines' | 'tags'>, about: string): string {
  const marked = new Set(item.lines.map((l) => l.mark)).size > 1;
  return [
    'Is everything in this item of a football game true and clear, and are its answers the right ones? Look up every name, number, club and date in it. Only a mistake of fact counts, or a wording with two meanings; not whether it is hard or dull.',
    about ? `How it is played: ${cut(about, 700)}` : '',
    item.tags.length ? `Labels: ${item.tags.join(', ')}` : '', `Item: ${cut(item.title.trim(), 500)}`,
    ...item.lines.slice(0, 60).map((l) => `- ${marked && l.mark === 'right' ? '[the right answer] ' : marked && l.mark === 'wrong' ? '[a wrong answer on purpose] ' : ''}${cut(l.text, 500)}`),
  ].filter(Boolean).join('\n');
}
const OPTIONS = ['Yes, all of it is right', 'No, something in it is wrong'] as const;
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Today's money, and the dearest a checker has been per question. A run that ended badly says it cost nothing: it counts as a whole one. */
export async function spentToday(db: Db): Promise<{ cents: number; perItem: number }> {
  const [row] = await db<Array<{ cents: number; per_item: number }>>`
    WITH runs AS (
      SELECT c.game, r.job_id, r.cost_cents, r.status, greatest(jsonb_array_length(c.asked), ${LEAST_PER_ROUND}::int) AS asked, r.started_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi' AS today
        FROM harness.content_rounds c JOIN harness.jobs j ON j.content_round_id = c.id AND j.kind = 'content_check' JOIN harness.runs r ON r.job_id = j.id WHERE c.created_at > now() - interval '30 days'),
    price AS (SELECT greatest(${ITEM_CENTS}::int, ceil(coalesce(max(x.per), 0))::int) AS per_item FROM (SELECT sum(cost_cents)::numeric / min(asked) AS per FROM runs GROUP BY job_id) x)
    SELECT p.per_item, coalesce((SELECT sum(CASE WHEN r.cost_cents > 0 OR r.status = 'succeeded' THEN r.cost_cents ELSE r.asked * p.per_item END) FROM runs r WHERE r.today AND r.game = ${GAME}), 0)::int AS cents FROM price p`;
  return { cents: row!.cents, perItem: row!.per_item };
}
/** Pure: how many questions the rest of the day's money pays for, both checkers at their dearest; 0 when not even a small round. */
export function affordable(want: number, spent: { cents: number; perItem: number }): number {
  const paid = Math.floor((DAY_CENTS - spent.cents) / (CHECKERS.length * spent.perItem));
  return paid < LEAST_PER_ROUND ? 0 : Math.min(want, paid);
}

/** Orders the next round, when none is open and neither the night's number nor the day's money is used up. */
async function startRound(tx: Db, rows: readonly ItemRow[], now: Date, since: Date): Promise<number> {
  const [state] = await tx<Array<{ open: boolean; tonight: number; active: number; paused: boolean }>>`
    SELECT coalesce(bool_or(status = 'checking'), false) AS open, coalesce(sum(jsonb_array_length(asked)) FILTER (WHERE created_at >= ${since}), 0)::int AS tonight,
           (SELECT count(*)::int FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) AND status = 'active') AS active, coalesce((SELECT paused FROM harness.settings LIMIT 1), false) AS paused
      FROM harness.content_rounds WHERE game = ${GAME}`;
  if (state!.open || state!.paused || state!.active < CHECKERS.length || state!.tonight >= ASKED_PER_NIGHT) return 0;
  const left = affordable(Math.min(PER_ROUND, ASKED_PER_NIGHT - state!.tonight), await spentToday(tx));
  if (left === 0) return 0;
  const salt = String(now.getTime());
  const asked: Given[] = [];
  const questions: J[] = [];
  for (const r of rows) {
    if (asked.length >= left) break;
    const item = await readItem(r.game, r.shelf, r.item_id);
    if (!item) { await settleItem(tx, r, 'gone', 'It is no longer in the game'); continue; }
    if (!item.title.trim()) { await settleItem(tx, r, 'person', 'HQ cannot show it as text, so the checkers cannot read it'); continue; }
    const place = placeOf(r.game, r.shelf, item);
    const text = statement(item, place?.about ?? '');
    const id = keyOf(r);
    const order = optionOrder(id, salt).filter((i) => i < 2);
    asked.push({ id, hash: hashOf(text), order, correctIndex: 0, game: r.game, shelf: r.shelf });
    questions.push({ id, category: place?.name ?? r.game, question: text, options: Object.fromEntries(order.map((o, i) => [LETTERS[i], OPTIONS[o]])), otherLanguages: {} });
    await tx`UPDATE harness.report_items SET title = ${item.title.trim().slice(0, 600)} WHERE ${same(r)}`;
  }
  if (asked.length === 0) return 0;
  const [round] = await tx<Array<{ id: string }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${tx.json(asked as never)}) RETURNING id`;
  for (const a of asked) await tx`UPDATE harness.report_items SET state = 'asked', asked_at = now(), decided_at = NULL, tries = tries + 1, round_id = ${round!.id} WHERE game = ${a.game} AND shelf = ${a.shelf} AND item_id = ${itemIdOf(a)}`;
  // (`line: 'bank'`: the checkers' ordinary work, whether or not Kick Off's own daily check is on. One attempt: a second would cost what was not held back.)
  for (const c of CHECKERS) await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, max_attempts, input)
    VALUES ('content_check', ${c.slug}, ${round!.id}, 4, 1, ${tx.json({ line: 'bank', checker: c.checker, today: new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10), questions } as never)})`;
  return asked.length;
}
const itemIdOf = (a: Pick<Given, 'id' | 'game' | 'shelf'>) => a.id.slice(a.game.length + a.shelf.length + 2);

/** The mark a person gives with the "Bad" button, in the reader's name. What follows from it is each game's own. */
async function markBad(tx: Db, game: string, shelf: ShelfKey, item: ShelfItem, kinds: readonly ReportKind[], why: string): Promise<void> {
  const home = shelf === 'duel' && item.id.includes(':') ? item.id.slice(0, item.id.indexOf(':')) : SAME_AS[game] ?? game;
  const reasons = kinds.includes('translation_wrong') && !kinds.includes('question_wrong') ? ['language', 'wrong'] : ['wrong'];
  await tx`
    INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id)
    VALUES (${home}, ${shelf}, ${item.id}, 'bad', ${reasons}::text[], ${why.slice(0, 500)}, ${item.title.trim().slice(0, 600)}, ${tx.json(item.lines.slice(0, 40) as never)}, ${item.tags}::text[], ${item.madeBy.slice(0, 160)}, 'Report Reader', ${REPORT_READER})
    ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE SET mark = 'bad', reasons = excluded.reasons, note = excluded.note, title = excluded.title, lines = excluded.lines, tags = excluded.tags,
      made_by = excluded.made_by, marked_at = now(), settled_by = NULL, settled_at = NULL`;
}

/** Pure: what a round says of one item. Out only when two makers' checkers both name a fault, each with evidence. */
export function wordOf(judged: ReadonlyArray<{ checker: string; model: string | null } & Judged>, standing: boolean, kinds: readonly ReportKind[]): { state: ItemState; said: string } {
  const objects = judged.filter((j) => j.verdict !== 'ok' && j.verdict !== 'unsure');
  if (objects.length >= CHECKERS.length && !standing) return { state: 'out', said: reasonOf(judged) };
  if (objects.length > 0) return { state: 'person', said: reasonOf(judged) };
  if (judged.some((j) => j.verdict === 'unsure')) return { state: 'person', said: 'The checkers could not find out' };
  const left = leftOver(kinds, false);
  return left ? { state: 'person', said: left } : { state: 'fine', said: 'Both checkers call it right' };
}

async function settleRound(round: Round): Promise<void> {
  await sql.begin(async (t: TransactionSql) => {
    const tx = t as unknown as Db;
    const [still] = await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE id = ${round.id} AND status = 'checking' FOR UPDATE`;
    if (!still) return;
    const answers = await tx<Array<{ checker: string; model: string | null; items: Answer[] }>>`SELECT checker, model, items FROM harness.content_round_answers WHERE round_id = ${round.id} ORDER BY checker`;
    const [dead] = answers.length < CHECKERS.length ? await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE content_round_id = ${round.id} AND status IN ('failed', 'cancelled') LIMIT 1` : [];
    if (answers.length < CHECKERS.length && !dead && !round.old) return;
    const trouble = answers.length < CHECKERS.length ? dead?.error ?? `no answer after ${GIVE_UP_HOURS} hours` : pairTrouble(answers);
    const rows = new Map((await tx<ItemRow[]>`SELECT game, shelf, item_id, kinds, players, tries, asked_at FROM harness.report_items WHERE round_id = ${round.id} AND state = 'asked' FOR UPDATE`).map((r) => [keyOf(r), r]));
    const again = async (r: ItemRow, why: string) => settleItem(tx, r, r.tries >= TRIES ? 'person' : 'waiting', why);
    if (trouble) {
      for (const r of rows.values()) await again(r, `The checkers did not finish: ${trouble}`);
      await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the round was given up', lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE content_round_id = ${round.id} AND status IN ('queued', 'running')`;
      await tx`UPDATE harness.content_rounds SET status = 'failed', error = ${trouble.slice(0, 500)}, finished_at = now() WHERE id = ${round.id}`;
      return;
    }
    const standing = standsIn(answers);
    const by = answers.map((a) => ({ checker: a.checker, model: a.model, of: new Map(a.items.map((i) => [i.id, i])) }));
    const count: Partial<Record<ItemState, number>> = {};
    for (const a of round.asked) {
      const r = rows.get(a.id);
      if (!r) continue;
      const item = await readItem(a.game, a.shelf, r.item_id);
      if (!item) { await settleItem(tx, r, 'gone', 'It is no longer in the game'); continue; }
      // Changed while it was asked about, or left out by a checker: the answers do not count.
      if (hashOf(statement(item, placeOf(a.game, a.shelf, item)?.about ?? '')) !== a.hash || by.some((b) => !b.of.has(a.id))) { await again(r, 'It changed, or a checker left it out'); continue; }
      const { state, said } = wordOf(by.map((b) => ({ checker: b.checker, model: b.model, ...judgeWithEvidence(a, twoWay(a, b.of.get(a.id))) })), standing, r.kinds);
      if (state === 'out') await markBad(tx, a.game, a.shelf, item, r.kinds, `Reported by ${r.players} ${r.players === 1 ? 'player' : 'players'}. ${said}`);
      await settleItem(tx, r, state, said);
      count[state] = (count[state] ?? 0) + 1;
    }
    await tx`UPDATE harness.content_rounds SET status = 'done', result = ${tx.json(count as never)}, finished_at = now() WHERE id = ${round.id}`;
    if (count.out) await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'warn', ${`Report Reader: ${count.out} reported ${count.out === 1 ? 'item was' : 'items were'} called wrong by both checkers and marked bad`})`;
  });
}

// ── what HQ shows and the answer check fetches ─────────────────────────────

export const answersQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) });
export const answersReadSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(BATCH) }).strict();

export interface ReportedAnswer { id: string; game: string; place: string; context: string; round: number | null; itemId: string | null; version: string | null; typed: string; subject: string | null; locale: string | null; players: number; at: string; ids: string[] }

export const playerReports = {
  /**
   * "My answer was right", the same answer to the same question once. The answer check fetches these and says which it has,
   * until none is left: all ids of one answer to it fit in one call back.
   */
  async answers(limit: number): Promise<{ answers: ReportedAnswer[] }> {
    const rows = await sql<Array<Omit<ReportedAnswer, 'at'> & { at: Date }>>`
      SELECT (array_agg(id ORDER BY created_at))[1] AS id, game, min(place) AS place, min(context) AS context, min(round)::int AS round, max(item_id) AS "itemId", max(content_version) AS version, min(typed) AS typed, max(subject) AS subject,
             min(locale) AS locale, count(DISTINCT coalesce(user_id, guest_id))::int AS players, min(created_at) AS at, array_agg(id) AS ids
        FROM (SELECT * FROM game_reports WHERE kind = 'answer_right' AND read_at IS NULL AND typed IS NOT NULL ORDER BY created_at LIMIT ${BATCH}) r
       GROUP BY game, coalesce(item_id, context), CASE WHEN item_id IS NULL OR shelf = 'boards' THEN round END, lower(typed) ORDER BY players DESC, at LIMIT ${limit}`;
    return { answers: rows.map((r) => ({ ...r, at: r.at.toISOString() })) };
  },

  async answersRead(ids: readonly string[]): Promise<{ read: number }> {
    return { read: (await sql`UPDATE game_reports SET read_at = now() WHERE id = ANY(${ids as string[]}::uuid[]) AND kind = 'answer_right' AND read_at IS NULL`).count };
  },

  /** For the page of refused answers: what waits, what was found, and the reports that name no item. */
  async summary() {
    const [counts] = await sql<Array<{ week: number; players: number; answers: number; old: number }>>`
      SELECT count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS week, count(DISTINCT coalesce(user_id, guest_id)) FILTER (WHERE created_at > now() - interval '7 days')::int AS players,
             count(*) FILTER (WHERE kind = 'answer_right' AND read_at IS NULL)::int AS answers, count(*) FILTER (WHERE source_ref IS NOT NULL)::int AS old FROM game_reports`;
    const states = await sql<Array<{ state: ItemState; n: number }>>`SELECT state, count(*)::int AS n FROM harness.report_items GROUP BY 1`;
    const items = await sql<Array<{ game: string; shelf: string; itemId: string; kinds: ReportKind[]; players: number; state: ItemState; title: string; said: string; lastAt: Date; comments: string[] }>>`
      SELECT game, shelf, item_id AS "itemId", kinds, players, state, title, said, last_at AS "lastAt",
             ARRAY(SELECT r.comment FROM game_reports r WHERE r.game = i.game AND r.shelf = i.shelf AND r.item_id = i.item_id AND r.comment IS NOT NULL ORDER BY r.created_at DESC LIMIT 3) AS comments
        FROM harness.report_items i
       ORDER BY CASE state WHEN 'person' THEN 0 WHEN 'out' THEN 1 WHEN 'asked' THEN 2 WHEN 'waiting' THEN 3 ELSE 4 END, players DESC, last_at DESC LIMIT 60`;
    const loose = await sql<Array<{ game: string; place: string; context: string; round: number | null; kind: ReportKind; typed: string | null; comment: string | null; at: Date }>>`
      SELECT game, place, context, round::int AS round, kind, typed, comment, created_at AS at FROM game_reports WHERE item_id IS NULL AND kind <> 'answer_right' AND (typed IS NOT NULL OR comment IS NOT NULL OR source_ref IS NULL) ORDER BY created_at DESC LIMIT 40`;
    return {
      on: makerIsOn(REPORT_READER), week: counts!.week, players: counts!.players, answersWaiting: counts!.answers, oldTaken: counts!.old,
      states: Object.fromEntries(states.map((s) => [s.state, s.n])), spentCents: (await spentToday(sql)).cents, dayCents: DAY_CENTS,
      items: items.map((i) => ({ ...i, lastAt: i.lastAt.toISOString() })), loose: loose.map((l) => ({ ...l, at: l.at.toISOString() })),
    };
  },

  /** Needs no agent and no switch. Who wrote a report and their words go after a while, read or not. That something was said of an item stays, and is still read; an old report is not copied again. */
  async tidy(): Promise<number> {
    const { count } = await sql`
      UPDATE game_reports SET user_id = NULL, guest_id = NULL, typed = NULL, comment = NULL,
             read_at = CASE WHEN kind = 'answer_right' OR item_id IS NULL THEN coalesce(read_at, now()) ELSE read_at END
       WHERE id IN (SELECT id FROM game_reports WHERE stored_at < now() - make_interval(days => ${FORGET_DAYS}) AND (user_id IS NOT NULL OR guest_id IS NOT NULL OR typed IS NOT NULL OR comment IS NOT NULL)
                     ORDER BY stored_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`;
    await sql`DELETE FROM game_reports WHERE id IN (SELECT id FROM game_reports WHERE created_at < now() - make_interval(days => ${KEEP_DAYS}) AND source_ref IS NULL LIMIT ${BATCH})`;
    return count;
  },

  /** A person's word on an item (a Good or Bad mark, wherever in HQ it was given) settles what players said of it. */
  async marked(games: readonly string[], shelf: string, itemId: string, mark: 'good' | 'bad', by: string): Promise<void> {
    await sql`
      UPDATE harness.report_items SET state = ${mark === 'bad' ? 'out' : 'fine'}, said = ${mark === 'bad' ? `${by} called it wrong` : `${by} called it fine`}, round_id = NULL, decided_at = now()
       WHERE shelf = ${shelf} AND item_id = ${itemId} AND (shelf = 'duel' OR game = ANY(${[...games]}::text[]))`;
    // Any bad mark keeps an item out of a game: a person who calls it fine takes the reader's own back.
    if (mark === 'good') await sql`DELETE FROM harness.content_marks WHERE member_id = ${REPORT_READER} AND shelf = ${shelf} AND item_id = ${itemId} AND game = ANY(${[...games]}::text[])`;
  },

  /** The loop's step. What was asked is settled at any hour; reading and asking is for the night, on one server at a time. */
  async runDue(now = new Date()): Promise<void> {
    const open = await sql<Round[]>`SELECT id, number, asked, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking'`;
    for (const round of open) await settleRound(round).catch((err: unknown) => logger.warn({ err, round: round.number }, 'Report Reader round not settled'));
    const { night, since } = nightOf(now);
    if (!night || !makerIsOn(REPORT_READER)) return;
    try {
      await sql.begin(async (t: TransactionSql) => {
        const tx = t as unknown as Db;
        await tx`SET LOCAL statement_timeout = '30s'`;
        const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${REPORT_READER})) AS got`;
        if (!lock!.got) return;
        const [first] = await tx<Array<{ yes: boolean }>>`SELECT NOT EXISTS (SELECT 1 FROM harness.makers WHERE id = ${REPORT_READER} AND last_ok_at >= ${since}) AS yes`;
        const old = first!.yes ? await takeOld(tx) : 0;
        const read = await groupReports(tx);
        await settleHanded(tx);
        const all = await waiting(tx, 200);
        const banks = await bankIds(tx, all);
        const ask: ItemRow[] = [], bank: ItemRow[] = [];
        for (const r of all) {
          const isBank = banks.has(keyOf(r));
          const why = forPerson(r.kinds, r.shelf, isBank);
          if (why) await settleItem(tx, r, 'person', why, (await readItem(r.game, r.shelf, r.item_id).catch(() => null))?.title);
          else (isBank ? bank : ask).push(r);
        }
        const handed = await handToChecker(tx, bank, banks, since);
        const asked = await startRound(tx, ask, now, since);
        await tx`DELETE FROM harness.content_rounds WHERE game = ${GAME} AND status <> 'checking' AND created_at < now() - make_interval(days => ${ROUNDS_KEPT_DAYS})`;
        if (first!.yes || read + handed + asked > 0) await reportMaker(REPORT_READER, { event: 'end', result: 'ok', says: `Read ${read} new and ${old} older reports. Asked the checkers about ${handed + asked} items.` }, now, tx);
      });
    } catch (error) {
      await reportMaker(REPORT_READER, { event: 'end', result: 'failed', says: 'It stopped on an error. Nothing was changed.' }, now);
      throw error;
    }
  },
};

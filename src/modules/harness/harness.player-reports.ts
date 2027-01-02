import { issueGroups } from './harness.report-evidence.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { keptText } from '../game-reports/game-reports.service.js';
import { COMMENT_MAX, NO_ITEM, TYPED_MAX, type ReportKind } from '../game-reports/game-reports.schemas.js';
import { hqService } from '../hq/hq.service.js';
import { contentHash, kickOffPoolId, kickOffStatPoolId } from '../room/content-checks.js';
import { CHECKERS, judgeWithEvidence, optionOrder, pairTrouble, reasonOf, standsIn, type Answer, type Asked, type Judged } from './harness.content-care.js';
import { countryItemOf, takeOutCountryDay } from './harness.days.out.js';
import { GAME_SHELVES, poolItems, SHELVES, TYPE_NAMES, type ShelfItem, type ShelfKey } from './harness.game-shelves.js';
import { GAME_CHECKS } from './harness.game-checks.js';
import { SAME_AS } from './harness.games.js';
import { makerIsOn, reportMaker } from './harness.maker-switches.js';
import { pairsMovedOn } from './harness.player-refusals.js';
import { claimOf, closeBy, complaintsOf, coverBy, nextOf, NOT_ABOUT, notAboutContent, notePressed, openAgain, outstandingOf, PASSED_ON, RIGHT, UNCHECKED, wordKey, type Complaint, type ReachOf, type WordClass, type WordItem } from './harness.player-complaints.js';
import { forPeople, isMatch, namesIn } from './harness.player-names.js';
import { askReaders, forgetReadings, readersToday, readingState, takeReadings, wordsOn, wordsSince } from './harness.player-words.js';
import { READ_PLACES } from './harness.quality-rules.js';
import { findDraftPicks, previewDraftPicks } from './harness.report-finder.js';
import { BY_RULE, PARKED, reopenRuled, ruleStep } from './harness.report-rules.js';
import { asOne } from './harness.quality.js';
import { changedAt, nightOf, REPORTED, twoWay } from './harness.question-checker.js';
import { closedQuestion } from './harness.question-repairs.js';
import { gaveWay } from './harness.rounds.js';

// The Report Reader: what players say is wrong (public.game_reports, the flag in every game) is read every night.
// "My answer was right" waits for the refused-answer check, which fetches it. The rest is put together per item:
//  - a question of the bank (or its Kick Off copy) goes first in the Question Checker's next round, which takes it off and
//    has it repaired when both of its checkers call it wrong;
//  - a question of Kick Off that nearly everybody gets wrong, or where most pick the same wrong option, goes the same way
//    without a report (takeStrange);
//  - anything else is asked in a round of its own, and one both checkers call wrong gets the "Bad" mark a person would give.
// Players never take anything out by themselves: two accounts are easily made. How many they are decides who is asked
// about first, and no agent that has tools sees what they wrote. While the policy reports.words.on is true an AI without tools
// reads every written report, at any hour (harness.player-words.ts). What players say is then kept one by one
// (harness.player-complaints.ts), an item is closed only when nothing of it is open, and everything has one day, not two.

type Db = typeof sql;
type J = Record<string, unknown>;
export const REPORT_READER = 'report-reader';
const GAME = 'player_reports';
const LETTERS = 'ABCD';
/** Older reports taken in a night, from the tables nobody read. */
export const OLD_PER_NIGHT = 400;
/** What players' answers say without a word: nearly nobody is right, or over half pick the same wrong option. */
const STRANGE = { answers: 30, right: 0.1, wrong: 0.5, perNight: 10 };
/** Bank questions put first in the Question Checker's rounds a night, of the 360 it asks about. */
const TO_CHECKER_PER_NIGHT = 60;
const PER_ROUND = 8;
const ASKED_PER_NIGHT = 40;
/** What the reader's own rounds may cost in a Georgian day (owner: $5). */
export const DAY_CENTS = 500;
/** The dearest a checker has been per question in a month of rounds. A dearer one counts from then on. */
export const ITEM_CENTS = 12.3;
/**
 * No checker can be told where to stop, so a round is held back for at this many times the dearest price, for both
 * checkers. One that still costs more than twice what was expected of it is the last of its night.
 */
export const SAFETY = 5;
const TOO_DEAR = 2;
/** A checker's run has a price of its own, however few questions it gets: fewer than this are counted as this many. */
const PRICED_AS = 4;
const LEAST_PER_ROUND = 2;
const NAMED_AT_ONCE = 40;
const GIVE_UP_HOURS = 6;
/** Rounds that came to nothing before an item waits for a person; days the checkers have for one, from the night it was read. */
const TRIES = 3;
const CHECKER_DAYS = 2;
/** The same while the words of players are read: then nothing waits for the night to be looked at for the first time. */
const CHECKER_DAYS_WITH_READERS = 1;
const tooLate = (days: number) => `The checkers did not get to it in ${days === 1 ? 'a day' : `${days} days`}`;
const NO_PICTURES = 'It has a picture, and the checkers see only text';
/** Nobody is asked about, or marks, the pair that stands there now. */
const MOVED_ON = 'This place has another pair since the report';
const OTHER_WORDS = 'Kick Off asks it in other words than the question bank, and the checkers read the bank';
/** Handed to a person at once; the rest a minute later. */
const LATE_AT_ONCE = 50;
/** New reports taken in at once, and answers handed out at once; the rest a minute later. */
export const BATCH = 500;
/** How long a report keeps who wrote it and their words, whoever has read it. */
export const FORGET_DAYS = 90;
const KEEP_DAYS = 365;
const ROUNDS_KEPT_DAYS = 90;
/** After this long a new report opens an item again that was called fine or left to a person, and one that was taken out. */
const AGAIN_DAYS = { fine: 30, person: 30, bug: 30, out: 2, gone: 2, byPerson: 30 } as const;

/** `strange`: no player said so, their answers did. */
type ItemKind = ReportKind | 'strange';
export type ItemState = 'waiting' | 'asked' | 'out' | 'fine' | 'person' | 'gone' | 'bug';
interface ItemRow { game: string; shelf: ShelfKey; item_id: string; state: ItemState; kinds: ItemKind[]; players: number; tries: number; asked_at: Date | null }
/** `cents`: what it was expected to cost, both checkers together. */
type Given = Asked & { game: string; shelf: ShelfKey; cents?: number };
interface Round { id: string; number: number; asked: Given[]; old: boolean }
const same = (r: Pick<ItemRow, 'game' | 'shelf' | 'item_id'>) => sql`game = ${r.game} AND shelf = ${r.shelf} AND item_id = ${r.item_id}`;
const keyOf = (r: { game: string; shelf: string; item_id: string }) => `${r.game}|${r.shelf}|${r.item_id}`;

/** The row as it was read, and not decided since: what a person says of an item is never written over. */
const asRead = (r: ItemRow) => sql`${same(r)} AND state = ${r.state} AND decided_at IS NULL`;

async function writeItem(db: Db, r: ItemRow, state: ItemState, said: string, title?: string, outWhy: string | null = null): Promise<void> {
  // (That it is out already holds for as long as it is open.)
  await db`UPDATE harness.report_items SET state = ${state}, said = ${said.slice(0, 600)}, title = coalesce(nullif(${title?.trim().slice(0, 600) ?? ''}, ''), title), round_id = NULL, out_why = CASE WHEN ${state === 'waiting' || state === 'person'} THEN coalesce(${outWhy?.slice(0, 600) ?? null}, out_why) END,
    decided_at = CASE WHEN ${state === 'waiting'} THEN NULL ELSE now() END, decided_by = NULL WHERE ${asRead(r)}`;
}
/** The one way to say what became of an item. While players' words are read it is closed only when nothing they say is open: what else there is goes on to whoever answers it. */
async function settleItem(tx: Db, r: ItemRow, state: ItemState, said = '', title?: string): Promise<void> {
  if (state === 'waiting' || state === 'asked') return writeItem(tx, r, state, said, title);
  const [item] = await tx<Array<{ out_why: string | null }>>`SELECT out_why FROM harness.report_items WHERE ${asRead(r)} FOR UPDATE`;
  if (!item) return;
  // A person has called it wrong, and what they had not seen is no reason to bring it back.
  if (!(await wordsOn(tx))) return state === 'fine' && item.out_why ? writeItem(tx, r, 'out', item.out_why, title) : writeItem(tx, r, state, said, title);
  await notePressed(tx, (rows) => reachOf(tx, rows), await wordsSince(tx), r);
  // The checkers never end an item as a fault of the app: that is the report rules' alone.
  const open = await closeBy(tx, r, state === 'bug' ? 'person' : state, said);
  const out = state === 'out' ? said || 'Both checkers call it wrong' : item.out_why;
  if (state === 'person') return writeItem(tx, r, 'person', said, title, out);
  if (open.again) {
    await writeItem(tx, r, 'waiting', '', title, out);
    await tx`UPDATE harness.report_items SET waiting_since = now(), tries = 0 WHERE ${same(r)}`;
  } else if (open.person) await writeItem(tx, r, 'person', `${said.slice(0, 300)}${/[.!?]$/.test(said) ? '' : '.'} Still open: ${open.person}`, title, out);
  else await writeItem(tx, r, state, said, title);
}

// ── older reports ──────────────────────────────────────────────────────────

interface OldRow {
  source_ref: string; game: string; place: string; context: string; round: number | null; shelf: string | null; item_id: string | null; content_version: string | null;
  kind: ReportKind; typed: string | null; comment: string | null; subject: string | null; locale: string | null; platform: string | null; user_id: string | null; guest_id: string | null; created_at: string;
}
const FEEDBACK_REF = "'feedback:' || f.id || ':' || extract(epoch FROM f.updated_at)";
const OLD = 'NOT EXISTS (SELECT 1 FROM game_reports g WHERE g.source_ref =';

/** The games with an "I was right" button of their own: the runs of their daily, and whether HQ keeps a day as one item. */
const WORD_GAMES = [
  { game: 'shared_player', key: 'shared-player', item: "CASE WHEN d.market = '' THEN d.day || ':' || w.round END" }, { game: 'tenable', key: 'tenable', item: "CASE WHEN d.market = '' THEN d.day || ':0' END" }, { game: 'darts501', key: 'darts501', item: "d.day || ':0'" },
  { game: 'name_chain', key: 'name-chain', item: null }, { game: 'grid_daily', key: 'grid-daily', item: null },
] as const;

/** Copies the next of the reports that were written where nobody reads them. The old tables stay as they are, and older phone apps still write to them. */
export async function takeOld(tx: Db, limit = OLD_PER_NIGHT): Promise<number> {
  const rows: OldRow[] = [];
  const room = () => limit - rows.length;
  // (Names of tables and columns come from the list above.)
  const daily = WORD_GAMES.map((g) => `
    SELECT 'wordgame:' || w.id AS source_ref, '${g.key}' AS game, 'daily' AS place, coalesce(d.day::text, w.context_id::text) AS context, w.round::int AS round,
           ${g.item ? `CASE WHEN (${g.item}) IS NOT NULL THEN 'days' END` : 'NULL'} AS shelf, ${g.item ?? 'NULL'} AS item_id, w.release_id AS content_version, w.typed, w.subject, w.user_id, w.guest_id, w.created_at
      FROM wordgame_reports w LEFT JOIN ${g.game}_runs d ON d.id = w.context_id WHERE w.game = '${g.game}' AND w.source = 'daily' AND ${OLD} 'wordgame:' || w.id)`);
  const played = `
    SELECT 'wordgame:' || w.id, replace(w.game, '_', '-'), 'room', w.context_id::text, w.round::int,
           CASE WHEN w.game NOT IN ('name_chain', 'grid_daily') AND c.item_ids[w.round + 1] IS NOT NULL THEN 'room' END,
           CASE WHEN w.game NOT IN ('name_chain', 'grid_daily') THEN w.game || ':' || c.item_ids[w.round + 1] END, w.release_id, w.typed, w.subject, w.user_id, w.guest_id, w.created_at
      FROM wordgame_reports w LEFT JOIN room_match_content c ON c.match_id = w.context_id WHERE w.source = 'room' AND ${OLD} 'wordgame:' || w.id)`;
  rows.push(...await tx.unsafe<OldRow[]>(`SELECT x.*, 'answer_right' AS kind, NULL AS comment, NULL AS locale, NULL AS platform, x.created_at::text AS created_at FROM (${[...daily, played].join(' UNION ALL ')}) x ORDER BY x.created_at LIMIT $1`, [limit]));
  if (room() > 0) rows.push(...await tx.unsafe<OldRow[]>(`
    SELECT 'grid:' || r.id AS source_ref, 'football-grid' AS game, 'match' AS place, a.match_id::text AS context, a.cell_index::int AS round, CASE WHEN a.cell_index IS NOT NULL THEN 'boards' END AS shelf, m.board_id || ':' || a.cell_index AS item_id,
           m.content_release_id::text AS content_version, 'answer_right' AS kind, a.submitted_text AS typed, NULL AS comment, NULL AS subject, a.locale, NULL AS platform, r.reporting_user_id AS user_id, NULL AS guest_id, r.created_at::text AS created_at
      FROM football_grid_missing_answer_reports r JOIN football_grid_attempts a ON a.id = r.attempt_id JOIN football_grid_matches m ON m.match_id = a.match_id
     WHERE r.status = 'open' AND ${OLD} 'grid:' || r.id) ORDER BY r.created_at LIMIT $1`, [room()]));
  // A comment left with few stars: what is wrong is in the words, and only a person can say what it is about. (A player who
  // writes another one changes the same row, so the time is part of its name here.)
  if (room() > 0) rows.push(...await tx.unsafe<OldRow[]>(`
    SELECT ${FEEDBACK_REF} AS source_ref, f.game, 'daily' AS place, 'rating' AS context, NULL AS round, NULL AS shelf, NULL AS item_id, NULL AS content_version, 'other' AS kind, NULL AS typed,
           f.comment, NULL AS subject, f.locale, f.platform, f.user_id, f.guest_id, f.updated_at::text AS created_at
      FROM game_feedback f WHERE f.rating <= 3 AND length(btrim(coalesce(f.comment, ''))) > 0 AND ${OLD} ${FEEDBACK_REF}) ORDER BY f.updated_at LIMIT $1`, [room()]));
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

/** What a row is known by until HQ has read its item. `r`: its reports, `k`: the item. */
const titleOf = (tx: Db) => tx`coalesce(max(r.subject), CASE WHEN k.shelf <> ${NO_ITEM} THEN '' WHEN min(r.context) = 'rating' THEN 'A comment left with few stars' ELSE
             CASE min(r.place) WHEN 'daily' THEN 'The day ' || min(r.context) WHEN 'solo' THEN 'A game played alone, ' || left(min(r.context), 8) ELSE 'A match, ' || left(min(r.context), 8) END || coalesce(', round ' || (min(r.round) + 1), '') END)`;

/** Nobody decided it, or a rule did (harness.report-rules.ts): not a person's word. `i`: the item. */
const byMachine = (tx: Db) => tx`(i.decided_by IS NULL OR starts_with(i.decided_by, ${BY_RULE}))`;

/** Adds what is new, the oldest first, to the items it is about. Returns how many reports it read. */
export async function groupReports(tx: Db, limit = BATCH, withReaders = false): Promise<number> {
  const fresh = await tx<Array<{ game: string; shelf: string; item_id: string; pressed: boolean }>>`
    UPDATE game_reports SET read_at = now() WHERE id IN (SELECT id FROM game_reports WHERE read_at IS NULL AND kind <> 'answer_right' ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING game, coalesce(shelf, ${NO_ITEM}) AS shelf, about AS item_id, (NOT ${withReaders} OR kind <> 'other' OR comment IS NULL) AND NOT EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.report_id = game_reports.id) AS pressed`;
  // (What is only written opens an item when it is read, and only if somebody has to answer it. What a person answered before it was grouped opens none.)
  const items = [...new Map(fresh.map((f) => [keyOf(f), { game: f.game, shelf: f.shelf, item_id: f.item_id, pressed: fresh.some((x) => x.pressed && keyOf(x) === keyOf(f)) }])).values()];
  // What was decided is opened again by a new kind of complaint, or after a while. What a person said: after a while only. What
  // was closed for its words alone says nothing of the question, so any new report opens it.
  const again = tx`(i.state NOT IN ('waiting', 'asked') AND EXISTS (SELECT 1 FROM jsonb_to_recordset(${tx.json(items as never)}) AS p(game text, shelf text, item_id text, pressed boolean) WHERE p.pressed AND p.game = i.game AND p.shelf = i.shelf AND p.item_id = i.item_id) AND ((${byMachine(tx)} AND (NOT excluded.kinds <@ i.kinds OR i.said IN (${NOT_ABOUT}, ${PASSED_ON}))) OR i.decided_at < now() - make_interval(days =>
    CASE WHEN NOT ${byMachine(tx)} THEN ${AGAIN_DAYS.byPerson}::int WHEN i.state = 'fine' THEN ${AGAIN_DAYS.fine}::int WHEN i.state = 'person' THEN ${AGAIN_DAYS.person}::int WHEN i.state = 'bug' THEN ${AGAIN_DAYS.bug}::int WHEN i.state = 'out' THEN ${AGAIN_DAYS.out}::int ELSE ${AGAIN_DAYS.gone}::int END)))`;
  // What was said before is over then, unless it still waited for a person: that nobody has answered.
  const over = tx`(${again} AND (i.state <> 'person' OR i.decided_by IS NOT NULL))`;
  if (items.length > 0) await tx`
    INSERT INTO harness.report_items AS i (game, shelf, item_id, title, kinds, players, first_at, last_at, waiting_since)
    SELECT k.game, k.shelf, k.item_id,
           ${titleOf(tx)},
           array_agg(DISTINCT r.kind), greatest(count(DISTINCT coalesce(r.user_id, r.guest_id)), 1)::int, min(r.created_at), max(r.created_at), now()
      FROM game_reports r JOIN jsonb_to_recordset(${tx.json(items as never)}) AS k(game text, shelf text, item_id text) ON k.game = r.game AND k.item_id = r.about AND k.shelf = coalesce(r.shelf, ${NO_ITEM})
     WHERE r.kind <> 'answer_right' GROUP BY 1, 2, 3
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET kinds = excluded.kinds || CASE WHEN 'strange' = ANY(i.kinds) THEN ARRAY['strange'] ELSE '{}'::text[] END, players = greatest(i.players, excluded.players), last_at = excluded.last_at, title = coalesce(nullif(i.title, ''), excluded.title),
      state = CASE WHEN ${again} THEN 'waiting' ELSE i.state END, tries = CASE WHEN ${again} THEN 0 ELSE i.tries END, waiting_since = CASE WHEN ${again} THEN now() ELSE i.waiting_since END,
      words_since = CASE WHEN ${over} THEN now() ELSE i.words_since END, out_why = CASE WHEN ${over} THEN NULL ELSE i.out_why END,
      decided_at = CASE WHEN ${again} THEN NULL ELSE i.decided_at END, decided_by = CASE WHEN ${again} THEN NULL ELSE i.decided_by END`;
  return fresh.length;
}

/** What the check of refused answers may have: refusals the game confirmed as the report came in, those our own records have (passed on by us), and reports from before that was noted. */
const PROVED = (db: Db) => db`refusal_checked IS DISTINCT FROM false`;
/** "My answer was right" where no game was asked. While the words of players are read, it is no refusal but a claim: a person looks at it, and that check never gets it. */
async function takeUnproved(tx: Db): Promise<number> {
  const rows = await tx<Array<WordItem & { id: string; typed: string }>>`
    UPDATE game_reports SET read_at = now() WHERE id IN (SELECT id FROM game_reports WHERE read_at IS NULL AND kind = 'answer_right' AND NOT ${PROVED(tx)} AND typed IS NOT NULL ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING id, game, coalesce(shelf, ${NO_ITEM}) AS shelf, about AS item_id, typed`;
  if (rows.length === 0) return 0;
  await tx`
    INSERT INTO harness.report_items AS i (game, shelf, item_id, title, kinds, players, first_at, last_at, waiting_since)
    SELECT k.game, k.shelf, k.item_id, ${titleOf(tx)}, ARRAY['answer_right'], greatest(count(DISTINCT coalesce(r.user_id, r.guest_id)), 1)::int, min(r.created_at), max(r.created_at), now()
      FROM jsonb_to_recordset(${tx.json(rows as never)}) AS k(id uuid, game text, shelf text, item_id text) JOIN game_reports r ON r.id = k.id GROUP BY 1, 2, 3
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET players = greatest(i.players, excluded.players), last_at = greatest(i.last_at, excluded.last_at), kinds = CASE WHEN 'answer_right' = ANY(i.kinds) THEN i.kinds ELSE i.kinds || excluded.kinds END`;
  await tx`INSERT INTO harness.report_complaints (game, shelf, item_id, report_id, class, route, why, name)
    SELECT k.game, k.shelf, k.item_id, k.id, 'answer_refused', 'person', ${UNCHECKED}, k.typed FROM jsonb_to_recordset(${tx.json(rows as never)}) AS k(id uuid, game text, shelf text, item_id text, typed text) ON CONFLICT DO NOTHING`;
  return rows.length;
}

/**
 * Kick Off questions whose answers look wrong, the strangest first. Each is taken once: when the checkers call it right it
 * is only hard, and one that is changed is asked again by the checkers anyway. What a person said of it stands.
 */
export async function takeStrange(tx: Db): Promise<number> {
  return (await tx`
    WITH strange AS (
      SELECT p.item_id FROM room_pool p JOIN room_item_crowd c ON c.game = p.game AND c.item_id = p.item_id
       CROSS JOIN LATERAL (SELECT (p.payload->>'correctIndex')::int + 1 AS at) k
       CROSS JOIN LATERAL (SELECT sum(n)::float8 AS n, sum(n) FILTER (WHERE i = k.at) AS good, max(n) FILTER (WHERE i <> k.at) AS bad FROM unnest(c.picks) WITH ORDINALITY u(n, i)) a
       WHERE p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY['mcq'] AND a.n >= ${STRANGE.answers} AND (a.good < a.n * ${STRANGE.right}::float8 OR a.bad > a.n * ${STRANGE.wrong}::float8)
         AND NOT EXISTS (SELECT 1 FROM harness.report_items i WHERE i.game = 'zone-match' AND i.shelf = 'kickoff' AND i.item_id = p.item_id AND ('strange' = ANY(i.kinds) OR i.decided_by IS NOT NULL))
         AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = ${homeOf('zone-match', 'kickoff', '')} AND m.shelf = 'kickoff' AND m.item_id = p.item_id AND m.mark = 'good' AND m.member_id <> ${REPORT_READER})
       ORDER BY a.good / a.n, p.item_id LIMIT ${STRANGE.perNight})
    INSERT INTO harness.report_items AS i (game, shelf, item_id, kinds, players, first_at, last_at, waiting_since)
    SELECT 'zone-match', 'kickoff', item_id, ARRAY['strange'], 0, now(), now(), now() FROM strange
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET kinds = i.kinds || excluded.kinds, last_at = now(),
      state = CASE WHEN i.state = 'fine' THEN 'waiting' ELSE i.state END, tries = CASE WHEN i.state = 'fine' THEN 0 ELSE i.tries END, waiting_since = CASE WHEN i.state = 'fine' THEN now() ELSE i.waiting_since END, decided_at = CASE WHEN i.state = 'fine' THEN NULL ELSE i.decided_at END
      WHERE i.decided_by IS NULL`).count;
}

const CAN_BE_WRONG: readonly ItemKind[] = ['strange', 'question_wrong', 'translation_wrong', 'picture_or_name_wrong'];
/** Pure: whether the checkers can say something about it, or why it is for a person. `bank`: they see every language of it. */
export function forPerson(kinds: readonly ItemKind[], shelf: string, bank: boolean): string | null {
  if (shelf === NO_ITEM) return 'We only know where it was played: read what the player wrote, or look at that day or match';
  if (shelf === 'boards') return 'Two clues of a Tic Tac Toe board: look at them, and at the names it takes';
  if (!kinds.some((k) => CAN_BE_WRONG.includes(k))) return 'Players say something else is wrong with it';
  if (shelf === 'packs') return 'A footballer in a pack: look at his club, his name and his picture';
  if (!bank && !kinds.some((k) => k !== 'translation_wrong' && CAN_BE_WRONG.includes(k))) return 'Players say a translation is wrong. The checkers are shown its English only';
  return null;
}
/** Pure: what stays open when both checkers call the words right. */
export function leftOver(kinds: readonly ItemKind[], bank: boolean): string | null {
  if (kinds.includes('picture_or_name_wrong')) return 'Both checkers call the words right. Look at the picture and the names';
  if (kinds.includes('other')) return 'Both checkers call the words right. They were not told what players wrote or that something else is wrong: read it';
  return kinds.includes('translation_wrong') && !bank ? 'Both checkers call the English right. Look at the translations' : null;
}

/** What it is reported for. What a player wrote himself no checker sees, so it stays open like "something else". */
async function openKinds(tx: Db, r: ItemRow): Promise<ItemKind[]> {
  const [row] = await tx<Array<{ wrote: boolean }>>`SELECT EXISTS (SELECT 1 FROM game_reports WHERE game = ${r.game} AND about = ${r.item_id} AND coalesce(shelf, ${NO_ITEM}) = ${r.shelf} AND kind <> 'answer_right' AND comment IS NOT NULL) AS wrote`;
  return row!.wrote ? [...r.kinds, 'other'] : r.kinds;
}

/** What stays open when both checkers call it right, as long as nobody reads the words; then each complaint says so for itself. */
const left = async (tx: Db, r: ItemRow, bank: boolean): Promise<string | null> => (await wordsOn(tx) ? null : leftOver(await openKinds(tx, r), bank));

/** The games whose refused answers are checked every day. A choice of answers is never refused. */
const typedGame = (r: WordItem, bank: boolean) => !bank && r.shelf !== 'kickoff' && r.shelf !== 'bank' && (GAME_CHECKS[homeOf(r.game, r.shelf, r.item_id)]?.typed?.length ?? 0) > 0;
/** Who can answer what is said of these items. */
async function reachOf(tx: Db, items: readonly WordItem[]): Promise<ReachOf> {
  const banks = await bankIds(tx, items);
  return (r) => { const bank = banks.has(wordKey(r)); return { bank, typed: typedGame(r, bank), why: forPerson(['question_wrong'], r.shelf, bank) }; };
}

// ── questions of the bank: the Question Checker's ──────────────────────────

/** The bank question behind an item, where there is one: itself, or the one its Kick Off copy was made from. */
async function bankIds(db: Db, rows: readonly WordItem[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const own = rows.filter((r) => r.shelf === 'bank' || r.shelf === 'types');
  if (own.length > 0) {
    const ids = own.map((r) => r.item_id).filter((id) => z.string().uuid().safeParse(id).success);
    const asked = new Set((await db<Array<{ id: string }>>`SELECT id FROM questions WHERE id = ANY(${ids}::uuid[]) AND type IN ('mcq_single', 'true_false')`).map((q) => q.id));
    for (const r of own) if (asked.has(r.item_id)) out.set(wordKey(r), r.item_id);
  }
  const copies = rows.filter((r) => r.shelf === 'kickoff');
  if (copies.length > 0) {
    const ids = copies.map((r) => r.item_id);
    const found = await db<Array<{ id: string; pool: string; stat: string }>>`
      SELECT id, pool, stat FROM (SELECT q.id, ${kickOffPoolId(sql`q.id`)} AS pool, ${kickOffStatPoolId(sql`q.id`)} AS stat FROM questions q WHERE q.type = 'mcq_single') x WHERE pool = ANY(${ids}::text[]) OR stat = ANY(${ids}::text[])`;
    for (const r of copies) { const q = found.find((f) => f.pool === r.item_id || f.stat === r.item_id); if (q) out.set(wordKey(r), q.id); }
  }
  return out;
}

/** What waited too long: a person's, and nobody else's any more. */
const late = (days: number) => sql`coalesce(waiting_since, first_at) < now() - make_interval(days => ${days})`;

/** Held until the night's step ends, so that a person who decides meanwhile has the last word; one being decided now is left out. */
const waiting = (db: Db, limit: number, days: number) => db<ItemRow[]>`
  SELECT game, shelf, item_id, state, kinds, players, tries, asked_at FROM harness.report_items WHERE state = 'waiting' AND decided_at IS NULL AND NOT ${late(days)} ORDER BY least(players, 2) DESC, tries, players DESC, first_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`;

/**
 * `live`: a game can deal it. One for a single country as long as nobody has taken it out there, or its Kick Off topic is open. Its gate itself is not asked: on
 * spot_check a report shuts it, and the report would then throw itself away.
 */
interface BankQuestion { status: string; live: boolean; title: string; picture: boolean; doubts: number; askedAt: Date | null; offAt: Date | null; offReason: string | null; objections: string | null; kept: boolean; agreed: boolean; copied: boolean }
/**
 * A bank question as it reads now, and what was said of exactly these words: `kept` by a person, `agreed` by checkers of two makers. `copied`:
 * the reported item is the question itself, or a Kick Off copy with the same words. Nobody rewrites it before the step ends.
 */
async function bankQuestion(tx: Db, id: string | undefined, r: ItemRow): Promise<BankQuestion | null> {
  const [q] = id ? await tx<Array<Omit<BankQuestion, 'kept' | 'agreed' | 'copied'> & Parameters<typeof closedQuestion>[0]>>`
    SELECT q.category_id, q.prompt, qp.payload->'options' AS options, q.status, q.status = 'published' AND (q.visibility = 'public' OR q.visibility = 'local' AND EXISTS (SELECT 1 FROM daily_home_items h WHERE h.question_id = q.id AND h.out_at IS NULL
             UNION ALL SELECT 1 FROM harness.local_topics t JOIN categories c ON c.id = t.category_id AND c.is_active WHERE t.category_id = q.category_id AND t.state = 'open')) AS live, left(coalesce(q.prompt->>'en', ''), 600) AS title, qp.payload ? 'image' AS picture,
           coalesce(w.doubts, 0)::int AS doubts, w.asked_at AS "askedAt", w.off_at AS "offAt", w.off_reason AS "offReason",
           (SELECT string_agg(c.note, ' · ') FROM content_checks c WHERE c.game = 'bank' AND c.item_id = q.id::text AND c.verdict NOT IN ('ok', 'unsure')) AS objections
      FROM questions q JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN harness.question_watch w ON w.question_id = q.id WHERE q.id = ${id}::uuid FOR SHARE OF q, qp` : [];
  if (!q) return null;
  const words = closedQuestion(q);
  const hash = words && contentHash({ ...words });
  const [copy] = r.shelf === 'kickoff' ? await tx<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE game = 'zone_match' AND item_id = ${r.item_id} FOR SHARE` : [];
  const said = hash ? await tx<Array<{ checker: string; model: string | null }>>`SELECT checker, model FROM content_checks WHERE game = 'bank' AND item_id = ${id!} AND verdict = 'ok' AND content_hash = ${hash}` : [];
  const checkers = said.filter((c) => c.checker !== 'person');
  return { ...q, kept: checkers.length < said.length, agreed: checkers.length === CHECKERS.length && !standsIn(checkers) && !pairTrouble(checkers),
    copied: r.shelf !== 'kickoff' || (copy !== undefined && contentHash({ ...copy.payload, category: { id: q.category_id } }) === hash) };
}

/** Puts reported bank questions first in the checker's turn, where a question one checker doubted stands. */
export async function handToChecker(tx: Db, rows: readonly ItemRow[], banks: ReadonlyMap<string, string>, since: Date): Promise<number> {
  const [state] = await tx<Array<{ on: boolean; tonight: number }>>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'content_check.bank.on'), false) AS on,
           (SELECT count(*)::int FROM harness.report_items WHERE asked_at >= ${since} AND round_id IS NULL AND shelf IN ('bank', 'types', 'kickoff')) AS tonight`;
  if (!state!.on) return 0;
  let handed = 0;
  for (const r of rows.slice(0, Math.max(0, TO_CHECKER_PER_NIGHT - state!.tonight))) {
    const id = banks.get(keyOf(r))!;
    const q = await bankQuestion(tx, id, r);
    if (!q?.live) { await settleItem(tx, r, 'gone', 'It is no longer in the game'); continue; }
    // The Question Checker would take it off against that person's word.
    const who = await calledFine(tx, r);
    const why = who ? `${who} called it fine before` : q.picture ? NO_PICTURES : !q.copied ? OTHER_WORDS : q.kept ? 'A person kept it before, exactly as it reads now' : q.doubts >= 3 ? 'The Question Checker could not agree about it before' : null;
    if (why) { await settleItem(tx, r, 'person', why, q.title); continue; }
    await tx`
      INSERT INTO harness.question_watch AS w (question_id, asked_at, seen_at, doubts)
      SELECT q.id, ${REPORTED}, ${changedAt()}, 1 FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid
      ON CONFLICT (question_id) DO UPDATE SET asked_at = excluded.asked_at, doubts = greatest(w.doubts, 1)`;
    await tx`UPDATE harness.report_items SET state = 'asked', asked_at = now(), decided_at = NULL, round_id = NULL, title = ${q.title} WHERE ${asRead(r)}`;
    handed += 1;
  }
  return handed;
}

/** What has waited too long goes to a person, the oldest first: the checker is off, the money is spent, or too much was reported. */
async function lateToPerson(tx: Db, days: number, withReaders: boolean): Promise<void> {
  if (withReaders) {
    const rows = await tx<ItemRow[]>`SELECT game, shelf, item_id, state, kinds, players, tries, asked_at FROM harness.report_items WHERE state = 'waiting' AND decided_at IS NULL AND ${late(days)}
      ORDER BY coalesce(waiting_since, first_at) LIMIT ${LATE_AT_ONCE} FOR UPDATE SKIP LOCKED`;
    for (const r of rows) await settleItem(tx, r, 'person', tooLate(days));
    return;
  }
  await tx`
    UPDATE harness.report_items SET state = 'person', said = ${tooLate(days)}, round_id = NULL, decided_at = now(), decided_by = NULL
     WHERE (game, shelf, item_id) IN (SELECT game, shelf, item_id FROM harness.report_items WHERE state = 'waiting' AND decided_at IS NULL AND ${late(days)}
                                       ORDER BY coalesce(waiting_since, first_at) LIMIT ${LATE_AT_ONCE} FOR UPDATE SKIP LOCKED)`;
}

/** Of Played for Both: what was reported is not what stands there any more, so it is a person's, with the clubs it was about. */
async function movedToPerson(tx: Db): Promise<void> {
  const moved = await pairsMovedOn(tx);
  if (moved.size === 0) return;
  const rows = await tx<ItemRow[]>`SELECT game, shelf, item_id, state, kinds, players, tries, asked_at FROM harness.report_items WHERE game = 'shared-player' AND shelf = 'days' AND item_id = ANY(${[...moved.keys()]}::text[]) AND state = 'waiting' AND decided_at IS NULL FOR UPDATE SKIP LOCKED`;
  for (const r of rows) await settleItem(tx, r, 'person', `${MOVED_ON}. It was about ${moved.get(r.item_id)!}, which players of a country's day still have`, moved.get(r.item_id)!);
}

type Handed = ItemRow & { late: boolean };
/** What was handed to the Question Checker and waits for its word. */
const handedOn = (tx: Db, days: number) => tx<Handed[]>`SELECT game, shelf, item_id, state, kinds, players, tries, asked_at, ${late(days)} AS late FROM harness.report_items WHERE state = 'asked' AND round_id IS NULL AND decided_at IS NULL ORDER BY item_id FOR UPDATE SKIP LOCKED`;
/** What it has said since of these. */
async function settleHanded(tx: Db, rows: readonly Handed[], banks: ReadonlyMap<string, string>, days: number): Promise<void> {
  for (const r of rows) {
    const q = await bankQuestion(tx, banks.get(keyOf(r)), r);
    const since = (at: Date | null | undefined) => Boolean(at && at > r.asked_at!);
    if (q && since(q.offAt)) await settleItem(tx, r, 'out', q.offReason ?? '');
    else if (q?.status !== 'published') await settleItem(tx, r, 'gone', 'It is no longer in the game');
    else if (q.picture || !q.copied) await settleItem(tx, r, 'person', q.picture ? NO_PICTURES : OTHER_WORDS);
    // It had its turn and nobody objects: that alone is no yes.
    else if (since(q.askedAt) && q.doubts === 0) {
      const open = q.agreed ? await left(tx, r, true) : 'Not both checkers could say that it is right';
      await settleItem(tx, r, open ? 'person' : 'fine', open ?? RIGHT);
    } else if (since(q.askedAt) && q.doubts >= 3) await settleItem(tx, r, 'person', q.objections ?? 'The checkers do not agree about it');
    else if (r.late) await settleItem(tx, r, 'person', q.objections ?? tooLate(days));
  }
}

// ── everything else: a round of its own ────────────────────────────────────

/** How its game is played. A daily question says of itself which kind it is. */
const placeOf = (game: string, shelf: string, item: Pick<ShelfItem, 'id' | 'tags'>) =>
  READ_PLACES.find((p) => p.game === game && p.shelf === shelf && (!p.group || (shelf === 'types' ? item.tags.includes(TYPE_NAMES[p.group] ?? '') : item.id.startsWith(`${p.group}:`))));

/** A pair or a list of a country's day, read like one of the friends' pool. Null: nobody can start that day any more. */
async function readCountryItem(game: string, itemId: string, { day, market, part }: { day: string; market: string; part: number }): Promise<ShelfItem | null> {
  if (game !== 'shared-player' && game !== 'tenable') return null;
  const [r] = await sql<Array<{ payload: unknown; made: Date }>>`
    SELECT ${game === 'tenable' ? sql`d.content` : sql`(SELECT p->'pair' FROM jsonb_array_elements(d.content->'pairs') AS p WHERE (p->>'at')::int = ${part})`} AS payload, d.created_at AS made
      FROM daily_country_days d WHERE d.game = ${game} AND d.market = ${market} AND d.day = ${day}::date AND d.out_at IS NULL`;
  const [item] = r?.payload ? await poolItems([{ game: game.replace('-', '_'), item_id: itemId, difficulty: '', enabled: true, payload: r.payload, tags: [], created_at: r.made, total: 1 }]) : [];
  return item ? { ...item, id: itemId, tags: [`The day of ${market.toUpperCase()}`] } : null;
}

/** The item as HQ shows it now, or null when it is not in the game any more. */
async function readItem(game: string, shelf: ShelfKey, itemId: string): Promise<ShelfItem | null> {
  if (!(GAME_SHELVES[game] ?? []).includes(shelf) || shelf === 'boards') return null;
  const own = countryItemOf(shelf, itemId);
  if (own) return readCountryItem(game, itemId, own);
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

/** Today's money, and the dearest a checker has been per question. A run that ended badly says it cost nothing: it counts as what was held back for it. */
export async function spentToday(db: Db): Promise<{ cents: number; perItem: number }> {
  const [row] = await db<Array<{ cents: number; per_item: number }>>`
    WITH runs AS (
      SELECT c.game, r.job_id, r.cost_cents, r.status, jsonb_array_length(c.asked) AS asked, r.started_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi' AS today
        FROM harness.content_rounds c JOIN harness.jobs j ON j.content_round_id = c.id AND j.kind = 'content_check' JOIN harness.runs r ON r.job_id = j.id WHERE c.created_at > now() - interval '30 days'),
    price AS (SELECT greatest(${ITEM_CENTS}::float8, coalesce(max(x.per), 0)) AS per_item FROM (SELECT sum(cost_cents)::float8 / greatest(min(asked), ${PRICED_AS}::int) AS per FROM runs GROUP BY job_id) x)
    SELECT p.per_item, coalesce((SELECT ceil(sum(CASE WHEN r.cost_cents > 0 OR r.status = 'succeeded' THEN r.cost_cents ELSE r.asked * p.per_item * ${SAFETY}::int END)) FROM runs r WHERE r.today AND r.game = ${GAME}), 0)::int AS cents FROM price p`;
  return { cents: row!.cents, perItem: row!.per_item };
}
/** Pure: how many questions the rest of the day's money pays for, both checkers at several times their dearest; 0 when not even a small round. */
export function affordable(want: number, spent: { cents: number; perItem: number }): number {
  const paid = Math.floor((DAY_CENTS - spent.cents) / (CHECKERS.length * spent.perItem * SAFETY));
  return paid < LEAST_PER_ROUND ? 0 : Math.min(want, paid);
}

/** Whether a round of this night cost far more than was expected of it: then prices have changed, and a person should see that first. */
async function tooDear(db: Db, since: Date): Promise<boolean> {
  const [row] = await db<Array<{ yes: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM harness.content_rounds c WHERE c.game = ${GAME} AND c.created_at >= ${since}
      AND (SELECT coalesce(sum(r.cost_cents), 0) FROM harness.jobs j JOIN harness.runs r ON r.job_id = j.id WHERE j.content_round_id = c.id)
        > ${TOO_DEAR}::int * (SELECT sum((a ->> 'cents')::float8) FROM jsonb_array_elements(c.asked) a)) AS yes`;
  return row!.yes;
}

/** Orders the next round, when none is open and neither the night's number nor the day's money is used up. */
async function startRound(tx: Db, rows: readonly ItemRow[], now: Date, since: Date, said: ReadonlyMap<string, Complaint[]> | null): Promise<number> {
  const [state] = await tx<Array<{ open: boolean; tonight: number; active: number; paused: boolean }>>`
    SELECT coalesce(bool_or(status = 'checking'), false) AS open, coalesce(sum(jsonb_array_length(asked)) FILTER (WHERE created_at >= ${since}), 0)::int AS tonight,
           (SELECT count(*)::int FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) AND status = 'active') AS active, coalesce((SELECT paused FROM harness.settings LIMIT 1), false) AS paused
      FROM harness.content_rounds WHERE game = ${GAME}`;
  if (state!.open || state!.paused || state!.active < CHECKERS.length || state!.tonight >= ASKED_PER_NIGHT) return 0;
  const spent = await spentToday(tx);
  const left = affordable(Math.min(PER_ROUND, ASKED_PER_NIGHT - state!.tonight), spent);
  if (left === 0 || await tooDear(tx, since)) return 0;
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
    const claim = claimOf(said?.get(id), item);
    questions.push({ id, category: place?.name ?? r.game, question: claim ? `${text}\n${claim}` : text, options: Object.fromEntries(order.map((o, i) => [LETTERS[i], OPTIONS[o]])), otherLanguages: {} });
    await tx`UPDATE harness.report_items SET title = ${item.title.trim().slice(0, 600)} WHERE ${same(r)}`;
  }
  if (asked.length === 0) return 0;
  for (const a of asked) a.cents = Math.round((CHECKERS.length * spent.perItem * Math.max(asked.length, PRICED_AS) * 100) / asked.length) / 100;
  const [round] = await tx<Array<{ id: string }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${tx.json(asked as never)}) RETURNING id`;
  for (const a of asked) await tx`UPDATE harness.report_items SET state = 'asked', asked_at = now(), decided_at = NULL, tries = tries + 1, round_id = ${round!.id} WHERE game = ${a.game} AND shelf = ${a.shelf} AND item_id = ${itemIdOf(a)} AND state = 'waiting' AND decided_at IS NULL`;
  // (`line: 'bank'`: the checkers' ordinary work, whether or not Kick Off's own daily check is on. One attempt: a second would cost what was not held back.)
  for (const c of CHECKERS) await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, max_attempts, input)
    VALUES ('content_check', ${c.slug}, ${round!.id}, 4, 1, ${tx.json({ line: 'bank', checker: c.checker, today: new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10), questions } as never)})`;
  return asked.length;
}
const itemIdOf = (a: Pick<Given, 'id' | 'game' | 'shelf'>) => a.id.slice(a.game.length + a.shelf.length + 2);

/** The game HQ keeps an item's marks under. */
const homeOf = (game: string, shelf: string, itemId: string): string => (shelf === 'duel' && itemId.includes(':') ? itemId.slice(0, itemId.indexOf(':')) : SAME_AS[game] ?? game);

/** Who called it fine, whether or not anybody had reported it by then. */
async function calledFine(tx: Db, r: ItemRow): Promise<string | null> {
  const [row] = await tx<Array<{ member: string }>>`
    SELECT member FROM harness.content_marks WHERE game = ${homeOf(r.game, r.shelf, r.item_id)} AND shelf = ${r.shelf} AND item_id = ${r.item_id} AND mark = 'good' AND member_id <> ${REPORT_READER} ORDER BY marked_at DESC LIMIT 1`;
  return row?.member ?? null;
}

/** The mark a person gives with the "Bad" button, in the reader's name. What follows from it is each game's own. */
async function markBad(tx: Db, game: string, shelf: ShelfKey, item: ShelfItem, kinds: readonly ItemKind[], why: string): Promise<void> {
  const reasons = kinds.includes('translation_wrong') && !kinds.includes('question_wrong') ? ['language', 'wrong'] : ['wrong'];
  await tx`
    INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id)
    VALUES (${homeOf(game, shelf, item.id)}, ${shelf}, ${item.id}, 'bad', ${reasons}::text[], ${why.slice(0, 500)}, ${item.title.trim().slice(0, 600)}, ${tx.json(item.lines.slice(0, 40) as never)}, ${item.tags}::text[], ${item.madeBy.slice(0, 160)}, 'Report Reader', ${REPORT_READER})
    ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE SET mark = 'bad', reasons = excluded.reasons, note = excluded.note, title = excluded.title, lines = excluded.lines, tags = excluded.tags,
      made_by = excluded.made_by, marked_at = now(), settled_by = NULL, settled_at = NULL`;
}

/** Pure: what a round says of one item. Out only when two makers' checkers both name a fault, each with evidence. */
export function wordOf(judged: ReadonlyArray<{ checker: string; model: string | null } & Judged>, standing: boolean, /** What stays open when both call it right. */ left: string | null): { state: ItemState; said: string } {
  const objects = judged.filter((j) => j.verdict !== 'ok' && j.verdict !== 'unsure');
  if (objects.length >= CHECKERS.length && !standing) return { state: 'out', said: reasonOf(judged) };
  if (objects.length > 0) return { state: 'person', said: reasonOf(judged) };
  if (judged.some((j) => j.verdict === 'unsure')) return { state: 'person', said: 'The checkers could not find out' };
  return left ? { state: 'person', said: left } : { state: 'fine', said: RIGHT };
}

/** Gives every row words to be known by: the item's own, or its id when HQ has it no more. */
async function nameItems(tx: Db): Promise<void> {
  const rows = await tx<ItemRow[]>`SELECT game, shelf, item_id FROM harness.report_items WHERE title = '' ORDER BY last_at DESC LIMIT ${NAMED_AT_ONCE} FOR UPDATE SKIP LOCKED`;
  for (const r of rows) {
    const item = await readItem(r.game, r.shelf, r.item_id);
    await tx`UPDATE harness.report_items SET title = ${(item?.title.trim() || nameless(r.item_id)).slice(0, 600)} WHERE ${same(r)} AND title = ''`;
  }
}
const nameless = (itemId: string) => `No longer in HQ: ${itemId}`;

async function settleRound(round: Round): Promise<void> {
  await sql.begin(async (t: TransactionSql) => {
    const tx = t as unknown as Db;
    const [still] = await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE id = ${round.id} AND status = 'checking' FOR UPDATE`;
    if (!still) return;
    const answers = await tx<Array<{ checker: string; model: string | null; items: Answer[] }>>`SELECT checker, model, items FROM harness.content_round_answers WHERE round_id = ${round.id} ORDER BY checker`;
    const [dead] = answers.length < CHECKERS.length ? await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE content_round_id = ${round.id} AND status IN ('failed', 'cancelled') LIMIT 1` : [];
    if (answers.length < CHECKERS.length && !dead && !round.old) return;
    const trouble = answers.length < CHECKERS.length ? dead?.error ?? `no answer after ${GIVE_UP_HOURS} hours` : pairTrouble(answers);
    const rows = new Map((await tx<ItemRow[]>`SELECT game, shelf, item_id, state, kinds, players, tries, asked_at FROM harness.report_items WHERE round_id = ${round.id} AND state = 'asked' AND decided_at IS NULL FOR UPDATE`).map((r) => [keyOf(r), r]));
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
      let { state, said } = wordOf(by.map((b) => ({ checker: b.checker, model: b.model, ...judgeWithEvidence(a, twoWay(a, b.of.get(a.id))) })), standing, await left(tx, r, false));
      // Whoever marks it this very moment waits for this row, and then takes the Bad mark back (marked).
      const who = state === 'out' ? await calledFine(tx, r) : null;
      if (who) [state, said] = ['person', `${who} called it fine, and both checkers object. ${said}`];
      const own = countryItemOf(r.shelf, r.item_id);
      if (state === 'out' && own) {
        // Not a mark somebody has to act on: whoever starts from now on gets the world's day.
        await takeOutCountryDay(tx, { game: r.game, ...own }, 'Players reported it, and both checkers call it wrong.');
      } else if (state === 'out') await markBad(tx, a.game, a.shelf, item, r.kinds, `${r.players ? `Reported by ${r.players} ${r.players === 1 ? 'player' : 'players'}` : 'Players answered it as if it were wrong'}. ${said}`);
      await settleItem(tx, r, state, said);
      count[state] = (count[state] ?? 0) + 1;
    }
    await tx`UPDATE harness.content_rounds SET status = 'done', result = ${tx.json(count as never)}, finished_at = now() WHERE id = ${round.id}`;
    if (count.out) await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'warn', ${`Report Reader: ${count.out} reported ${count.out === 1 ? 'item was' : 'items were'} called wrong by both checkers and marked bad`})`;
  });
}

// ── the words of players ───────────────────────────────────────────────────

/** Takes in what the readers said, opens what has to be answered, and orders what is missing. */
async function wordsStep(tx: Db): Promise<number> {
  const reach = (rows: readonly WordItem[]) => reachOf(tx, rows), since = await wordsSince(tx);
  await takeUnproved(tx);
  await notePressed(tx, reach, since);
  await takeReadings(tx, reach);
  await openAgain(tx);
  // Of what was opened just now too, before anything decides about it.
  await notePressed(tx, reach, since);
  const moved = await pairsMovedOn(tx);
  return askReaders(tx, since, async (r) => {
    const was = r.game === 'shared-player' && r.shelf === 'days' ? moved.get(r.item_id) : undefined;
    if (was) return { title: was, item: null };
    const item = await readItem(r.game, r.shelf as ShelfKey, r.item_id).catch(() => null);
    const [row] = item?.title ? [] : await tx<Array<{ title: string }>>`SELECT title FROM harness.report_items WHERE ${same(r as ItemRow)}`;
    return { title: item?.title ?? row?.title ?? '', item };
  });
}

// ── what HQ shows and the answer check fetches ─────────────────────────────

export const answersQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) });
export const answersReadSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(BATCH) }).strict();

export const answerLinksSchema = z.object({
  links: z.array(z.object({ id: z.string().uuid().transform((s) => s.toLowerCase()), pair: z.string().regex(/^[a-f0-9]{24}$/) }).strict())
    .min(1).max(500).refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length),
}).strict();

const REPORTS_PAGE = 25;
export const reportsQuerySchema = z.object({ page: z.coerce.number().int().min(0).max(10_000).default(0), state: z.enum(['waiting', 'asked', 'out', 'fine', 'person', 'gone', 'bug']).optional() });
export type ReportsQuery = z.infer<typeof reportsQuerySchema>;
export const closeReportSchema = z.object({ game: z.string().min(1).max(40), shelf: z.string().min(1).max(40), itemId: z.string().min(1).max(200),
  /** The reports the person was shown, by the ids the list gives them. Only these are closed. (An older HQ does not say.) */
  reports: z.array(z.string().uuid()).max(1_000).optional() }).strict();
export type CloseReport = z.infer<typeof closeReportSchema>;
export const reopenReportSchema = z.object({ game: z.string().min(1).max(40), shelf: z.string().min(1).max(40), itemId: z.string().min(1).max(200) }).strict();
export type ReopenReport = z.infer<typeof reopenReportSchema>;

export interface ReportedAnswer { id: string; game: string; place: string; context: string; round: number | null; itemId: string | null; version: string | null; typed: string; subject: string | null; locale: string | null; players: number; at: string; ids: string[] }

export const playerReports = {
  /**
   * "My answer was right", the same answer to the same question once. The answer check fetches these and says which it has,
   * until none is left: all ids of one answer to it fit in one call back. While the words of players are read, only refusals that are
   * proved (PROVED): the rest is a person's (takeUnproved).
   */
  async answers(limit: number): Promise<{ answers: ReportedAnswer[] }> {
    const only = await wordsOn() ? sql`AND ${PROVED(sql)}` : sql``;
    const rows = await sql<Array<Omit<ReportedAnswer, 'at'> & { at: Date }>>`
      SELECT (array_agg(id ORDER BY created_at))[1] AS id, game, min(place) AS place, min(context) AS context, min(round)::int AS round, max(CASE WHEN shelf = 'boards' THEN split_part(item_id, ':', 1) ELSE item_id END) AS "itemId", max(content_version) AS version, min(typed) AS typed, max(subject) AS subject,
             min(locale) AS locale, count(DISTINCT coalesce(user_id, guest_id))::int AS players, min(created_at) AS at, array_agg(id) AS ids
        FROM (SELECT * FROM game_reports WHERE kind = 'answer_right' AND read_at IS NULL AND typed IS NOT NULL ${only} ORDER BY created_at LIMIT ${BATCH}) r
       GROUP BY game, coalesce(item_id, context), CASE WHEN item_id IS NULL THEN round END, CASE WHEN item_id IS NULL THEN subject END, lower(typed) ORDER BY players DESC, at LIMIT ${limit}`;
    return { answers: rows.map((r) => ({ ...r, at: r.at.toISOString() })) };
  },

  /** What the Draft finder would do, nothing written, for a person who looks before it is switched on. */
  async finderPreview(userId: string | null | undefined) {
    await hqService.actingMember(userId);
    return { lines: await previewDraftPicks(sql) };
  },

  async answersRead(ids: readonly string[]): Promise<{ read: number }> {
    return { read: (await sql`UPDATE game_reports SET read_at = now() WHERE id = ANY(${ids as string[]}::uuid[]) AND kind = 'answer_right' AND read_at IS NULL`).count };
  },

  /** Receipt is not a verdict. Bind once, even if the verdict arrives in a later upload. */
  async linkAnswers({ links }: z.infer<typeof answerLinksSchema>): Promise<{ linked: number }> {
    const rows = await sql`
      UPDATE game_reports r SET refusal_pair_id = x.pair
        FROM jsonb_to_recordset(${sql.json(links)}) AS x(id uuid, pair text)
       WHERE r.id = x.id AND r.kind = 'answer_right' AND r.read_at IS NOT NULL AND r.refusal_pair_id IS NULL
         AND EXISTS (SELECT 1 FROM harness.policies WHERE key = 'reports.answers.links' AND value = 'true'::jsonb)`;
    return { linked: rows.count };
  },

  /** For the page of refused answers: how much came in, what waits and what was spent. The rows are `list`. */
  async summary() {
    // A refused answer found in the words is there twice.
    // … and one the report rules handed to the readers from the game's own attempt is no new report either.
    const passedOn = sql`coalesce(starts_with(source_ref, 'words:') OR starts_with(source_ref, 'attempt:'), false)`;
    const [counts] = await sql<Array<{ week: number; players: number; answers: number; old: number }>>`
      SELECT count(*) FILTER (WHERE created_at > now() - interval '7 days' AND NOT ${passedOn})::int AS week, count(DISTINCT coalesce(user_id, guest_id)) FILTER (WHERE created_at > now() - interval '7 days')::int AS players,
             count(*) FILTER (WHERE kind = 'answer_right' AND read_at IS NULL)::int AS answers, count(*) FILTER (WHERE source_ref IS NOT NULL AND NOT ${passedOn})::int AS old FROM game_reports`;
    const outcomes = await sql<Array<{ outcome: string; n: number; late: number }>>`
      SELECT CASE WHEN a.state = 'added' THEN 'added' WHEN a.verdict = 'wrong' THEN 'wrong'
                  WHEN a.verdict = 'right' THEN 'right' WHEN a.state = 'rejected' THEN 'unclear'
                  WHEN a.verdict = 'unsure' THEN 'unsure' ELSE 'waiting' END AS outcome,
             count(*)::int AS n, count(*) FILTER (WHERE a.id IS NULL AND r.created_at < now() - interval '1 day')::int AS late
        FROM game_reports r LEFT JOIN harness.refused_answers a ON a.id = r.refusal_pair_id
       WHERE r.kind = 'answer_right' AND r.created_at > now() - interval '14 days'
         AND EXISTS (SELECT 1 FROM harness.policies WHERE key = 'reports.answers.links' AND value = 'true'::jsonb)
       GROUP BY 1 ORDER BY 1`;
    const states = await sql<Array<{ state: ItemState; n: number }>>`SELECT state, count(*)::int AS n FROM harness.report_items GROUP BY 1`;
    const [{ parked }] = await sql<[{ parked: number }]>`SELECT count(*)::int AS parked FROM harness.report_items WHERE state = 'person' AND starts_with(said, ${PARKED})`;
    return {
      ...(outcomes.length ? { answerOutcomes14d: outcomes } : {}),
      on: makerIsOn(REPORT_READER), week: counts!.week, players: counts!.players, answersWaiting: counts!.answers, oldTaken: counts!.old,
      ...await issueGroups(sql),
      states: Object.fromEntries(states.map((s) => [s.state, s.n])), parked, spentCents: (await spentToday(sql)).cents, dayCents: DAY_CENTS,
      words: { on: await wordsOn(), notAbout: await notAboutContent(), ...await readersToday() },
    };
  },

  /** Everything players reported, a page at a time: what waits for a person first. `canMark`: a mark on it would do something. */
  async list({ page, state }: ReportsQuery) {
    const where = state ? sql`WHERE state = ${state}` : sql``;
    const [{ total }] = await sql<[{ total: number }]>`SELECT count(*)::int AS total FROM harness.report_items ${where}`;
    const items = await sql<Array<{ game: string; shelf: string; itemId: string; kinds: ItemKind[]; players: number; state: ItemState; title: string; said: string; lastAt: Date; parked: boolean; comments: Array<{ comment: string; place: string; context: string }>; out: boolean; complaints: Array<{ class: WordClass; english: string | null; name: string | null; language: string | null; open: boolean; place: string | null; context: string | null }>; picked: { right: number; wrong: number; all: number } | null }>>`
      SELECT game, shelf, item_id AS "itemId", kinds, players, state, title, said, last_at AS "lastAt",
             (SELECT coalesce(jsonb_agg(c), '[]') FROM (SELECT r.comment, r.place, r.context FROM game_reports r WHERE r.game = i.game AND r.about = i.item_id AND coalesce(r.shelf, ${NO_ITEM}) = i.shelf AND r.comment IS NOT NULL ORDER BY r.created_at DESC LIMIT 3) c) AS comments,
             out_why IS NOT NULL AS out, state = 'person' AND starts_with(said, ${PARKED}) AS parked,
             (SELECT coalesce(jsonb_agg(jsonb_build_object('class', c.class, 'english', c.english, 'name', c.name, 'language', c.language, 'open', c.closed_at IS NULL, 'place', r.place, 'context', r.context) ORDER BY c.closed_at IS NOT NULL, c.created_at DESC, c.n), '[]')
                FROM (SELECT * FROM harness.report_complaints x WHERE x.game = i.game AND x.shelf = i.shelf AND x.item_id = i.item_id AND x.n > 0 AND x.class <> 'unread' ORDER BY x.closed_at IS NOT NULL, x.created_at DESC, x.n LIMIT 6) c LEFT JOIN game_reports r ON r.id = c.report_id) AS complaints,
             CASE WHEN 'strange' = ANY(kinds) THEN (SELECT jsonb_build_object('right', max(n) FILTER (WHERE o = (p.payload->>'correctIndex')::int + 1), 'wrong', max(n) FILTER (WHERE o <> (p.payload->>'correctIndex')::int + 1), 'all', sum(n))
               FROM room_pool p JOIN room_item_crowd c ON c.game = p.game AND c.item_id = p.item_id CROSS JOIN LATERAL unnest(c.picks) WITH ORDINALITY u(n, o) WHERE p.game = 'zone_match' AND p.item_id = i.item_id HAVING sum(n) > 0) END AS picked
        FROM harness.report_items i ${where}
       ORDER BY CASE WHEN state = 'person' AND starts_with(said, ${PARKED}) THEN 4 WHEN state = 'person' THEN 0 WHEN state = 'out' THEN 1 WHEN state = 'asked' THEN 2 WHEN state = 'waiting' THEN 3 WHEN state = 'bug' THEN 5 ELSE 6 END, players DESC, last_at DESC, game, shelf, item_id LIMIT ${REPORTS_PAGE} OFFSET ${page * REPORTS_PAGE}`;
    // Everything that is open, however much, whether or not an AI reads it: a person closes only what they were shown.
    const open = await outstandingOf(sql, items.map((i) => ({ game: i.game, shelf: i.shelf, item_id: i.itemId })), await wordsSince());
    // Players of a match are people: their names are not shown beside what somebody says of them.
    const names = await namesIn(sql, items.flatMap((i) => [...i.comments, ...i.complaints].filter(isMatch).map((c) => c.context!)));
    return {
      total, page, pageSize: REPORTS_PAGE,
      items: items.map((i) => ({ ...i, comments: i.comments.map((c) => forPeople(c.comment, names.get(c.context))!), complaints: i.complaints.map(({ place: _place, context, ...c }) => ({ ...c, name: context && forPeople(c.name, names.get(context)), english: context && forPeople(c.english, names.get(context)) })),
        outstanding: open.get(wordKey({ game: i.game, shelf: i.shelf, item_id: i.itemId }))!, title: i.title || nameless(i.itemId), lastAt: i.lastAt.toISOString(), canMark: i.state !== 'gone' && !i.said.startsWith(MOVED_ON) && i.shelf !== 'boards' && (GAME_SHELVES[i.game] ?? []).includes(i.shelf as ShelfKey) })),
    };
  },

  /** A person opens again what a rule closed; it waits for them after that, and no rule touches it any more. */
  async reopen({ game, shelf, itemId }: ReopenReport, userId: string | null | undefined): Promise<{ state: ItemState; said: string }> {
    const me = await hqService.actingMember(userId);
    return await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      if (!(await reopenRuled(tx, { game, shelf, item_id: itemId }, me.name))) throw new ConflictError('No rule closed this report, or somebody changed it meanwhile');
      const [row] = await tx<Array<{ state: ItemState; said: string }>>`SELECT state, said FROM harness.report_items WHERE game = ${game} AND shelf = ${shelf} AND item_id = ${itemId}`;
      return row!;
    }) as { state: ItemState; said: string };
  },

  /** "It is fine": a person closes the reports they were shown, and with the last of them the row of the list, whatever it is about. `left`: what is open still. */
  async fine({ game, shelf, itemId, reports }: CloseReport, userId: string | null | undefined): Promise<{ state: ItemState; said: string; left?: number }> {
    const me = await hqService.actingMember(userId);
    const games = [game, homeOf(game, shelf, itemId)];
    const item = { game, shelf, item_id: itemId };
    return await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const read = async () => (await tx<Array<{ state: ItemState; said: string; out_why: string | null }>>`SELECT state, said, out_why FROM harness.report_items WHERE ${same(item as ItemRow)} FOR UPDATE`)[0];
      const row = await read();
      if (!row) throw new NotFoundError('Report not found');
      // An older HQ names no reports. While nobody reads the words it closes the row as it always did, and answers none of them.
      const left = reports || await wordsOn(tx) ? await coverBy(tx, item, reports ?? [], me.name, await wordsSince(tx)) : 0;
      if (left > 0) return { state: row.state, said: row.said, left };
      // Out of the game already: what they have done is the rest that players said, and out it stays.
      if (row.out_why !== null) await tx`UPDATE harness.report_items SET state = 'out', said = out_why, out_why = NULL, round_id = NULL, decided_at = now(), decided_by = ${me.name} WHERE ${same(item as ItemRow)}`;
      else {
        // Their own Bad mark would still keep it out of the game.
        await tx`DELETE FROM harness.content_marks WHERE member_id = ${me.id} AND mark = 'bad' AND shelf = ${shelf} AND item_id = ${itemId} AND game = ANY(${games}::text[])`;
        await playerReports.marked(games, shelf, itemId, 'good', me.name, reports, tx);
      }
      const now = (await read())!;
      return { state: now.state, said: now.said };
    }) as { state: ItemState; said: string; left?: number };
  },

  /** Needs no agent and no switch. Who wrote a report and their words go after a while, read or not. That something was said of an item stays, and is still read; an old report is not copied again. */
  async tidy(): Promise<number> {
    const { count } = await sql`
      UPDATE game_reports SET user_id = NULL, guest_id = NULL, typed = NULL, comment = NULL,
             read_at = CASE WHEN kind = 'answer_right' OR context = 'rating' THEN coalesce(read_at, now()) ELSE read_at END
       WHERE id IN (SELECT id FROM game_reports WHERE stored_at < now() - make_interval(days => ${FORGET_DAYS}) AND (user_id IS NOT NULL OR guest_id IS NOT NULL OR typed IS NOT NULL OR comment IS NOT NULL)
                     ORDER BY stored_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`;
    await forgetReadings(FORGET_DAYS, BATCH);
    await sql`DELETE FROM game_reports WHERE id IN (SELECT id FROM game_reports WHERE created_at < now() - make_interval(days => ${KEEP_DAYS}) AND source_ref IS NULL LIMIT ${BATCH})`;
    return count;
  },

  /**
   * A person's word on an item (a Good or Bad mark, wherever in HQ it was given) answers the reports they were shown with it (`seen`), and
   * settles the item when nothing else is open. Elsewhere in HQ no reports are shown, so there it answers none: it settles the item
   * while nobody reads the words, as it always did, and otherwise only what nothing is open of.
   */
  async marked(games: readonly string[], shelf: string, itemId: string, mark: 'good' | 'bad', by: string, seen?: readonly string[], db?: Db): Promise<void> {
    if (!db) return await sql.begin(async (t) => playerReports.marked(games, shelf, itemId, mark, by, seen, t as unknown as Db)) as unknown as Promise<void>;
    const byName = seen !== undefined || await wordsOn(db), since = await wordsSince(db);
    const items = await db<Array<WordItem & { state: ItemState }>>`
      SELECT game, shelf, item_id, state FROM harness.report_items WHERE shelf = ${shelf} AND item_id = ${itemId} AND (shelf = 'duel' OR game = ANY(${[...games]}::text[])) ORDER BY game FOR UPDATE`;
    const said = mark === 'bad' ? `${by} called it wrong` : `${by} called it fine`;
    for (const item of items) {
      const left = byName ? await coverBy(db, item, seen ?? [], by, since) : 0;
      // What is open stays open: with whoever has it, and out of the game when that is what the person said.
      if (left > 0 && ['waiting', 'asked', 'person'].includes(item.state)) await db`UPDATE harness.report_items SET out_why = ${mark === 'bad' ? said : null} WHERE ${same(item as ItemRow)}`;
      else await db`UPDATE harness.report_items SET state = ${mark === 'bad' ? 'out' : 'fine'}, out_why = NULL, said = ${said}, round_id = NULL, decided_at = now(), decided_by = ${by} WHERE ${same(item as ItemRow)}`;
    }
    const own = mark === 'bad' ? countryItemOf(shelf, itemId) : null;
    if (own) for (const game of new Set(items.map((i) => i.game))) await takeOutCountryDay(db, { game, ...own }, `${said}.`);
    // Any bad mark keeps an item out of a game: a person who calls it fine takes the reader's own back.
    if (mark === 'good') await db`DELETE FROM harness.content_marks WHERE member_id = ${REPORT_READER} AND shelf = ${shelf} AND item_id = ${itemId} AND game = ANY(${[...games]}::text[])`;
  },

  /**
   * The loop's step, on one server at a time. What was asked is settled at any hour, and asking the checkers is for the night.
   * Reading is for the night too, unless the words of players are read: then it goes on all day, and so does what needs no checker.
   */
  async runDue(now = new Date()): Promise<void> {
    const open = await sql<Round[]>`SELECT id, number, asked, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking'`;
    for (const round of open) await settleRound(round).catch((err: unknown) => logger.warn({ err, round: round.number }, 'Report Reader round not settled'));
    const { night, since } = nightOf(now);
    if (!makerIsOn(REPORT_READER) || (!night && !(await wordsOn()))) return;
    try {
      await sql.begin(async (t: TransactionSql) => {
        const tx = t as unknown as Db;
        await tx`SET LOCAL statement_timeout = '30s'`;
        const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${REPORT_READER})) AS got`;
        if (!lock!.got) { gaveWay(); return; }
        const withReaders = await wordsOn(tx);
        const days = withReaders ? CHECKER_DAYS_WITH_READERS : CHECKER_DAYS;
        const [row] = await tx<Array<{ yes: boolean }>>`SELECT NOT EXISTS (SELECT 1 FROM harness.makers WHERE id = ${REPORT_READER} AND last_ok_at >= ${since}) AS yes`;
        const first = night && row!.yes;
        const old = first ? await takeOld(tx) : 0;
        const read = await groupReports(tx, BATCH, withReaders);
        // Off unless somebody switches it on: the first fourteen it would have taken were all right, only hard.
        const [wanted] = await tx<Array<{ on: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.policies WHERE key = 'reports.strange' AND value = 'true'::jsonb) AS on`;
        const strange = first && wanted!.on ? await takeStrange(tx) : 0;
        const readings = withReaders ? await wordsStep(tx) : 0;
        await movedToPerson(tx);
        await lateToPerson(tx, days, withReaders);
        // (Nothing while reports.finder.on is not true.) Before the rules: a Draft match row is for words only, and
        // nothing-to-check would close a complaint the finder can still move to its pick.
        await findDraftPicks(tx);
        // (Nothing while reports.rules.on is not true.)
        const ruled = await ruleStep(tx, now);
        const before = await handedOn(tx, days);
        const all = await waiting(tx, 200, days);
        const banks = await bankIds(tx, [...before, ...all]);
        const said = withReaders ? await complaintsOf(tx, all) : null;
        const reading = await readingState(tx, said ? all : [], await wordsSince(tx));
        const stood = new Map(said ? (await tx<Array<WordItem & { since: Date | null; out: string | null }>>`SELECT game, shelf, item_id, coalesce(waiting_since, first_at) AS since, out_why AS out FROM harness.report_items WHERE state = 'waiting'`).map((i) => [wordKey(i), i]) : []);
        const ask: ItemRow[] = [], bank: ItemRow[] = [];
        for (const r of all) {
          const isBank = banks.has(keyOf(r)), key = keyOf(r);
          const why = said ? null : forPerson(r.kinds, r.shelf, isBank);
          const next = said ? nextOf(said.get(key)!, { ...(reading.get(key) ?? { reading: false, unread: false }), strange: r.kinds.includes('strange'), since: stood.get(key)?.since ?? null, outWhy: stood.get(key)?.out ?? null, night })
            : why ? { state: 'person' as const, said: why } : { state: 'check' as const, said: '' };
          if (next.state === 'wait' || next.state === 'later') continue;
          if (next.state === 'check') (isBank ? bank : ask).push(r);
          else await settleItem(tx, r, next.state, next.said, (await readItem(r.game, r.shelf, r.item_id).catch(() => null))?.title);
        }
        const asked = night ? await startRound(tx, ask, now, since, said) : 0;
        await nameItems(tx);
        // The Question Checker holds the questions of a round too, in another order: one after the other, so that neither has to be broken off.
        // What takes long is done by now, so that it is not kept waiting.
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
        await settleHanded(tx, before, banks, days);
        const handed = night ? await handToChecker(tx, bank, banks, since) : 0;
        await tx`DELETE FROM harness.content_rounds WHERE game = ${GAME} AND status <> 'checking' AND created_at < now() - make_interval(days => ${ROUNDS_KEPT_DAYS})`;
        const byRule = ruled.closed + ruled.sample + ruled.parked;
        if (first || read + handed + asked + readings + byRule > 0) await reportMaker(REPORT_READER, { event: 'end', result: 'ok', says: `Read ${read} new and ${old} older reports${strange ? `, took ${strange} ${strange === 1 ? 'question' : 'questions'} with strange answers` : ''}. Asked the checkers about ${handed + asked} items${readings ? `, and the readers about the words of ${readings}` : ''}.${byRule ? ` Rules closed ${ruled.closed}, sent ${ruled.sample} as samples to a person, and parked ${ruled.parked} for the words.` : ''}` }, now, tx);
      });
    } catch (error) {
      await reportMaker(REPORT_READER, { event: 'end', result: 'failed', says: 'It stopped on an error. Nothing was changed.' }, now);
      throw error;
    }
  },
};

import { logger } from '../../core/logger.js';
import type { sql, TransactionSql } from '../../db/index.js';
import { besideTx } from '../../db/beside.js';
import { NO_ITEM, TYPED_MAX } from '../game-reports/game-reports.schemas.js';
import { keptText } from '../game-reports/game-reports.service.js';
import { countryItemOf } from './harness.days.out.js';
import { MOVED } from './harness.report-finder.js';
import { outstandingOf, wordKey, type ComplaintClass, type WordItem } from './harness.player-complaints.js';
import { wordsSince } from './harness.player-words.js';

// Reports that a rule can settle without a person (policy reports.rules.on, off by default). Each rule has a short name,
// and an item it closes says so in `said` and in decided_by ('rule:<name>'); its open complaints are closed by the same name,
// or the item would be opened again at once. Every 10th closure of a rule goes to a person instead, as a sample.
// A rule never touches what a person decided, what was taken out, what waits for a reading, or what has an open complaint
// the rule does not answer. What no rule can settle, because only the player's words could say more, is parked as
// 'needs-words': it stays with a person, shown after the rest.

type Db = typeof sql;

export const RULES_ON = 'reports.rules.on';
export const BY_RULE = 'rule:';
export const PARKED = 'Parked by rule needs-words';
export const REOPENED = 'Opened again';
export const SAMPLE = 'Sample of rule';
export const SAMPLE_EVERY = 10;
/** Items a step looks at. */
const PER_STEP = 60;

export type RuleName = 'reader-right' | 'reader-wrong' | 'reader-unclear' | 'already-used' | 'counted' | 'not-recorded' | 'not-read' | 'closed-day' | 'nothing-to-check';
/** Hours after which a handed-over answer the ledger never paired counts as one nobody could read (the ledger gives up after 18). */
export const PAIR_HOURS = 48;
/** A report with nothing to look at is closed after so many days without a new one: as not checked, never as the player being wrong. */
export const NOTHING_DAYS = 7;
export const NOTHING = 'Nothing to check';
export interface Verdict { rule: RuleName; reason: string }

export const rulesOn = async (db: Db): Promise<boolean> =>
  (await db<Array<{ on: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.policies WHERE key = ${RULES_ON} AND value = 'true'::jsonb) AS on`)[0]!.on;

// ── pure ───────────────────────────────────────────────────────────────────

/** Pure: the Georgian day. */
export const georgianDay = (now: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
/** Pure: the earlier of the two calendars the games turn by (UTC and Georgia): a day before it is over for everybody. */
export const dayForAll = (now: Date): string => { const utc = now.toISOString().slice(0, 10), ge = georgianDay(now); return utc < ge ? utc : ge; };

/** Pure: whether every open complaint is one that the rule answers. Nothing open, or a report nobody has read yet: no. */
export function onlyOf(open: ReadonlyArray<ReadonlyArray<ComplaintClass>>, allowed: ReadonlySet<ComplaintClass>): boolean {
  return open.length > 0 && open.every((classes) => classes.length > 0 && classes.every((c) => allowed.has(c)));
}

/** Pure: of a rule's closures, counted from 1, the ones that go to a person. */
export const isSample = (n: number): boolean => n > 0 && n % SAMPLE_EVERY === 0;

export const closedSaid = (v: Verdict) => (END_SAID[v.rule] ? `${END_SAID[v.rule]}: ${v.reason.replace(/[.!?]+$/, '')}. Closed by rule ${v.rule}` : `Closed by rule ${v.rule}: ${v.reason}`).slice(0, 600);
export const sampleSaid = (v: Verdict) => `${SAMPLE} ${v.rule} (every ${SAMPLE_EVERY}th goes to a person): ${v.reason}. Look at it and decide`.slice(0, 600);

/** One answer the reporter typed in their Tic Tac Toe match, as the game judged it, with the reader's verdict when it is linked. */
export interface OwnAnswer {
  outcome: string;
  /** The square it was typed on. */
  cell: number | null;
  /** Read as one man exactly: his full name or a spelling from the list, not a guess by a surname or a typo. */
  exact: boolean;
  /** That man holds a claim in the same match from before this answer. */
  claimedBefore: boolean;
  /** What the readers of refused answers said of it, once the ledger linked it (right / wrong / unclear), and why. */
  verdict: string | null;
  reason: string | null;
  /** Handed to the readers PAIR_HOURS ago and never paired with a refusal of their record: nobody will read it. */
  lost: boolean;
}
/** What the readers settled: right, wrong, or nobody can say which man was meant. */
const READ: ReadonlySet<string> = new Set(['right', 'wrong', 'unclear']);
export const UNCLEAR = 'only a first name, or too unclear: nobody can say which footballer was meant';
const REFUSED = (a: OwnAnswer) => a.outcome !== 'correct' && a.outcome !== 'pass';
/** The game's own rule, proved by the match: that very man was placed earlier in it. */
const usedBefore = (a: OwnAnswer) => a.outcome === 'already_used' && a.exact && a.claimedBefore;
/** Pure: the reader's reason as one plain sentence a player could read. */
export const plainReason = (reason: string | null) => (reason ?? '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0]!.slice(0, 200);

/**
 * Pure: how a report that an answer was refused ends, from each reporter's OWN answers on the reported square (an
 * opponent's prove nothing). No answer of theirs stored there: not recorded, a fault of the app. Accepted: it counted.
 * Refused: the readers' verdict decides, or the match itself when that very man was placed earlier. Any refusal without a
 * verdict yet, or reporters that end differently: null, it waits for the readers. `null` for a report whose reporter or
 * match is not known.
 */
export function readerEnd(reports: ReadonlyArray<{ cell: number; mine: readonly OwnAnswer[] } | null>): Verdict | null {
  if (reports.length === 0 || reports.some((r) => r === null)) return null;
  const ends = reports.map((r): Verdict | null => {
    const square = r!.mine.filter((a) => a.cell === r!.cell);
    // Refused elsewhere in the same match: the flag may be on the wrong square, so it stays open rather than blame the app.
    if (square.length === 0) return r!.mine.some(REFUSED) ? null : { rule: 'not-recorded', reason: 'no answer of the reporter on this square is stored, so the game lost it' };
    const refused = square.filter(REFUSED);
    if (refused.length === 0) return { rule: 'counted', reason: 'the answer was accepted on this square' };
    if (refused.some((a) => !usedBefore(a) && !READ.has(a.verdict ?? '') && !a.lost)) return null;
    const right = refused.find((a) => a.verdict === 'right' && !usedBefore(a));
    if (right) return { rule: 'reader-right', reason: plainReason(right.reason) || 'the readers found the answer right, and it goes into the game\'s list' };
    // An answer nobody read may have been right: only a right one beats it, never a wrong one.
    if (refused.some((a) => !usedBefore(a) && a.lost && a.verdict !== 'wrong')) return { rule: 'not-read', reason: 'the readers found no record of this refusal to read, so nobody judged it' };
    // Nobody can say which man was meant: the refusal was no mistake of ours, and the player was not wrong either.
    if (refused.some((a) => a.verdict === 'unclear' && !usedBefore(a))) return { rule: 'reader-unclear', reason: UNCLEAR };
    const wrong = refused.find((a) => a.verdict === 'wrong' && !usedBefore(a));
    if (wrong) return { rule: 'reader-wrong', reason: plainReason(wrong.reason) || 'the readers found the answer wrong for this square' };
    return { rule: 'already-used', reason: 'that footballer was already placed earlier in the same match, and a footballer counts once' };
  });
  if (ends.some((e) => e === null) || new Set(ends.map((e) => e!.rule)).size > 1) return null;
  return ends[0]!;
}

/** What a player may read of each end. */
export const END_SAID: Partial<Record<RuleName, string>> = {
  'reader-right': 'You were right', 'reader-wrong': 'Read and wrong', 'reader-unclear': 'Nobody can say which player', 'already-used': 'Already placed', counted: 'Your answer counted', 'not-recorded': 'Answer not recorded', 'not-read': 'Could not be read',
};

/** Pure: the day and part of a daily item of a game whose reuse can be looked up, when the day is over. */
export function closedDay(game: string, shelf: string, itemId: string, today: string): { day: string; part: number } | null {
  if (shelf !== 'days' || !CLOSED_DAY_GAMES.has(game) || countryItemOf(shelf, itemId)) return null;
  const m = /^(\d{4}-\d{2}-\d{2}):(\d{1,2})$/.exec(itemId);
  return m && m[1]! < today ? { day: m[1]!, part: Number(m[2]) } : null;
}
/** Top 10 (by its topic) and What Minute? (by the goal). The other daily games name nothing that could be looked up elsewhere. */
export const CLOSED_DAY_GAMES: ReadonlySet<string> = new Set(['tenable', 'minuto']);

/**
 * What a closed day's report may say for the rule to close it: how it looked or read. A wrong fact stays wrong when the day
 * is over, and our lists are built from the same sources: a fact, a wrongly accepted or a refused answer goes to the two
 * checkers instead (report-evidence), over or not.
 */
export const CLOSED_DAY_CLASSES: ReadonlySet<ComplaintClass> = new Set(['translation', 'picture_or_name', 'silent', 'earlier']);
export const TTT_CLASSES: ReadonlySet<ComplaintClass> = new Set(['answer_refused']);
/** What only the player's words could make clear. */
export const NEEDS_WORDS_CLASSES: ReadonlySet<ComplaintClass> = new Set(['app_fault', 'unclear', 'silent', 'unread']);
/** Games whose reports without an item name only a match: nobody can look at anything without the words. */
export const MATCH_ONLY_GAMES: ReadonlySet<string> = new Set(['draft', 'football-treble', 'name-chain']);

/** Pure: whether an item is for the player's words only. */
export function needsWords(item: WordItem, open: ReadonlyArray<ReadonlyArray<ComplaintClass>>): boolean {
  if (item.shelf === NO_ITEM && MATCH_ONLY_GAMES.has(item.game)) return true;
  return onlyOf(open, NEEDS_WORDS_CLASSES);
}

// ── what the database says ─────────────────────────────────────────────────

interface Shown { id: string; at: Date; classes: ComplaintClass[] }
interface Candidate extends WordItem { state: string }

/** What an attempt is, for the readers' side: the report made of it (source_ref), so that their verdict comes back to it. */
export const ATTEMPT = 'attempt:';
/** Read as one man exactly: his full name or a spelling from the list, and only one candidate. */
const exactly = (a: string) => `coalesce(${a}.resolution_diagnostics->>'method', '') IN ('exact', 'orthographic') AND coalesce((${a}.resolution_diagnostics->>'candidateCount')::int, 0) = 1`;
/** The man an answer was read as: a refused one names him only among its candidates, and one candidate alone is he. */
const manOf = (a: string) => `coalesce(${a}.resolved_player_id, CASE WHEN coalesce((${a}.resolution_diagnostics->>'candidateCount')::int, 0) = 1 AND ${a}.resolution_diagnostics->'candidatePlayerIds'->>0 ~ '^[0-9a-f-]{36}$' THEN (${a}.resolution_diagnostics->'candidatePlayerIds'->>0)::uuid END)`;
/** The game's own rule, as both the hand-over and the end read it: read as one man exactly, and that very man placed earlier in the match. */
const usedEarlier = (a: string) => `${a}.outcome = 'already_used' AND ${exactly(a)} AND EXISTS (SELECT 1 FROM football_grid_claims k WHERE k.match_id = ${a}.match_id AND k.football_player_id = ${manOf(a)} AND k.created_at <= ${a}.resolved_at)`;

/** The reporter's own answers in one match before the report, each with the readers' verdict once the ledger linked it (football_grid_attempts has an index on match_id). */
async function ownAnswers(tx: Db, match: string, reporter: string, at: Date): Promise<OwnAnswer[]> {
  return tx<OwnAnswer[]>`
    SELECT a.outcome, a.cell_index::int AS cell, ${tx.unsafe(exactly('a'))} AS exact,
           EXISTS (SELECT 1 FROM football_grid_claims c WHERE c.match_id = a.match_id AND c.football_player_id = ${tx.unsafe(manOf('a'))} AND c.created_at <= a.resolved_at) AS "claimedBefore",
           v.verdict, v.reason,
           -- Fetched by the ledger PAIR_HOURS ago, while it sends its links, and still without a pair: an outage closes nothing.
           EXISTS (SELECT 1 FROM game_reports y WHERE y.source_ref = ${ATTEMPT} || a.id::text AND y.refusal_pair_id IS NULL AND y.read_at < now() - make_interval(hours => ${PAIR_HOURS}))
             AND EXISTS (SELECT 1 FROM harness.policies WHERE key = 'reports.answers.links' AND value = 'true'::jsonb) AS lost
      FROM football_grid_attempts a
      -- A verdict a person holds is none yet.
      -- The readers' fixed word (owner) that nobody can say which man was meant is a verdict; a person's rejection is not.
      LEFT JOIN LATERAL (SELECT CASE WHEN f.state = 'rejected' AND f.verdict = 'unsure' AND f.owner = 'unclear' AND f.state_by IS NULL THEN 'unclear'
                                     WHEN f.state IN ('held', 'rejected') THEN NULL ELSE f.verdict END AS verdict, f.reason FROM game_reports x JOIN harness.refused_answers f ON f.id = x.refusal_pair_id
                          WHERE x.source_ref = ${ATTEMPT} || a.id::text
                             -- or the reporter's own "my answer was right" of that very answer, which took its place
                             OR x.kind = 'answer_right' AND x.user_id = a.actor_user_id AND x.context = a.match_id::text AND x.round = a.cell_index
                                AND lower(x.typed) = lower(left(regexp_replace(btrim(a.submitted_text), '\\s+', ' ', 'g'), ${TYPED_MAX}))
                          ORDER BY x.created_at DESC LIMIT 1) v ON true
     WHERE a.match_id = ${match}::uuid AND a.actor_user_id = ${reporter}::uuid AND a.resolved_at <= ${at} ORDER BY a.resolved_at`;
}

/** The end of a Tic Tac Toe item that says an answer was refused: each report from a match on that board, by a signed-in player of it, and only their own answers count. */
async function refusedRule(tx: Db, item: WordItem, shown: readonly Shown[]): Promise<Verdict | null> {
  if (item.game !== 'football-grid' || item.shelf !== 'boards' || !onlyOf(shown.map((s) => s.classes), TTT_CLASSES)) return null;
  const m = /^([0-9a-f-]{36}):([0-8])$/.exec(item.item_id);
  if (!m) return null;
  const [board, cell] = [m[1]!, Number(m[2])];
  const reports = await tx<Array<{ id: string; at: Date; match: string; reporter: string }>>`
    SELECT r.id, r.created_at AS at, m.match_id::text AS match, r.user_id::text AS reporter FROM game_reports r JOIN football_grid_matches m ON m.match_id = CASE WHEN r.context ~ '^[0-9a-f-]{36}$' THEN r.context::uuid END AND m.board_id = ${board}::uuid
     WHERE r.id = ANY(${shown.map((s) => s.id)}::uuid[]) AND r.place = 'match' AND r.user_id IS NOT NULL`;
  const byId = new Map(reports.map((r) => [r.id, r]));
  const seen: Array<{ cell: number; mine: OwnAnswer[] } | null> = [];
  for (const s of shown) { const r = byId.get(s.id); seen.push(r ? { cell, mine: await ownAnswers(tx, r.match, r.reporter, r.at) } : null); }
  return readerEnd(seen);
}

/**
 * Hands the readers of refused answers what a report says was refused, as the game itself stored it: each refused answer of
 * the reporter on the reported square becomes a proved "my answer was right" report (source_ref attempt:<id>), made as
 * handOver makes one (the square by the keys of its two clues), which the ledger reads first and links to its verdict. Not
 * one the match proves (usedBefore), not one handed over before, not when the reporter's own report of it is there. Only
 * what they typed as an answer, cleaned as any typed answer is; no word they wrote.
 */
export async function toReaders(tx: Db): Promise<number> {
  const rows = await tx<Array<{ attempt: string; typed: string; report: string; cell: number; item_id: string; subject: string | null }>>`
    SELECT DISTINCT ON (t.id) t.id::text AS attempt, t.submitted_text AS typed, g.id::text AS report, t.cell_index::int AS cell, i.item_id,
           ra.criterion_key || '|' || ca.criterion_key AS subject
      FROM harness.report_items i JOIN harness.report_complaints c ON c.game = i.game AND c.shelf = i.shelf AND c.item_id = i.item_id
      JOIN game_reports g ON g.id = c.report_id AND g.place = 'match' AND g.user_id IS NOT NULL AND g.context ~ '^[0-9a-f-]{36}$'
      -- (Every cast behind its own test: the planner may join before it filters.)
      JOIN football_grid_matches m ON m.match_id = CASE WHEN g.context ~ '^[0-9a-f-]{36}$' THEN g.context::uuid END AND m.board_id = CASE WHEN i.item_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[0-8]$' THEN split_part(i.item_id, ':', 1)::uuid END
      JOIN football_grid_attempts t ON t.match_id = m.match_id AND t.actor_user_id = g.user_id AND t.cell_index = CASE WHEN i.item_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[0-8]$' THEN split_part(i.item_id, ':', 2)::int END AND t.resolved_at <= g.created_at
      LEFT JOIN football_grid_boards b ON b.id = m.board_id
      LEFT JOIN football_grid_criteria ra ON ra.id = b.row_criteria[t.cell_index / 3 + 1]
      LEFT JOIN football_grid_criteria ca ON ca.id = b.column_criteria[t.cell_index % 3 + 1]
     WHERE i.game = 'football-grid' AND i.shelf = 'boards' AND i.item_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[0-8]$'
       AND i.decided_by IS NULL AND i.state IN ('waiting', 'person') AND c.closed_at IS NULL AND c.class = 'answer_refused'
       AND t.outcome IN ('wrong', 'ambiguous', 'already_used') AND nullif(btrim(t.submitted_text), '') IS NOT NULL
       AND NOT (${tx.unsafe(usedEarlier('t'))})
       AND NOT EXISTS (SELECT 1 FROM game_reports x WHERE x.source_ref = ${ATTEMPT} || t.id::text
         OR x.kind = 'answer_right' AND x.user_id = t.actor_user_id AND x.context = t.match_id::text AND x.round = t.cell_index AND lower(x.typed) = lower(left(regexp_replace(btrim(t.submitted_text), '\\s+', ' ', 'g'), ${TYPED_MAX})))
     ORDER BY t.id LIMIT ${PER_STEP}`;
  let given = 0;
  for (const row of rows) {
    const typed = keptText(row.typed, TYPED_MAX);
    if (!typed || /\[(email|link|handle|number)\]/.test(typed)) continue;
    given += (await tx`
      INSERT INTO game_reports (source_ref, game, place, context, round, shelf, item_id, content_version, kind, typed, subject, locale, platform, user_id, refusal_checked)
      SELECT ${ATTEMPT + row.attempt}, r.game, r.place, r.context, ${row.cell}, 'boards', ${row.item_id}, r.content_version, 'answer_right', ${typed}, ${row.subject}, r.locale, r.platform, r.user_id, true
        FROM game_reports r WHERE r.id = ${row.report}::uuid ON CONFLICT DO NOTHING`).count;
  }
  return given;
}

/** Whether what a closed day held is on a day to come or in a room: then a person decides. Null: it cannot be told. */
async function usedAgain(tx: Db, game: string, day: string, part: number, today: string): Promise<boolean | null> {
  if (game === 'tenable') {
    const [row] = await tx<Array<{ topic: string | null }>>`SELECT list->>'topicKey' AS topic FROM tenable_days WHERE day = ${day}::date`;
    if (!row?.topic) return null;
    const [used] = await tx<Array<{ yes: boolean }>>`SELECT EXISTS (SELECT 1 FROM tenable_days WHERE day >= ${today}::date AND list->>'topicKey' = ${row.topic})
        OR EXISTS (SELECT 1 FROM daily_country_days WHERE game = 'tenable' AND day >= ${today}::date AND out_at IS NULL AND content->>'topicKey' = ${row.topic})
        OR EXISTS (SELECT 1 FROM room_pool WHERE game = 'tenable' AND enabled AND payload->>'topicKey' = ${row.topic}) AS yes`;
    return used!.yes;
  }
  if (game === 'minuto') {
    const [row] = await tx<Array<{ id: string | null; print: string | null }>>`SELECT goals->(${part}::int)->>'id' AS id, goals->(${part}::int)->>'fingerprint' AS print FROM minuto_days WHERE day = ${day}::date`;
    if (!row?.id || !row.print) return null;
    const [used] = await tx<Array<{ yes: boolean }>>`SELECT EXISTS (SELECT 1 FROM minuto_days d, jsonb_array_elements(d.goals) g WHERE d.day >= ${today}::date AND (g->>'id' = ${row.id} OR g->>'fingerprint' = ${row.print}))
        OR EXISTS (SELECT 1 FROM duel_pool WHERE game = 'minuto' AND enabled AND (payload->>'id' = ${row.id} OR fingerprint = ${row.print} OR payload->>'fingerprint' = ${row.print})) AS yes`;
    return used!.yes;
  }
  return null;
}

async function closedDayRule(tx: Db, item: WordItem, shown: readonly Shown[], today: string): Promise<Verdict | null> {
  const day = closedDay(item.game, item.shelf, item.item_id, today);
  if (!day || !onlyOf(shown.map((s) => s.classes), CLOSED_DAY_CLASSES)) return null;
  const again = await usedAgain(tx, item.game, day.day, day.part, today);
  return again === false ? { rule: 'closed-day', reason: `closed day, no change. The day ${day.day} is over, and what it held is on no day to come and in no room` } : null;
}

/** What a rule does with one item, inside its own savepoint; the item is held first, and left alone when it changed. */
async function oneItem(tx: Db, c: Candidate, today: string, since: Date | null): Promise<'closed' | 'sample' | 'parked' | null> {
  const [row] = await tx<Array<{ state: string }>>`SELECT state FROM harness.report_items WHERE game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id}
    AND state = ${c.state} AND decided_by IS NULL AND out_why IS NULL FOR UPDATE`;
  if (!row) return null;
  const shown: Shown[] = ((await outstandingOf(tx, [c], since)).get(wordKey(c)) ?? []).map((o) => ({ id: o.id, at: new Date(o.at), classes: o.complaints.map((k) => k.class) }));
  const verdict = await closedDayRule(tx, c, shown, today) ?? await refusedRule(tx, c, shown);
  const key = tx`game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id}`;
  const log = (kind: string, rule: string, message: string) => tx`INSERT INTO harness.events (type, level, message, data)
    VALUES ('report_rule', 'info', ${message.slice(0, 1000)}, ${tx.json({ kind, rule, game: c.game, shelf: c.shelf, item_id: c.item_id } as never)})`;
  if (verdict) {
    const [{ n }] = await tx<[{ n: number }]>`INSERT INTO harness.report_rule_counts AS k (rule, n) VALUES (${verdict.rule}, 1)
      ON CONFLICT (rule) DO UPDATE SET n = k.n + 1, updated_at = now() RETURNING n`;
    if (isSample(n)) {
      await tx`UPDATE harness.report_items SET state = 'person', said = ${sampleSaid(verdict)}, round_id = NULL, decided_at = now() WHERE ${key}`;
      await log('sample', verdict.rule, sampleSaid(verdict));
      return 'sample';
    }
    // An answer the game never stored is a fault of the app: it is counted in the list of faults, never as fine.
    await tx`UPDATE harness.report_items SET state = ${verdict.rule === 'not-recorded' ? 'bug' : 'fine'}, said = ${closedSaid(verdict)}, out_why = NULL, round_id = NULL, decided_at = now(), decided_by = ${`${BY_RULE}${verdict.rule}`} WHERE ${key}`;
    await tx`UPDATE harness.report_complaints SET closed_at = now(), touched_at = now(), closed_by = ${`${BY_RULE}${verdict.rule}`} WHERE ${key} AND closed_at IS NULL`;
    await log('closed', verdict.rule, closedSaid(verdict));
    return 'closed';
  }
  if (needsWords(c, shown.map((s) => s.classes))) {
    const said = `${PARKED}: only the player's words could say more, and nobody can act without them`;
    await tx`UPDATE harness.report_items SET state = 'person', said = ${said}, round_id = NULL, decided_at = CASE WHEN state = 'person' THEN coalesce(decided_at, now()) ELSE now() END WHERE ${key}`;
    await log('parked', 'needs-words', said);
    return 'parked';
  }
  return null;
}

/** Pure: whether a parked report has nothing anybody could check: only a fault of the app stays, for the list of faults. */
export function nothingToCheck(item: WordItem, said: string, open: ReadonlyArray<ReadonlyArray<ComplaintClass>>): boolean {
  if (!said.startsWith(PARKED) || open.some((classes) => classes.includes('app_fault'))) return false;
  return needsWords(item, open);
}
export const nothingSaid = (reason: string) => `${NOTHING}: ${reason}. Closed by rule nothing-to-check, not judged: the player was not found wrong`.slice(0, 600);

/** A parked report that had no new one for NOTHING_DAYS days and that nobody could check: closed as not checked, every 10th to a person. */
async function nothingItem(tx: Db, c: Candidate, since: Date | null): Promise<'closed' | 'sample' | null> {
  const [row] = await tx<Array<{ said: string }>>`SELECT said FROM harness.report_items WHERE game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id}
    AND state = 'person' AND decided_by IS NULL AND out_why IS NULL AND last_at < now() - make_interval(days => ${NOTHING_DAYS}) FOR UPDATE`;
  if (!row) return null;
  const open = ((await outstandingOf(tx, [c], since)).get(wordKey(c)) ?? []).map((o) => o.complaints.map((k) => k.class));
  if (!nothingToCheck(c, row.said, open)) return null;
  const reason = `no new report for ${NOTHING_DAYS} days, and what players said names nothing to look at`;
  const key = tx`game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id}`;
  const [{ n }] = await tx<[{ n: number }]>`INSERT INTO harness.report_rule_counts AS k (rule, n) VALUES ('nothing-to-check', 1)
    ON CONFLICT (rule) DO UPDATE SET n = k.n + 1, updated_at = now() RETURNING n`;
  const v: Verdict = { rule: 'nothing-to-check', reason };
  if (isSample(n)) {
    await tx`UPDATE harness.report_items SET said = ${sampleSaid(v)}, round_id = NULL, decided_at = now() WHERE ${key}`;
    await tx`INSERT INTO harness.events (type, level, message, data) VALUES ('report_rule', 'info', ${sampleSaid(v)}, ${tx.json({ kind: 'sample', rule: 'nothing-to-check', game: c.game, shelf: c.shelf, item_id: c.item_id } as never)})`;
    return 'sample';
  }
  // 'fine' (closed, nothing to change), never 'gone': that would mean it left the game, and close every later report on it unread.
  await tx`UPDATE harness.report_items SET state = 'fine', said = ${nothingSaid(reason)}, round_id = NULL, decided_at = now(), decided_by = ${`${BY_RULE}nothing-to-check`} WHERE ${key}`;
  await tx`UPDATE harness.report_complaints SET closed_at = now(), touched_at = now(), closed_by = ${`${BY_RULE}nothing-to-check`} WHERE ${key} AND closed_at IS NULL`;
  await tx`INSERT INTO harness.events (type, level, message, data) VALUES ('report_rule', 'info', ${nothingSaid(reason)}, ${tx.json({ kind: 'closed', rule: 'nothing-to-check', game: c.game, shelf: c.shelf, item_id: c.item_id } as never)})`;
  return 'closed';
}

/**
 * The rules' step of the Report Reader's loop, in its transaction and under its lock. Nothing at all while reports.rules.on
 * is not true. Each item in a savepoint of its own: one that fails is left as it was.
 */
export async function ruleStep(tx: Db, now: Date): Promise<{ closed: number; sample: number; parked: number }> {
  const done = { closed: 0, sample: 0, parked: 0 };
  if (!(await rulesOn(tx))) return done;
  // Beside the rest: an answer that cannot be handed over leaves the step as it was.
  await besideTx(tx as unknown as TransactionSql, (sp) => toReaders(sp as unknown as Db), (err) => { logger.warn({ err }, 'Refused answers of reports were not handed to the readers'); return 0; });
  const today = dayForAll(now), since = await wordsSince(tx);
  const rows = await tx<Candidate[]>`
    SELECT game, shelf, item_id, state FROM harness.report_items i
     WHERE decided_by IS NULL AND out_why IS NULL
       -- Of what waits for a person only what the reader left there by itself a day ago, and that no member has marked.
       AND (state = 'waiting' OR state = 'person' AND decided_at < now() - interval '1 day'
         AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = i.game AND m.shelf = i.shelf AND m.item_id = i.item_id))
       AND NOT starts_with(said, ${SAMPLE}) AND NOT starts_with(said, ${PARKED}) AND NOT starts_with(said, ${REOPENED})
       AND (game = 'football-grid' OR (shelf = 'days' AND game = ANY(${[...CLOSED_DAY_GAMES]}::text[])) OR shelf = ${NO_ITEM} OR state = 'person')
       AND NOT EXISTS (SELECT 1 FROM harness.report_words w WHERE w.game = i.game AND w.shelf = i.shelf AND w.item_id = i.item_id AND w.taken_at IS NULL)
     ORDER BY state = 'waiting' DESC, last_at DESC, game, shelf, item_id LIMIT ${PER_STEP} FOR UPDATE SKIP LOCKED`;
  for (const c of rows) {
    const got = await besideTx(tx as unknown as TransactionSql, (sp) => oneItem(sp as unknown as Db, c, today, since), (err) => {
      logger.warn({ err, game: c.game, shelf: c.shelf, item: c.item_id }, 'A report rule left an item as it was');
      return null;
    });
    if (got) done[got] += 1;
  }
  const parked = await tx<Candidate[]>`
    SELECT game, shelf, item_id, state FROM harness.report_items i
     WHERE state = 'person' AND decided_by IS NULL AND out_why IS NULL AND starts_with(said, ${PARKED}) AND last_at < now() - make_interval(days => ${NOTHING_DAYS})
       AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = i.game AND m.shelf = i.shelf AND m.item_id = i.item_id)
       AND NOT EXISTS (SELECT 1 FROM harness.report_words w WHERE w.game = i.game AND w.shelf = i.shelf AND w.item_id = i.item_id AND w.taken_at IS NULL)
       -- A fault of the app stays for the list of faults; left out here, so that many of them cannot crowd out the rest.
       AND NOT EXISTS (SELECT 1 FROM harness.report_complaints k WHERE k.game = i.game AND k.shelf = i.shelf AND k.item_id = i.item_id AND k.closed_at IS NULL AND k.class = 'app_fault')
     ORDER BY last_at, game, shelf, item_id LIMIT ${PER_STEP} FOR UPDATE SKIP LOCKED`;
  for (const c of parked) {
    const got = await besideTx(tx as unknown as TransactionSql, (sp) => nothingItem(sp as unknown as Db, c, since), (err) => {
      logger.warn({ err, game: c.game, shelf: c.shelf, item: c.item_id }, 'The nothing-to-check rule left an item as it was');
      return null;
    });
    if (got) done[got] += 1;
  }
  return done;
}

/**
 * A person opens again what a rule closed: it waits for a person, its complaints that the rule closed are open again, and
 * no rule touches it any more. Returns false when no rule closed it (or it changed meanwhile). Not a match row the finder
 * closed as moved: nobody judged it, its complaints sit at the pick, and that pick is what a person opens.
 */
export async function reopenRuled(tx: Db, item: WordItem, by: string): Promise<boolean> {
  const [row] = await tx<Array<{ decided_by: string }>>`SELECT decided_by FROM harness.report_items WHERE game = ${item.game} AND shelf = ${item.shelf} AND item_id = ${item.item_id}
    AND starts_with(decided_by, ${BY_RULE}) AND decided_by <> ${MOVED} AND state IN ('fine', 'bug') FOR UPDATE`;
  if (!row) return false;
  const key = tx`game = ${item.game} AND shelf = ${item.shelf} AND item_id = ${item.item_id}`;
  await tx`UPDATE harness.report_items SET state = 'person', said = ${`${REOPENED} by ${by.slice(0, 120)}: ${row.decided_by} taken back`.slice(0, 600)}, decided_at = now(), decided_by = NULL, round_id = NULL WHERE ${key}`;
  await tx`UPDATE harness.report_complaints SET closed_at = NULL, closed_by = NULL, touched_at = now() WHERE ${key} AND closed_by = ${row.decided_by}`;
  await tx`INSERT INTO harness.events (type, level, message, data) VALUES ('report_rule', 'info', ${`${by.slice(0, 120)} opened a report again that ${row.decided_by} had closed`}, ${tx.json({ kind: 'reopened', rule: row.decided_by, game: item.game, shelf: item.shelf, item_id: item.item_id } as never)})`;
  return true;
}

import { logger } from '../../core/logger.js';
import type { sql, TransactionSql } from '../../db/index.js';
import { besideTx } from '../../db/beside.js';
import { NO_ITEM } from '../game-reports/game-reports.schemas.js';
import { countryItemOf } from './harness.days.out.js';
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
export const SAMPLE = 'Sample of rule';
export const SAMPLE_EVERY = 10;
/** Minutes before a Tic Tac Toe report in which the board's answers are looked at. */
export const TTT_WINDOW_MINUTES = 15;
/** Items a step looks at. */
const PER_STEP = 60;

export type RuleName = 'ttt-already-used' | 'ttt-no-refusal' | 'ttt-not-in-cell' | 'closed-day';
export interface Verdict { rule: RuleName; reason: string }

export const rulesOn = async (db: Db): Promise<boolean> =>
  (await db<Array<{ on: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.policies WHERE key = ${RULES_ON} AND value = 'true'::jsonb) AS on`)[0]!.on;

// ── pure ───────────────────────────────────────────────────────────────────

/** Pure: the Georgian day. */
export const georgianDay = (now: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** Pure: whether every open complaint is one that the rule answers. Nothing open, or a report nobody has read yet: no. */
export function onlyOf(open: ReadonlyArray<ReadonlyArray<ComplaintClass>>, allowed: ReadonlySet<ComplaintClass>): boolean {
  return open.length > 0 && open.every((classes) => classes.length > 0 && classes.every((c) => allowed.has(c)));
}

/** Pure: of a rule's closures, counted from 1, the ones that go to a person. */
export const isSample = (n: number): boolean => n > 0 && n % SAMPLE_EVERY === 0;

export const closedSaid = (v: Verdict) => `Closed by rule ${v.rule}: ${v.reason}`.slice(0, 600);
export const sampleSaid = (v: Verdict) => `${SAMPLE} ${v.rule} (every ${SAMPLE_EVERY}th goes to a person): ${v.reason}. Look at it and decide`.slice(0, 600);

/** One answer typed on a Tic Tac Toe board, as the game judged it, with what is known of it now. */
export interface TttAttempt {
  outcome: string;
  reason: string | null;
  /** How many footballers the text named, and whether that list was cut. */
  count: number;
  truncated: boolean;
  /** The footballer the game resolved the text to, or its only candidate. */
  player: string | null;
  /** That footballer holds a claim in the same match from before this answer. */
  claimedBefore: boolean;
  /** He is in the square's list of the judge version that was active when the report came in, or of the one active now; null: not known. */
  inList: boolean | null;
  /** What the live check of that move said, when there was one. */
  live: string | null;
}
export type TttKind = 'none' | 'used' | 'not-in-cell' | 'open';

/** Pure: what one answer says about a report that a right answer was refused. */
export function tttKind(a: TttAttempt): TttKind {
  if (a.outcome === 'correct' || a.outcome === 'pass') return 'none';
  if (a.reason === 'player_already_used' && a.player && a.claimedBefore) return 'used';
  if (a.outcome === 'wrong' && a.reason === 'recognized_not_in_cell' && a.count === 1 && !a.truncated && a.player && a.inList === false && (a.live === null || a.live === 'refused')) return 'not-in-cell';
  return 'open';
}

/**
 * Pure: the rule that settles a Tic Tac Toe item, from the answers on its board before each of its reports; null when
 * any refusal there is not explained. A report without its answers (`null`) explains nothing.
 */
export function tttVerdict(reports: ReadonlyArray<readonly TttAttempt[] | null>): Verdict | null {
  if (reports.length === 0 || reports.some((r) => r === null)) return null;
  const kinds = reports.flatMap((r) => r!.map(tttKind));
  if (kinds.includes('open')) return null;
  const at = `on the board in the ${TTT_WINDOW_MINUTES} minutes before the report`;
  if (kinds.includes('not-in-cell')) return { rule: 'ttt-not-in-cell', reason: `every answer refused ${at} was either a footballer not in that square's list of the judge version active then and now, or one already placed earlier in the same match` };
  if (kinds.includes('used')) return { rule: 'ttt-already-used', reason: `every answer refused ${at} was a footballer already placed earlier in the same match` };
  return { rule: 'ttt-no-refusal', reason: `no answer was refused ${at}` };
}

/** Pure: the day and part of a daily item of a game whose reuse can be looked up, when the day is over. */
export function closedDay(game: string, shelf: string, itemId: string, today: string): { day: string; part: number } | null {
  if (shelf !== 'days' || !CLOSED_DAY_GAMES.has(game) || countryItemOf(shelf, itemId)) return null;
  const m = /^(\d{4}-\d{2}-\d{2}):(\d{1,2})$/.exec(itemId);
  return m && m[1]! < today ? { day: m[1]!, part: Number(m[2]) } : null;
}
/** Top 10 (by its topic) and What Minute? (by the goal). The other daily games name nothing that could be looked up elsewhere. */
export const CLOSED_DAY_GAMES: ReadonlySet<string> = new Set(['tenable', 'minuto']);

/** What a closed day's report may say: anything about its content. Not what is about the app, or words nobody read. */
export const CLOSED_DAY_CLASSES: ReadonlySet<ComplaintClass> = new Set(['fact_or_question_wrong', 'wrong_answer_accepted', 'answer_refused', 'translation', 'picture_or_name', 'silent', 'earlier']);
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

/** One place of a Top 10 list: its figure, and the tie-break figure where one is stored. */
export interface Slot { figure: { value: number; unit: string; tie?: number | null } }
/**
 * Pure: neighbouring places that nothing tells apart: the same figure, and the same tie-break figure or none stored. `eleventh`:
 * the first place outside the ten, where it is stored. Places are counted from 1.
 */
export function tiesOf(slots: readonly Slot[], eleventh: Slot | null = null): Array<[number, number]> {
  const all = eleventh ? [...slots, eleventh] : slots;
  const out: Array<[number, number]> = [];
  for (let i = 0; i + 1 < all.length; i += 1) {
    const a = all[i]!.figure, b = all[i + 1]!.figure;
    if (a.unit === 'none' || a.unit !== b.unit || a.value !== b.value) continue;
    if (a.tie != null && b.tie != null && a.tie !== b.tie) continue;
    out.push([i + 1, i + 2]);
  }
  return out;
}

/** Pure: the HQ line of the lists that hold a tie, or null when none does. */
export function tiesLine(found: ReadonlyArray<{ where: string; ties: ReadonlyArray<[number, number]> }>, most = 12): string | null {
  const tied = found.filter((f) => f.ties.length > 0);
  if (tied.length === 0) return null;
  const shown = tied.slice(0, most).map((f) => `${f.where} (places ${f.ties.map(([a, b]) => `${a}/${b}`).join(', ')})`);
  return `Top 10: ${tied.length} stored ${tied.length === 1 ? 'list has' : 'lists have'} two neighbouring places with the same figure, and no tie-break figure is stored, so their order may be arbitrary: ${shown.join('; ')}${tied.length > most ? `; and ${tied.length - most} more` : ''}. Check that the rule under the title tells them apart`;
}

// ── what the database says ─────────────────────────────────────────────────

interface Shown { id: string; at: Date; classes: ComplaintClass[] }
interface Candidate extends WordItem { state: string }

/** The answers on a board in the minutes before a report, judged again as above. */
async function boardAttempts(tx: Db, board: string, at: Date): Promise<TttAttempt[]> {
  const player = tx`coalesce(a.resolved_player_id, CASE WHEN a.resolution_diagnostics->'candidatePlayerIds'->>0 ~ '^[0-9a-f-]{36}$' THEN (a.resolution_diagnostics->'candidatePlayerIds'->>0)::uuid END)`;
  return tx<TttAttempt[]>`
    SELECT a.outcome, a.resolution_diagnostics->>'reason' AS reason, coalesce((a.resolution_diagnostics->>'candidateCount')::int, 0) AS count,
           coalesce((a.resolution_diagnostics->>'candidatesTruncated')::boolean, false) AS truncated, p.id::text AS player,
           EXISTS (SELECT 1 FROM football_grid_claims c WHERE c.match_id = a.match_id AND c.football_player_id = p.id AND c.created_at <= a.resolved_at) AS "claimedBefore",
           CASE WHEN rv.id IS NULL OR rv.status = 'revoked' OR h.unbound THEN NULL ELSE h.held END AS "inList",
           (SELECT l.outcome FROM football_grid_live_checks l WHERE l.command_inbox_id = a.inbox_id) AS live
      FROM football_grid_attempts a JOIN football_grid_matches m ON m.match_id = a.match_id
      LEFT JOIN LATERAL (SELECT ${player} AS id) p ON true
      -- The version that was active when the report came in, and the one that is active now: he must be in neither list.
      LEFT JOIN LATERAL (SELECT id, status FROM football_grid_judge_versions WHERE activated_at <= ${at} ORDER BY activated_at DESC LIMIT 1) rv ON true
      LEFT JOIN LATERAL (SELECT bool_or(s.unbound) AS unbound, bool_or(s.held) AS held FROM (
          SELECT rb.definition_id IS NULL OR cb.definition_id IS NULL AS unbound,
                 EXISTS (SELECT 1 FROM football_grid_criterion_players x WHERE x.judge_version_id = v.id AND x.definition_id = rb.definition_id AND x.football_player_id = p.id)
                 AND EXISTS (SELECT 1 FROM football_grid_criterion_players y WHERE y.judge_version_id = v.id AND y.definition_id = cb.definition_id AND y.football_player_id = p.id) AS held
            FROM football_grid_judge_versions v JOIN football_grid_boards b ON b.id = m.board_id
            LEFT JOIN football_grid_criterion_bindings rb ON rb.judge_version_id = v.id AND rb.criterion_id = b.row_criteria[a.cell_index / 3 + 1] AND rb.status = 'bound'
            LEFT JOIN football_grid_criterion_bindings cb ON cb.judge_version_id = v.id AND cb.criterion_id = b.column_criteria[a.cell_index % 3 + 1] AND cb.status = 'bound'
           WHERE v.id = rv.id OR v.status = 'active') s) h ON true
     WHERE m.board_id = ${board}::uuid AND a.resolved_at BETWEEN ${at}::timestamptz - make_interval(mins => ${TTT_WINDOW_MINUTES}) AND ${at}
     ORDER BY a.resolved_at`;
}

/** The rule for a Tic Tac Toe item: each report has to come from a match on that board. */
async function tttRule(tx: Db, item: WordItem, shown: readonly Shown[]): Promise<Verdict | null> {
  if (item.game !== 'football-grid' || item.shelf !== 'boards' || !onlyOf(shown.map((s) => s.classes), TTT_CLASSES)) return null;
  const board = /^([0-9a-f-]{36}):[0-8]$/.exec(item.item_id)?.[1];
  if (!board) return null;
  const reports = await tx<Array<{ id: string; at: Date }>>`
    SELECT r.id, r.created_at AS at FROM game_reports r JOIN football_grid_matches m ON m.match_id = CASE WHEN r.context ~ '^[0-9a-f-]{36}$' THEN r.context::uuid END AND m.board_id = ${board}::uuid
     WHERE r.id = ANY(${shown.map((s) => s.id)}::uuid[]) AND r.place = 'match'`;
  const byId = new Map(reports.map((r) => [r.id, r.at]));
  const seen: Array<TttAttempt[] | null> = [];
  for (const s of shown) { const at = byId.get(s.id); seen.push(at ? await boardAttempts(tx, board, at) : null); }
  return tttVerdict(seen);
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
  const verdict = await closedDayRule(tx, c, shown, today) ?? await tttRule(tx, c, shown);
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
    await tx`UPDATE harness.report_items SET state = 'fine', said = ${closedSaid(verdict)}, out_why = NULL, round_id = NULL, decided_at = now(), decided_by = ${`${BY_RULE}${verdict.rule}`} WHERE ${key}`;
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

/**
 * The rules' step of the Report Reader's loop, in its transaction and under its lock. Nothing at all while reports.rules.on
 * is not true. Each item in a savepoint of its own: one that fails is left as it was.
 */
export async function ruleStep(tx: Db, now: Date): Promise<{ closed: number; sample: number; parked: number }> {
  const done = { closed: 0, sample: 0, parked: 0 };
  if (!(await rulesOn(tx))) return done;
  const today = georgianDay(now), since = await wordsSince(tx);
  const rows = await tx<Candidate[]>`
    SELECT game, shelf, item_id, state FROM harness.report_items i
     WHERE state IN ('waiting', 'asked', 'person') AND decided_by IS NULL AND out_why IS NULL
       AND NOT starts_with(said, ${SAMPLE}) AND NOT starts_with(said, ${PARKED})
       AND (game = 'football-grid' OR (shelf = 'days' AND game = ANY(${[...CLOSED_DAY_GAMES]}::text[])) OR shelf = ${NO_ITEM} OR state = 'person')
       AND NOT EXISTS (SELECT 1 FROM harness.report_words w WHERE w.game = i.game AND w.shelf = i.shelf AND w.item_id = i.item_id AND w.taken_at IS NULL)
     ORDER BY last_at DESC, game, shelf, item_id LIMIT ${PER_STEP} FOR UPDATE SKIP LOCKED`;
  for (const c of rows) {
    const got = await besideTx(tx as unknown as TransactionSql, (sp) => oneItem(sp as unknown as Db, c, today, since), (err) => {
      logger.warn({ err, game: c.game, shelf: c.shelf, item: c.item_id }, 'A report rule left an item as it was');
      return null;
    });
    if (got) done[got] += 1;
  }
  return done;
}

// ── Top 10 ties, once a night ──────────────────────────────────────────────

const TIES = 'top10-ties';
const slotsOf = (list: unknown): Slot[] | null => {
  const slots = (list as { slots?: unknown } | null)?.slots;
  return Array.isArray(slots) && slots.every((s) => typeof s?.figure?.value === 'number' && typeof s?.figure?.unit === 'string') ? slots as Slot[] : null;
};

/** Stored Top 10 days to come, the countries' too, and the rooms' lists, held against tiesOf; one HQ line a night when any ties. */
export async function top10Ties(tx: Db, now: Date, since: Date): Promise<string | null> {
  if (!(await rulesOn(tx))) return null;
  const [told] = await tx<Array<{ yes: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.events WHERE type = 'day_build' AND created_at >= ${since} AND data->>'check' = ${TIES}) AS yes`;
  if (told!.yes) return null;
  const today = georgianDay(now);
  const lists = await tx<Array<{ where: string; list: unknown }>>`
    SELECT 'day ' || day::text AS where, list FROM tenable_days WHERE day >= ${today}::date
    UNION ALL SELECT 'day ' || day::text || ' of ' || upper(market), content FROM daily_country_days WHERE game = 'tenable' AND day >= ${today}::date AND out_at IS NULL
    UNION ALL SELECT 'room ' || item_id, payload FROM room_pool WHERE game = 'tenable' AND enabled
    ORDER BY 1`;
  const line = tiesLine(lists.flatMap((l) => { const s = slotsOf(l.list); return s ? [{ where: l.where, ties: tiesOf(s) }] : []; }));
  if (line) await tx`INSERT INTO harness.events (type, level, message, data) VALUES ('day_build', 'warn', ${line.slice(0, 1000)}, ${tx.json({ check: TIES } as never)})`;
  return line;
}

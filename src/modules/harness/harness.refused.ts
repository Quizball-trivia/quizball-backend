import type postgres from 'postgres';
import { z } from 'zod';
import { sql, type TransactionSql } from '../../db/index.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { hqService } from '../hq/hq.service.js';

// HQ → Content → Live map → Refused answers: typed answers our games refused and the daily check read again. The check
// sends one report a day from the football database's computer; a person can hold or approve what it proposes.

const DAYS_SHOWN = 60;
/** The newest of each state, so that the many held ones do not hide the ones that wait to be loaded. */
const SHOWN_PER_STATE = 400;
/** A wrong answer is only kept to look at. */
const KEEP_WRONG_DAYS = 60;
const DECIDED_TOLD = 2_000;

const count = z.number().int().min(0).max(10_000_000);
const game = z.string().regex(/^[a-z0-9-]{2,60}$/);
const day = z.string().date();
const id = z.string().regex(/^[a-f0-9]{16,40}$/);
const verdict = z.enum(['right', 'wrong', 'unsure']);
const state = z.enum(['found', 'ready', 'added', 'held', 'rejected']);
const once = <T>(key: (row: T) => string) => (rows: T[]) => new Set(rows.map(key)).size === rows.length;

const answerSchema = z.object({
  id, game, question: z.string().trim().min(1).max(300), answer: z.string().trim().min(1).max(120), players: count.min(1), verdict,
  reason: z.string().trim().max(500).default(''), cause: z.string().trim().max(120).default(''), action: z.string().trim().max(300).default(''), state,
  /** Who or what mends it. */
  owner: z.string().trim().max(80).default(''),
  /** The live game, played with it just now, refuses it: an answer that was added is open again. */
  refusedNow: z.boolean().default(false),
}).strict()
  .refine((a) => !a.refusedNow || (a.verdict === 'right' && (a.state === 'found' || a.state === 'ready')), 'Only a right answer that waits can be refused now')
  .refine((a) => a.verdict === 'right' || (a.state !== 'ready' && a.state !== 'added'), 'Only a right answer can be ready or added');

/** `different` and the rest came with the reading of every refusal (28 December 2026): an older line has none of it. */
const gameSchema = z.object({
  game, refused: count, judged: count, right: count, unsure: count, spentCents: z.number().min(0).max(100_000),
  different: count.optional(), fixed: count.optional(), open: count.optional(), unclear: count.optional(), sampled: count.optional(), sampleRight: count.optional(),
  /** Of the judged: read by one outside reader, by two. The others were clear from our own football database. */
  readOnce: count.optional(), readTwice: count.optional(),
  notRead: z.string().trim().max(200).default(''),
}).strict()
  .refine((g) => g.judged <= g.refused && g.right + g.unsure + (g.unclear ?? 0) <= g.judged && (g.fixed ?? 0) + (g.open ?? 0) <= g.right && (g.sampleRight ?? 0) <= (g.sampled ?? 0)
    && (g.readOnce ?? 0) + (g.readTwice ?? 0) <= g.judged, 'The numbers do not add up');

/** What watches the checking itself, once a day. */
const checksSchema = z.object({ wrongMen: count, wrongMenIn: count, tests: count, testsBroken: count, skipped: count, skippedRight: count, late: count }).strict()
  .refine((c) => c.wrongMenIn <= c.wrongMen && c.testsBroken <= c.tests && c.skippedRight <= c.skipped, 'The checks do not add up');

const percent = z.number().min(0).max(100);
const share = z.object({ share: percent, low: percent, high: percent }).strict().refine((s) => s.low <= s.share && s.share <= s.high, 'The share is outside its range');
/** The random check over all games, each weighted by how many refusals it has, in percent with its 95% range: refused wrongly, and refused still. */
const sampleSchema = z.object({ days: count.min(1), read: count.min(1), wrong: share, open: share }).strict();

/** What went into the games by itself last night (at most 100), each tried on the real games before and after, and what was taken back. */
const loadsSchema = z.object({
  on: z.boolean(), spellings: count, facts: count, undone: count, /** Proved, for another night. */ waiting: count, note: z.string().trim().max(300).default(''),
  items: z.array(z.object({
    answer: z.string().trim().min(1).max(120), means: z.string().trim().min(1).max(120), game, state: z.enum(['in', 'undone', 'left out']), why: z.string().trim().max(200).default(''),
  }).strict()).max(200),
}).strict().refine((l) => l.spellings + l.facts <= 100, 'More than a night may put in')
  .refine((l) => l.items.filter((i) => i.state === 'in').length === l.spellings + l.facts && l.items.filter((i) => i.state === 'undone').length === l.undone, 'The answers do not add up to the totals');

/** One day's report. A day with more answers than fit is sent in several calls, each with the same games. */
export const refusedReportSchema = z.object({
  day,
  games: z.array(gameSchema).min(1).max(40).refine(once((g) => g.game), 'A game is named twice'),
  answers: z.array(answerSchema).max(400).refine(once((a) => a.id), 'An answer is sent twice'),
  checks: checksSchema.optional(),
  sample: sampleSchema.optional(),
  /** Games whose refused answers nobody collects yet, and why. */
  notCollected: z.array(z.object({ game, why: z.string().trim().min(1).max(200) }).strict()).max(20).optional(),
  loads: loadsSchema.optional(),
}).strict().refine((r) => r.checks !== undefined || (r.sample === undefined && r.notCollected === undefined && r.loads === undefined), 'The random check goes with the other checks')
  .refine((r) => r.answers.every((a) => r.games.some((g) => g.game === a.game)), 'An answer of a game the report does not name');
export type RefusedReport = z.infer<typeof refusedReportSchema>;

export const refusedQuerySchema = z.object({ game: game.optional(), verdict: verdict.optional() });
export type RefusedQuery = z.infer<typeof refusedQuerySchema>;
export const refusedParamSchema = z.object({ id });
/** ready = approved: the loading step may take it. Nothing is loaded by this. */
export const decideRefusedBodySchema = z.object({ state: z.enum(['ready', 'held']) }).strict();
export type DecideRefused = z.infer<typeof decideRefusedBodySchema>;

export interface RefusedDay {
  day: string; game: string; refused: number; judged: number; right: number; unsure: number; spentCents: number;
  different: number | null; fixed: number | null; open: number | null; unclear: number | null; sampled: number | null; sampleRight: number | null;
  readOnce: number | null; readTwice: number | null; notRead: string;
}
export type RefusedChecks = { day: string; sample: z.infer<typeof sampleSchema> | null; notCollected: Array<{ game: string; why: string }>; loads: z.infer<typeof loadsSchema> | null } & z.infer<typeof checksSchema>;
export interface RefusedCause { cause: string; /** Different answers, and how many times they were typed. */ answers: number; typed: number; added: number; ready: number }
export interface RefusedAnswer {
  id: string; day: string; game: string; question: string; answer: string; players: number; verdict: z.infer<typeof verdict>;
  reason: string; cause: string; action: string; owner: string; state: z.infer<typeof state>; stateAt: string; stateBy: string | null;
}
interface AnswerRow extends Omit<RefusedAnswer, 'stateAt' | 'stateBy'> { state_at: Date; state_by: string | null }
const answerOf = ({ state_at, state_by, ...a }: AnswerRow): RefusedAnswer => ({ ...a, stateAt: state_at.toISOString(), stateBy: state_by });

type And = postgres.PendingQuery<postgres.Row[]>;
const readAnswers = (where: And) => sql<AnswerRow[]>`
  SELECT id, day::text AS day, game, question, answer, players, verdict, reason, cause, action, owner, state, state_at, state_by
  FROM harness.refused_answers ${where}`;

/** Of `a`: a person really has to judge it: found right or not clear, nobody's yet, and no program's to mend. (HQ's page has the same rule: needsPersonAnswers.) */
const forPerson = () => sql`a.verdict <> 'wrong' AND a.state IN ('found', 'held') AND a.state_by IS NULL AND a.action !~* ${"is not in the games[’'] own list"} AND (btrim(a.owner) = '' OR btrim(a.owner) ~* '^(person|owner|human)$')`;
/** What a page that only decides shows of one: not how many players typed it. */
export type WaitingRefused = Pick<RefusedAnswer, 'id' | 'game' | 'question' | 'answer' | 'verdict' | 'reason' | 'action' | 'state'>;
const WAITING_SHOWN = 100;
const waitingRows = (and: And) => sql<WaitingRefused[]>`
  SELECT a.id, a.game, a.question, a.answer, a.verdict, a.reason, a.action, a.state FROM harness.refused_answers a WHERE ${forPerson()} ${and} ORDER BY a.verdict = 'right' DESC, a.day DESC, a.players DESC, a.id LIMIT ${WAITING_SHOWN}`;

export const refusedAnswers = {
  waiting: async (and: And): Promise<WaitingRefused[]> => (await waitingRows(and)).map((a) => ({ ...a })),
  waitingCount: async (and: And): Promise<number> => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.refused_answers a WHERE ${forPerson()} ${and}`)[0]!.n,
  waitingOne: async (id: string): Promise<WaitingRefused | undefined> => (await waitingRows(sql`AND a.id = ${id}`))[0],
  /** Takes a person's own word back: it waits again. `at`: when their word was written. */
  async putBack(id: string, state: string, at: string, by: string): Promise<void> {
    const back = await sql`UPDATE harness.refused_answers SET state = ${state}, decided = NULL, state_by = NULL, state_at = now() WHERE id = ${id} AND state_by = ${by} AND state IN ('ready', 'held') AND date_trunc('milliseconds', state_at) = ${at}::text::timestamptz`;
    if (back.count === 0) throw new ConflictError('It changed since, so it cannot be undone: the game may take it already.');
  },

  /** The check's own machine sends a day; the same day again replaces it. Tells what people decided, of any day. */
  async receive(report: RefusedReport): Promise<{ written: number; decided: Array<{ id: string; state: string }> }> {
    return sql.begin(async (t: TransactionSql) => {
      const tx = t as unknown as typeof sql;
      await tx`DELETE FROM harness.refused_days WHERE day = ${report.day} AND NOT (game = ANY(${report.games.map((g) => g.game)}))`;
      await tx`
        INSERT INTO harness.refused_days (day, game, refused, judged, was_right, unsure, spent_cents, different, fixed, still_open, unclear, sampled, sample_right, read_once, read_twice, not_read)
        SELECT ${report.day}::date, g.game, g.refused, g.judged, g."right", g.unsure, g."spentCents", g.different, g.fixed, g.open, g.unclear, g.sampled, g."sampleRight", g."readOnce", g."readTwice", g."notRead"
        FROM jsonb_to_recordset(${tx.json(report.games as never)}) AS g(game text, refused int, judged int, "right" int, unsure int, "spentCents" numeric,
          different int, fixed int, open int, unclear int, sampled int, "sampleRight" int, "readOnce" int, "readTwice" int, "notRead" text)
        ON CONFLICT (day, game) DO UPDATE SET refused = excluded.refused, judged = excluded.judged, was_right = excluded.was_right,
          unsure = excluded.unsure, spent_cents = excluded.spent_cents, different = excluded.different, fixed = excluded.fixed, still_open = excluded.still_open,
          unclear = excluded.unclear, sampled = excluded.sampled, sample_right = excluded.sample_right, read_once = excluded.read_once, read_twice = excluded.read_twice, not_read = excluded.not_read`;
      if (report.checks) {
        const c = report.checks;
        await tx`
          INSERT INTO harness.refused_checks (day, wrong_men, wrong_men_in, tests, tests_broken, skipped, skipped_right, late, sample, not_collected, loads)
          VALUES (${report.day}, ${c.wrongMen}, ${c.wrongMenIn}, ${c.tests}, ${c.testsBroken}, ${c.skipped}, ${c.skippedRight}, ${c.late},
            ${report.sample ? tx.json(report.sample) : null}, ${tx.json(report.notCollected ?? [])}, ${report.loads ? tx.json(report.loads) : null})
          ON CONFLICT (day) DO UPDATE SET wrong_men = excluded.wrong_men, wrong_men_in = excluded.wrong_men_in, tests = excluded.tests, tests_broken = excluded.tests_broken,
            skipped = excluded.skipped, skipped_right = excluded.skipped_right, late = excluded.late, sample = excluded.sample, not_collected = excluded.not_collected, loads = coalesce(excluded.loads, harness.refused_checks.loads), sent_at = now()`;
      }
      // An older day sent again does not overwrite what a newer one said. A person's decision is kept apart from what the
      // game does: an answer the game accepts by now is added and stays so, until the game is seen to refuse it again.
      const kept = tx`coalesce(f.decided, CASE WHEN f.state_by IS NOT NULL AND f.state IN ('ready', 'held') THEN f.state END)`;
      const next = tx`CASE WHEN excluded.state = 'added' OR (f.state = 'added' AND NOT (f.id = ANY(${report.answers.filter((a) => a.refusedNow).map((a) => a.id)}))) THEN 'added' ELSE coalesce(${kept}, excluded.state) END`;
      const written = await tx<Array<{ id: string }>>`
        INSERT INTO harness.refused_answers AS f (id, day, game, question, answer, players, verdict, reason, cause, action, owner, state)
        SELECT a.id, ${report.day}::date, a.game, a.question, a.answer, a.players, a.verdict, a.reason, a.cause, a.action, a.owner, a.state
        FROM jsonb_to_recordset(${tx.json(report.answers as never)})
          AS a(id text, game text, question text, answer text, players int, verdict text, reason text, cause text, action text, owner text, state text)
        ON CONFLICT (id) DO UPDATE SET day = excluded.day, question = excluded.question, answer = excluded.answer, players = excluded.players,
          -- A new doubt does not undo a person's word by itself. Found wrong later, it says so: a game accepts it.
          verdict = CASE WHEN excluded.verdict = 'unsure' AND (f.state = 'added' OR (f.state = 'ready' AND f.state_by IS NOT NULL)) THEN f.verdict ELSE excluded.verdict END,
          reason = excluded.reason, cause = excluded.cause, action = excluded.action, owner = excluded.owner, decided = ${kept},
          state = ${next}, state_at = CASE WHEN f.state = ${next} THEN f.state_at ELSE now() END
        WHERE f.day <= excluded.day RETURNING id`;
      await tx`DELETE FROM harness.refused_answers WHERE verdict = 'wrong' AND state_by IS NULL AND day < ${report.day}::date - ${KEEP_WRONG_DAYS}::int`;
      const decided = await tx<Array<{ id: string; state: string }>>`
        SELECT id, state FROM harness.refused_answers 
         WHERE state_by IS NOT NULL AND (id = ANY(${report.answers.map((a) => a.id)}) OR id IN (
           SELECT id FROM harness.refused_answers WHERE state_by IS NOT NULL AND state IN ('ready', 'held') ORDER BY state_at DESC LIMIT ${DECIDED_TOLD}))`;
      return { written: written.length, decided: decided.map((d) => ({ ...d })) };
    });
  },

  async list(query: RefusedQuery = {}) {
    const where = sql`WHERE true ${query.game ? sql`AND game = ${query.game}` : sql``} ${query.verdict ? sql`AND verdict = ${query.verdict}` : sql``}`;
    const [days, answers, states, causes, checks, open] = await boundedAll([
      () => sql<RefusedDay[]>`
        SELECT day::text AS day, game, refused, judged, was_right AS "right", unsure, spent_cents::float8 AS "spentCents",
               different, fixed, still_open AS "open", unclear, sampled, sample_right AS "sampleRight", read_once AS "readOnce", read_twice AS "readTwice", not_read AS "notRead"
        FROM harness.refused_days
        WHERE day > (SELECT max(day) FROM harness.refused_days) - ${DAYS_SHOWN}::int ORDER BY day DESC, refused DESC, game`,
      () => readAnswers(sql`WHERE id IN (
        SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY state ORDER BY day DESC, players DESC, id) AS place FROM harness.refused_answers ${where}) p WHERE place <= ${SHOWN_PER_STATE}
      ) ORDER BY day DESC, players DESC, id`),
      () => sql<Array<{ state: string; n: number }>>`SELECT state, count(*)::int AS n FROM harness.refused_answers WHERE verdict <> 'wrong' GROUP BY state`,
      () => sql<RefusedCause[]>`
        SELECT cause, count(*)::int AS answers, sum(players)::int AS typed, count(*) FILTER (WHERE state = 'added')::int AS added, count(*) FILTER (WHERE state IN ('found', 'ready'))::int AS ready
        FROM harness.refused_answers WHERE verdict <> 'wrong' AND cause <> '' ${query.game ? sql`AND game = ${query.game}` : sql``} GROUP BY cause ORDER BY 2 DESC, cause`,
      () => sql<RefusedChecks[]>`
        SELECT day::text AS day, wrong_men AS "wrongMen", wrong_men_in AS "wrongMenIn", tests, tests_broken AS "testsBroken", skipped, skipped_right AS "skippedRight", late, sample, not_collected AS "notCollected", loads
        FROM harness.refused_checks ORDER BY day DESC LIMIT ${DAYS_SHOWN}`,
      () => sql<Array<{ game: string; n: number }>>`SELECT game, count(*)::int AS n FROM harness.refused_answers WHERE verdict = 'right' AND state IN ('found', 'ready', 'held') GROUP BY game`,
    ], 1);
    const sum = (key: 'refused' | 'judged' | 'right' | 'unsure' | 'spentCents') => Math.round(days.reduce((t, d) => t + d[key], 0) * 100) / 100;
    return {
      days: days.map((d) => ({ ...d })),
      answers: answers.map(answerOf),
      /** Why right and unsure answers were refused, the most common first. */
      causes: causes.map((c) => ({ ...c })),
      checks: checks.map((c) => ({ ...c })),
      totals: {
        refused: sum('refused'), judged: sum('judged'), right: sum('right'), unsure: sum('unsure'), spentCents: sum('spentCents'),
        /** Wrong refusals that are still refused: the number to bring to zero. */
        open: open.reduce((n, g) => n + g.n, 0),
        openByGame: Object.fromEntries(open.map((g) => [g.game, g.n])),
        /** Right and unsure answers by where they stand, whatever the filter. */
        states: Object.fromEntries(state.options.map((s) => [s, states.find((x) => x.state === s)?.n ?? 0])),
      },
    };
  },

  /** A person holds or approves a proposed answer. Approved means 'ready': nothing goes into a game here. */
  async decide(answerId: string, body: DecideRefused, userId: string | null | undefined): Promise<RefusedAnswer> {
    return refusedAnswers.decideAs(answerId, body, (await hqService.actingMember(userId)).name);
  },

  /** `first`: only while nobody else has decided it. */
  async decideAs(answerId: string, body: DecideRefused, by: string, first = false): Promise<RefusedAnswer> {
    const [row] = await sql<AnswerRow[]>`
      UPDATE harness.refused_answers SET state = ${body.state}, decided = ${body.state}, state_by = ${by}, state_at = now()
      WHERE id = ${answerId} AND verdict <> 'wrong' AND state <> 'added' ${first ? sql`AND state_by IS NULL` : sql``}
      RETURNING id, day::text AS day, game, question, answer, players, verdict, reason, cause, action, owner, state, state_at, state_by`;
    if (row) return answerOf(row);
    const [held] = (await readAnswers(sql`WHERE id = ${answerId}`)).map(answerOf);
    if (!held) throw new NotFoundError('Answer not found');
    if (first && held.stateBy) throw new ConflictError('Somebody decided it meanwhile. Load the page again.');
    throw new ConflictError(held.state === 'added' ? 'The game accepts it already.' : 'It was found wrong, so there is nothing to approve.');
  },
};

import type { Sql } from 'postgres';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { sql } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { makerIsOn, makerRan } from '../harness/harness.maker-switches.js';
import { checksConfigured, checksEnabled, deepSearch, type Check, type OpenQuestion } from '../open-answers/open-answers.check.js';
import { takeFrom } from './sky-shot.judge.js';
import { questionContentSchema, type QuestionContent } from './sky-shot.library.js';
import { canonical } from '../pistas/pistas.seed.js';
import { answerKey } from './sky-shot.match.js';
import { logChange } from './sky-shot.origin.js';
import { basisOf, skyShotHq, type Basis } from './sky-shot.questions.js';

/**
 * Sky Shot learns from what players type. Once an hour it takes the verdicts nobody reviewed yet and gives each a
 * second, unhurried look at the web, from the text as the player typed it:
 * - an answer nobody could settle is settled by it;
 * - a new answer goes into the question's list when the second look says yes, names the same one and shows the page,
 *   with its name written in every language; a new spelling goes in when the second look says yes, with a page, and
 *   names that listed answer exactly (by one of its stored names, never by a near spelling);
 * - a refusal that several players ran into is looked at again, also on a complete list (a spelling the list lacks);
 * - what the two looks disagree on is marked unsure and is left to a person in HQ.
 * Nothing is settled without a page the search found.
 * A question in today's day waits until the day is over: an answer must not change its points while people play for
 * rank. Everything it does is in sky_shot_changes.
 */
const EVERY_MS = 60 * 60_000;
const BATCH = 40;
const SEARCH_MS = 45_000;
const TRIES = 3;
/** Players who typed the same refused answer before the refusal is looked at again. */
const DOUBTED = 3;
type Db = Sql;

interface Row { id: string; question_id: string; typed: string; fits: boolean; unsure: boolean; name: string | null; tier: number | null; answer_id: string | null; content: unknown }
export interface LearnDeps {
  sql: Db;
  search: Check;
  take: () => Promise<boolean>;
  /** Whether checks run now: the subscription can reach its limit in the middle of a run. */
  open: () => boolean;
  /** Puts the judged answer (or spelling) into the question's list; false when HQ was faster; throws when it cannot. */
  takeIn: (judgementId: string, answer: { name: string; tier: number; source: string | null; answerId?: string }, basis: Basis) => Promise<boolean>;
  now: () => Date;
}
export interface Learned { looked: number; answers: number; spellings: number; settled: number; disputed: number; spent: boolean }
type Outcome = keyof Omit<Learned, 'looked' | 'spent'>;

/** The listed answer that `name` is exactly (any of its stored names or spellings, in any language); never a near spelling. */
export function exactAnswer(content: Pick<QuestionContent, 'answers'>, name: string | null | undefined): number | null {
  const key = name ? answerKey(name) : '';
  if (!key) return null;
  const index = content.answers.findIndex((a) => [...Object.values(a.name), ...a.alt].some((n) => typeof n === 'string' && answerKey(n) === key));
  return index === -1 ? null : index;
}

/** Takes a batch no other server has; a row is looked at again after a day. */
const claim = (db: Db, today: string) => db<Row[]>`
  WITH due AS (
    SELECT j.id FROM sky_shot_judgements j
    WHERE j.review = 'pending' AND NOT j.refused AND (j.fits OR j.unsure OR j.asked >= ${DOUBTED}) AND j.learn_tries < ${TRIES}
      AND (j.learned_at IS NULL OR j.learned_at < now() - interval '20 hours')
      AND NOT EXISTS (SELECT 1 FROM sky_shot_days d WHERE d.day = ${today} AND d.prompts->'prompts' @> jsonb_build_array(jsonb_build_object('id', j.question_id)))
    ORDER BY j.asked DESC, j.created_at LIMIT ${BATCH} FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE sky_shot_judgements j SET learned_at = now()
  FROM due, sky_shot_questions q WHERE j.id = due.id AND q.id = j.question_id
  RETURNING j.id, j.question_id, j.typed, j.fits, j.unsure, j.name, j.tier, j.answer_id, q.content`;

async function learnOne(row: Row, content: QuestionContent, deps: LearnDeps): Promise<Outcome | 'spent' | null> {
  const byId = row.answer_id ? content.answers.findIndex((a) => a.id === row.answer_id) : -1;
  const listed = row.fits ? (byId !== -1 ? byId : exactAnswer(content, row.name)) : null;
  // A complete list has no other right answers: only a spelling of a listed one is worth a look (a refusal may be one).
  // Anything else is HQ's, and never claimed again.
  if (!content.open && row.fits && listed === null) {
    await deps.sql`UPDATE sky_shot_judgements SET learn_tries = ${TRIES} WHERE id = ${row.id}`;
    return null;
  }
  if (!deps.open() || !(await deps.take())) return 'spent';
  const question: OpenQuestion = { question: content.question.en, rule: content.rule, kind: content.kind };
  const said = await deps.search(question, row.typed, SEARCH_MS);
  // Nothing was looked up: not one of its tries.
  if (!said && !deps.open()) return 'spent';
  await deps.sql`UPDATE sky_shot_judgements SET learn_tries = learn_tries + 1 WHERE id = ${row.id}`;
  // Only a verdict the search found a page for settles anything.
  if (!said || said.verdict === 'unsure' || !said.source) return null;
  const right = said.verdict === 'yes';
  const basis = basisOf(content);

  /**
   * The new verdict and its line in the log, together; null when HQ decided it, or changed what the question asks,
   * meanwhile. An accepted answer gets the rarity it already has (listed, or accepted in another spelling).
   */
  const record = (kind: 'settled' | 'disputed', change: { fits: boolean; unsure: boolean }, detail: string) => deps.sql.begin(async (transaction) => {
    const tx = transaction as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`sky-shot-accepted|${row.question_id}`}))`;
    const [question] = await tx<Array<{ content: unknown }>>`SELECT content FROM sky_shot_questions WHERE id = ${row.question_id} FOR UPDATE`;
    const now = questionContentSchema.safeParse(question?.content);
    if (!now.success || canonical(basisOf(now.data)) !== canonical(basis)) return null;
    const name = said.name || row.name;
    let tier: number | null = change.fits ? row.tier ?? said.rarity : null;
    if (change.fits && name) {
      const index = exactAnswer(now.data, name);
      if (index !== null) tier = now.data.answers[index].tier;
      else {
        const others = await tx<Array<{ name: string; tier: number }>>`
          SELECT name, tier FROM sky_shot_judgements
          WHERE question_id = ${row.question_id} AND id <> ${row.id} AND fits AND NOT unsure AND name IS NOT NULL AND tier IS NOT NULL AND answer_id IS NULL ORDER BY created_at`;
        tier = others.find((o) => answerKey(o.name) === answerKey(name))?.tier ?? tier;
      }
    }
    const [done] = await tx`
      UPDATE sky_shot_judgements SET fits = ${change.fits}, unsure = ${change.unsure}, searched = true, source_url = ${said.source},
        name = ${name}, tier = ${tier}, learn_tries = ${kind === 'disputed' ? TRIES : 0}
      WHERE id = ${row.id} AND review = 'pending' RETURNING id`;
    if (!done) return null;
    await logChange(tx, { questionId: row.question_id, actor: 'learner', kind, detail, source: said.source });
    return kind;
  }) as Promise<Outcome | null>;

  // On a complete list a right answer is a listed one; a "right" one outside it is a gap for HQ, not an answer.
  if (row.unsure && right && !content.open && exactAnswer(content, said.name) === null) return record('disputed', { fits: false, unsure: true }, `${said.name}: right, says a search, but not in the complete list`);
  if (row.unsure) return record('settled', { fits: right, unsure: false }, `${said.name || row.typed}: ${right ? 'right' : 'wrong'}`);
  if (!row.fits) return right ? record('disputed', { fits: false, unsure: true }, `${said.name}: refused at first, a second look says it is right`) : null;
  const named = exactAnswer(content, said.name);
  const agree = right && (listed !== null ? named === listed : named === null && answerKey(said.name) === answerKey(row.name ?? ''));
  if (!agree) return record('disputed', { fits: false, unsure: true }, `${row.name ?? row.typed}: two looks disagree`);
  const took = await deps.takeIn(row.id, { name: listed !== null ? content.answers[listed].name.en : (row.name ?? said.name), tier: row.tier ?? said.rarity, source: said.source, answerId: listed !== null ? content.answers[listed].id : undefined }, basis);
  return took ? (listed !== null ? 'spellings' : 'answers') : null;
}

export async function learn(deps: LearnDeps): Promise<Learned> {
  const out: Learned = { looked: 0, answers: 0, spellings: 0, settled: 0, disputed: 0, spent: false };
  const rows = await claim(deps.sql, releaseDay(deps.now()));
  for (const row of rows) {
    const content = questionContentSchema.safeParse(row.content);
    if (!content.success) continue;
    out.looked += 1;
    try {
      const did = await learnOne(row, content.data, deps);
      if (did === 'spent') {
        // Today's searches are used up, or the check has closed: what was claimed and not looked at is first in line next time.
        await deps.sql`UPDATE sky_shot_judgements SET learned_at = NULL WHERE id = ANY(${rows.slice(rows.indexOf(row)).map((r) => r.id)})`;
        out.looked -= 1;
        out.spent = true;
        break;
      }
      if (did) out[did] += 1;
    } catch (error) {
      // It stays pending in HQ, and is tried again tomorrow.
      logger.warn({ err: error, judgement: row.id }, 'Sky Shot could not learn an answer');
    }
  }
  return out;
}

let stop: (() => void) | null = null;
let running = false;
export function startSkyShotLearner(): void {
  stop ??= startSweepInterval(() => {
    if (running || !checksConfigured() || !config.ANSWER_LEARNING_ENABLED || !makerIsOn('sky-shot-learner')) return;
    // It looks things up with the live answer check, so it stops with it.
    if (!checksEnabled()) {
      makerRan('sky-shot-learner', 'nothing', 'Waiting: the live answer check is switched off');
      return;
    }
    running = true;
    learn({ sql: sql as unknown as Db, search: deepSearch, open: checksEnabled, take: () => takeFrom('learning', 'search'), takeIn: skyShotHq.learned, now: () => new Date() })
      .then((out) => {
        if (out.looked) logger.info({ ...out }, 'Sky Shot learned from players');
        makerRan('sky-shot-learner', 'ok', out.looked ? `Looked at ${out.looked}: ${out.answers} new answers, ${out.spellings} spellings` : out.spent ? "No search left for now; it goes on when there is" : 'No new answers to look at');
      })
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'Sky Shot learning failed');
        makerRan('sky-shot-learner', 'failed', 'The run stopped on an error');
      })
      .finally(() => { running = false; });
  }, EVERY_MS);
}

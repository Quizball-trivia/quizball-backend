import { BadRequestError, ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { BY_CLIP, GATE, GATE_VERSION, GOAL_AGENT, GOAL_STEPS, NO_SHA, askedInVain, askedOf, brokenIn, drawStamp, drawnSchema, fitted, gated, goalCard, goalInput, goalMoved, languagesMissing, markIn, notCopied, otherGoal, owed, ownFaults, playedPart, sameClip, sameWords, shownMark, textsKept, timeIn, usedUp, wholeGoalPlayed, withClipOf, type AskedOf, type Goal, type GoalCard, type GoalCardRow, type GoalMove, type GoalRow, type NoCopy } from './harness.goal-boards.rules.js';
import { bytesNamed, clipSha, clipStands, fixedClip } from './harness.goal-clip.js';
import { textsFor } from './harness.goal-gate.js';
import type { Built } from './harness.goal-texts.js';
import { gaveWay } from './harness.rounds.js';

// The Goal maker: every day a few goals of Guess the Goal are drawn from their video clips, compared with them, and their
// texts checked. What an answer means is decided in harness.goal-boards.rules.ts; this file keeps the books
// (harness.goal_boards). It ends with a person, or, when `goals.auto` is on, with a second reader and the gate
// (harness.goal-gate.ts), a few a day. Only `putIn` puts a goal in the game, and what it replaced is kept.

type Db = typeof sql;
type J = Record<string, unknown>;
/** Behind the games' own work: nobody waits for a goal today. */
const PRIORITY = 7;
const FROM_HOUR = 6;
/** So many waiting for a person, and no more are drawn: each one is paid for. (When HQ has no number of its own.) */
const MOST_WAITING = 12;
/** One that came to nothing for no fault of its own is tried once more after this. */
const REST_DAYS = 7;
const MOST_DROPS = 2;
const LOCK = 'harness_goal_boards';

interface Row extends GoalRow { goal_id: string; clip: string; answer: J | null; job_id: string | null }
/** `wrote`: the title and answers that came with the board, and then the ones before them are kept too. */
type Before = Pick<Goal, 'players' | 'steps' | 'fun_fact' | 'bonus' | 'status'> & { mirrored_url?: string | null; title?: unknown; options?: unknown; wrote?: Built; of?: AskedOf };
const json = (db: Db, value: unknown) => db.json(value as never);
const orNull = (db: Db, value: unknown) => (value == null ? null : json(db, value));
const event = (db: Db, message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('goal_boards', 'info', ${message.slice(0, 1000)})`;
/** (Of `goal_choreographies g`.) */
const goalOf = (db: Db) => db`g.id, g.slug, g.status, g.difficulty, g.title, g.options, g.fun_fact, g.bonus, g.players, g.steps, g.scorer, g.match_label, g.year, g.goal_ordinal, g.schema_version, g.video_url, g.mirrored_url, g.clip_start_s, g.clip_end_s`;

/** One at a time over all servers, in a transaction; null: another one is at it. */
const alone = <T>(work: (tx: Db) => Promise<T>): Promise<T | null> => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  const [mine] = await tx<Array<{ yes: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK})) AS yes`;
  if (!mine!.yes) gaveWay();
  return mine!.yes ? work(tx) : null;
}) as Promise<T | null>;

interface Rules { on: boolean; perDay: number; auto: boolean; autoPerDay: number; mostCalls: number; mostWaiting: number }
/** `held`: nobody can turn a switch until this transaction ends, so what HQ shows as off is off. */
async function rulesNow(db: Db = sql, held = false): Promise<Rules> {
  if (held) await db`SELECT 1 FROM harness.policies WHERE key IN ('goals.on', 'goals.auto', 'goals.auto_per_day') ORDER BY key FOR SHARE`;
  const [r] = await db<Rules[]>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'goals.on'), false) AS on, coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'goals.per_day'), 0) AS "perDay",
           coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'goals.auto'), false) AS auto, coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'goals.auto_per_day'), 0) AS "autoPerDay",
           harness.goal_calls_most('goals.calls_per_goal') AS "mostCalls", coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'goals.most_waiting'), ${MOST_WAITING}) AS "mostWaiting"`;
  return r!;
}

/** What only the gate asks for: a second reader, a second look, and what it sends back itself. A person's own request is never the gate's, whatever stands beside it. (Of `harness.goal_boards b`.) */
const gateWork = (db: Db) => db`(b.state IN ('read', 'look') OR (b.state IN ('draw', 'check') AND b.said ? 'gate_work' AND NOT b.said ? 'hand'))`;
/** The board is about the clip the goal has: under its own name or, before it is in the game, under the one it was copied from. (Of `harness.goal_boards b` and `goal_choreographies g`.) */
const onItsClip = (db: Db, b = 'b') => db`(${db(b)}.clip = g.mirrored_url OR ${db(b)}.said ->> 'from' = g.mirrored_url)`;
/**
 * Of `harness.goal_boards o`: a real person took this goal in hand, and that stays with the person:
 * - refused it (`person`), or took it out in any way (`undone`: the editor's undo, a bad mark, a change by hand in the CMS);
 * - sent it back or took back a word (`hand_by`, written only on the paths a signed-in person takes);
 * - an older row held by hand under the name of a real person in HQ. A Claude's word, or a row written outside this code, is not.
 */
const inAPersonsHand = (db: Db) => db`(o.said ? 'person' OR o.state = 'undone' OR o.said ? 'hand_by'
  OR (o.said -> 'hand' = 'true'::jsonb AND o.decided_by IN (SELECT m.name FROM hq.members m WHERE m.kind = 'human' AND m.status = 'active')))`;
/** What a person is asked for a goal whose clip does not show the move from its start. */
export const ANOTHER_CLIP = 'Needs another clip from the start of the move';
/** The gate's word for a board that begins after the move did (harness.goal-boards.rules.ts). */
const BEGINS_LATE = 'The board begins after the move did';
/** Its clip could not be copied and nobody tries any more: no agent can get it, so it stays with the person who sends it back or turns it down. (Of `harness.goal_boards b`.) */
const givenUp = (db: Db) => db`(b.said -> 'no_copy' ->> 'next' IS NOT DISTINCT FROM 'infinity')`;
/** Where the clip of the board was copied from, when players still get that one. (Of the same two.) */
const sourceOf = (db: Db) => db`CASE WHEN b.clip <> g.mirrored_url AND b.said ->> 'from' = g.mirrored_url THEN g.mirrored_url END`;
/** `seen` holds only as long as nobody decided after it was written: an older server decides without touching it. (Of `harness.goal_boards b`.) */
const seenHolds = (db: Db) => db`(b.said ? 'seen' AND b.said ->> 'seen_for' IS NOT DISTINCT FROM extract(epoch FROM b.decided_at)::text)`;
const seenNow = (db: Db) => db`jsonb_build_object('seen_for', extract(epoch FROM now())::text)`;
/** Every bad mark on a goal, the latest first, and whether it was there when somebody last decided on this board. `key` is another one when the same person marks it again. Nobody can write one until this transaction ends (trigger harness.goal_mark_turn). */
interface Bad { key: string; member: string; settled: boolean; seen: boolean }
async function badMarks(tx: Db, goalId: string, board: string): Promise<Bad[]> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_goal_mark:' || ${goalId}))`;
  return tx<Bad[]>`SELECT ${markKey(tx)} AS key, m.member, m.settled_at IS NOT NULL AS settled, CASE WHEN ${seenHolds(tx)} THEN b.said -> 'seen' ? ${markKey(tx)} ELSE m.marked_at <= coalesce(b.decided_at, b.created_at) END AS seen
    FROM harness.content_marks m JOIN harness.goal_boards b ON b.id = ${board} WHERE m.game = 'guess-the-goal' AND m.item_id = ${goalId} AND m.mark = 'bad' ORDER BY m.marked_at DESC`;
}
const markKey = (db: Db) => db`(m.id::text || ' ' || extract(epoch FROM m.marked_at)::text)`;

/** What somebody saw of this goal in the clip it has now (harness.goal_clip_looks); null when nobody looked. (Of `goal_choreographies g`.) */
const clipShows = (db: Db) => db`(SELECT l.shows FROM harness.goal_clip_looks l WHERE l.goal_id = g.id AND l.clip = g.mirrored_url)`;
/** Its clip does not show how the goal was scored, so drawing it would only cost a call. */
const poorClip = (db: Db) => db`coalesce(${clipShows(db)} IN ('replays', 'none'), false)`;
/** We put its clip together ourselves, or somebody saw that it does not show the whole move: what is drawn from it is for a person to decide. (Of `harness.goal_boards b`.) */
const forPerson = (db: Db) => db`harness.goal_for_person(b)`;
/** Goals with a clip that nobody has drawn from it yet. (Of `goal_choreographies g`.) */
const undrawn = (db: Db) => db`
  g.mirrored_url IS NOT NULL AND g.status <> 'archived' AND NOT ${poorClip(db)}
  AND (SELECT count(*) FROM harness.goal_calls c WHERE c.goal_id = g.id) < harness.goal_calls_most('goals.calls_per_goal')
  AND NOT EXISTS (SELECT 1 FROM harness.goal_boards b WHERE b.goal_id = g.id AND (b.state = ANY(${[...GOAL_STEPS, 'waiting', 'live']}::text[]) OR (${onItsClip(db)}
        AND NOT (b.state = 'dropped' AND b.updated_at < now() - make_interval(days => ${REST_DAYS}) AND (SELECT count(*) FROM harness.goal_boards o WHERE o.goal_id = g.id AND ${onItsClip(db, 'o')} AND o.state = 'dropped') < ${MOST_DROPS}))))
  AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'guess-the-goal' AND m.item_id = g.id::text AND m.mark = 'bad')`;

/** Out of the game, with the board it had before; that one may be drawn from memory, so it does not come back to players. What a person changed since is kept. */
async function takeBack(tx: Db, row: { id: string; goal_id: string; clip: string; game: unknown; before: Before }, by: string): Promise<void> {
  const put = drawnSchema.safeParse(row.game);
  const [now] = await tx<Array<{ status: string; ours: boolean }>>`
    SELECT status, ${put.success ? tx`players = ${json(tx, put.data.players)}::jsonb AND steps = ${json(tx, put.data.steps)}::jsonb` : tx`false`} AS ours FROM goal_choreographies WHERE id = ${row.goal_id} FOR UPDATE`;
  if (now?.ours) await tx`
    UPDATE goal_choreographies SET players = ${json(tx, row.before.players)}, steps = ${json(tx, row.before.steps)}, fun_fact = coalesce(fun_fact, ${orNull(tx, row.before.fun_fact)}::jsonb), bonus = coalesce(bonus, ${orNull(tx, row.before.bonus)}::jsonb) WHERE id = ${row.goal_id}`;
  if (now && now.status !== 'archived') await tx`UPDATE goal_choreographies SET status = 'draft', updated_at = now() WHERE id = ${row.goal_id}`;
  const { title, options, wrote, mirrored_url } = row.before;
  if (mirrored_url) await tx`UPDATE goal_choreographies SET mirrored_url = ${mirrored_url} WHERE id = ${row.goal_id} AND mirrored_url = ${row.clip}`;
  if (wrote) await tx`UPDATE goal_choreographies SET title = ${json(tx, title)}, options = ${json(tx, options)} WHERE id = ${row.goal_id} AND title = ${json(tx, wrote.title)}::jsonb AND options = ${json(tx, wrote.options)}::jsonb`;
  await tx`UPDATE harness.goal_boards SET state = 'undone', decided_by = ${by}, decided_at = now(), updated_at = now() WHERE id = ${row.id}`;
}

/** A goal the game would take today with a good board in it. */
const ready = (g: Goal): boolean => languagesMissing(g).length === 0 && ownFaults(g).length === 0 && brokenIn(g).length === 0;

/** Of `goal_choreographies g`: not in the game, and never was. */
const isNew = (db: Db) => db`(g.status = 'draft' AND NOT EXISTS (SELECT 1 FROM harness.goals_published p WHERE p.goal_id = g.id))`;

type CardRow = GoalCardRow & { board: J | null; facts: unknown; slug: string; schema_version: number; video_url: string | null };
/** The latest board of every goal, waiting first. `and`: only of these (of `b` and `g`). */
const cardRows = (and = sql``) => sql<CardRow[]>`
  SELECT b.board, g.slug, g.schema_version, g.video_url, CASE WHEN b.state = 'waiting' THEN (SELECT f.facts FROM harness.goal_facts f WHERE f.goal_id = b.goal_id) END AS facts, b.id, b.goal_id, b.state, b.clip, b.game, b.said, b.rounds, b.reason, b.decided_by, b.updated_at, g.scorer, g.match_label, g.year, g.difficulty, g.status AS goal_status, g.title, g.options, g.fun_fact, CASE WHEN b.state = 'live' THEN coalesce(g.bonus, nullif(b.before -> 'bonus', 'null'::jsonb)) ELSE g.bonus END AS bonus, g.goal_ordinal, g.mirrored_url, g.clip_start_s, g.clip_end_s,
         (SELECT j.status FROM harness.jobs j WHERE j.id = b.job_id) AS job
    FROM (SELECT DISTINCT ON (goal_id) * FROM harness.goal_boards ORDER BY goal_id, created_at DESC) b JOIN goal_choreographies g ON g.id = b.goal_id ${and}
   ORDER BY array_position(ARRAY['waiting', 'draw', 'check', 'facts', 'read', 'look', 'no_clip', 'live'], b.state) NULLS LAST, b.updated_at DESC LIMIT 1000`;
const cardOf = (r: CardRow): GoalCard => goalCard(r, r.state === 'waiting' ? gated({ board: r.board, game: r.game as J | null, said: r.said as J }, withClipOf({ ...r, id: r.goal_id, status: r.goal_status, players: null, steps: null }, r), r.facts) : undefined);

/** Hours after which a clip that could not be copied is tried again. After the last one a person is told. */
const COPY_AGAIN_H = [1, 4, 12];

const CHANGED = 'Something changed on this goal since you opened it. Look at it once more.';

type Drawn = Pick<Row, 'id' | 'goal_id' | 'clip' | 'said' | 'board' | 'game'>;
/** Into the game with this drawing, or a ConflictError that says why not. `there`: its clip was read a moment ago, and is the file everybody saw; a text says why not. `built`: the title and answers to put in; without them the goal keeps its own, which a person read. */
async function putIn(tx: Db, row: Drawn, goal: Goal, by: string, there: boolean | string, built: Built | null = null): Promise<void> {
  if (goal.status === 'archived') throw new ConflictError('This goal was taken out for good.');
  if (!sameClip(goal, row)) throw new ConflictError('The goal has another clip since it was drawn.');
  if (!clipSha(row.clip)) throw new ConflictError(NO_SHA);
  if (there !== true) throw new ConflictError(there || 'Its clip could not be read where the game plays it, or it is another file now.');
  const marks = await badMarks(tx, row.goal_id, row.id);
  // A person may put in what somebody called bad before it was drawn again; the gate may not.
  const bad = marks.find((m) => !m.settled && (by === GATE || !m.seen));
  if (bad) throw new ConflictError(`${bad.member} called this goal bad while it waited here. Take that mark back first, or have it drawn again.`);
  const texts = textsKept(goal, row.said);
  const whole = { ...goal, mirrored_url: row.clip, ...texts, ...built };
  const missing = languagesMissing(whole);
  if (missing.length) throw new ConflictError(`Its texts are missing in: ${missing.join(', ')}.`);
  const broken = brokenIn(whole);
  if (broken.length) throw new ConflictError(`A text of it is not right yet: ${broken.slice(0, 3).join('; ')}.`);
  if (!sameWords(goal, row.said.claims)) throw new ConflictError(typeof row.said.spent === 'number' ? usedUp(goal, row.said, row.said.spent) : 'Its texts changed after they were checked. The Goal maker checks them once more while it is on, then it comes back here.');
  const drawn = drawnSchema.safeParse(row.game);
  const faults = drawn.success ? fitted(whole, drawn.data).faults : ['the board cannot be read'];
  if (!drawn.success || faults.length) throw new ConflictError(`The game would not take it: ${faults.slice(0, 3).join('; ')}`);
  if (!wholeGoalPlayed(whole, drawn.data)) throw new ConflictError(playedPart(whole, drawn.data));
  const before: Before = { of: askedOf(goal), players: goal.players, steps: goal.steps, fun_fact: goal.fun_fact, bonus: goal.bonus, status: goal.status, mirrored_url: goal.mirrored_url, ...(built ? { title: goal.title, options: goal.options, wrote: built } : {}) };
  await tx`UPDATE goal_choreographies SET players = ${json(tx, drawn.data.players)}, steps = ${json(tx, drawn.data.steps)}, fun_fact = ${orNull(tx, texts.fun_fact)}, bonus = ${orNull(tx, texts.bonus)}, title = ${json(tx, whole.title)}, options = ${json(tx, whole.options)}, mirrored_url = ${row.clip}, status = 'published', updated_at = now() WHERE id = ${row.goal_id}`;
  await tx`UPDATE harness.goal_boards SET state = 'live', said = said || ${json(tx, { seen: marks.map((m) => m.key), gate_version: GATE_VERSION })} || ${seenNow(tx)}, before = ${json(tx, before)}, decided_by = ${by}, decided_at = now(), updated_at = now() WHERE id = ${row.id}`;
  await event(tx, `Guess the Goal: ${by} put ${goal.scorer}, ${goal.match_label} in the game`);
}

const knownGoal = async (id: string): Promise<(Goal & { known: unknown }) | undefined> =>
  (await sql<Array<Goal & { known: unknown }>>`SELECT ${goalOf(sql)}, (SELECT facts FROM harness.goal_facts f WHERE f.goal_id = g.id) AS known FROM goal_choreographies g WHERE g.id = ${id}`)[0];
/** The words with which an agent's worker gives up when no account could take its job for a day. */
const NO_ACCOUNT = 'no account';
/** Not when it was given to a person since `row` was read: then the next round reads it afresh. */
const moved = async (db: Db, row: Row, move: GoalMove): Promise<number> => (await db`
  UPDATE harness.goal_boards SET state = ${move.state}, board = ${orNull(db, move.board)}, game = ${orNull(db, move.game)}, said = ${json(db, move.said)}, rounds = ${move.rounds}, lost = ${Math.min(move.lost, 99)}, reason = ${move.reason},
         answer = NULL, job_id = NULL, updated_at = now() WHERE id = ${row.id} AND job_id IS NOT DISTINCT FROM ${row.job_id} AND state = ${row.state} AND said ? 'hand' = ${'hand' in row.said}`).count;

interface GoalWord { action: 'publish' | 'again' | 'refuse' | 'bonus'; at: string; note?: string }

/** The day this server last found too little to draw, and how many it was asked for. */
let looked = '';

export const goalBoards = {
  /** Needs no agent, so it runs while HQ is paused too: one that somebody called bad leaves the game. */
  async tidy(): Promise<number> {
    return (await alone(async (tx) => {
      await tx`UPDATE harness.goal_boards b SET state = 'undone', decided_by = 'by hand', updated_at = now() FROM goal_choreographies g WHERE g.id = b.goal_id AND b.state = 'live' AND g.status <> 'published'`;
      // Every mark that was not there when the goal went in, whatever its time says. (A person's goal from before `seen` goes by the clock.)
      const bad = await tx<Array<{ id: string; goal_id: string; clip: string; game: unknown; before: Before; by: string }>>`
        SELECT b.id, b.goal_id, b.clip, b.game, b.before, (SELECT min(m.member) FROM harness.content_marks m WHERE m.game = 'guess-the-goal' AND m.item_id = b.goal_id::text AND m.mark = 'bad'
                 AND CASE WHEN ${seenHolds(tx)} THEN NOT b.said -> 'seen' ? ${markKey(tx)} ELSE b.decided_by = ${GATE} OR m.marked_at > b.decided_at END) AS by
          FROM harness.goal_boards b WHERE b.state = 'live' FOR UPDATE OF b`;
      const out = bad.filter((r) => r.by);
      for (const r of out) await takeBack(tx, r, `${r.by} called it bad`);
      if (out.length) await event(tx, `Guess the Goal: ${out.length} out because somebody called them bad`);
      return out.length;
    })) ?? 0;
  },

  /** What the finished jobs brought, one goal at a time. */
  async settle(): Promise<number> {
    // Nothing that was said of another clip counts: the goal is let go, and comes back with its new one as any goal that nobody has drawn.
    await sql`
      WITH gone AS (
        SELECT b.id, b.job_id FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.state = ANY(${[...GOAL_STEPS, 'waiting']}::text[]) AND ${onItsClip(sql)} IS NOT TRUE FOR UPDATE OF b
      ), stopped AS (UPDATE harness.jobs j SET status = 'cancelled', finished_at = now(), error = 'the goal has another clip' FROM gone WHERE j.id = gone.job_id AND j.status = 'queued')
      UPDATE harness.goal_boards b SET state = 'dropped', said = b.said || jsonb_build_object('ended', b.state), reason = 'The goal has another clip now, so it is drawn afresh from that one', job_id = NULL, answer = NULL, updated_at = now() FROM gone WHERE b.id = gone.id`;
    const rows = await sql<Array<Row & { asked: J; failed: string | null }>>`
      SELECT b.*, j.input AS asked, j.error AS failed FROM harness.goal_boards b JOIN harness.jobs j ON j.id = b.job_id WHERE b.state = ANY(${[...GOAL_STEPS]}::text[]) AND j.status IN ('done', 'failed', 'cancelled') ORDER BY b.updated_at LIMIT 100`;
    let settled = 0;
    for (const row of rows) {
      const goal = await knownGoal(row.goal_id);
      if (!goal) continue;
      let move: GoalMove;
      try {
        // For a whole day no account could take it: asking twice more would only keep it waiting.
        move = goalMoved(!row.answer && row.failed?.startsWith(NO_ACCOUNT) ? { ...row, lost: Infinity } : row, withClipOf(goal, row), row.answer, goal.known, row.asked);
      } catch (error) {
        logger.warn({ err: error, id: row.id, step: row.state }, 'Goal maker: an answer could not be read');
        move = goalMoved(row, withClipOf(goal, row), null);
      }
      settled += await moved(sql, row, move);
    }
    return settled;
  },

  /** Before a clip is looked at it gets a name of its own (harness.goal-clip.ts), and its board goes by that one. The goal keeps the old one until the board is in the game: players may be watching it. `lost`: also those that could not be copied before, when their time has come. */
  async nameClips(lost = true): Promise<number> {
    const rows = await sql<Array<Row & { slug: string }>>`
      SELECT b.*, g.slug FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id
       WHERE b.clip = g.mirrored_url AND b.job_id IS NULL AND b.state = ANY(${[...GOAL_STEPS, 'waiting']}::text[]) AND coalesce((b.said -> 'no_copy' ->> 'next')::timestamptz, '-infinity') <= now() AND (${lost} OR (b.lost = 0 AND NOT b.said ? 'no_copy' AND b.state <> 'waiting')) ORDER BY b.created_at, b.id`;
    let named = 0;
    // What a person is to decide on was looked at under its old name: only one that names its bytes can be the same file.
    for (const row of rows.filter((r) => !clipSha(r.clip) && ((r.state as string) !== 'waiting' || bytesNamed(r.clip)))) {
      let failed = '';
      const to = await fixedClip(row.slug, row.clip).catch((error: unknown) => { logger.warn({ err: error, slug: row.slug }, 'Goal maker: a clip could not be copied'); failed = (error instanceof Error ? error.message : String(error)).replace(/ Nothing was changed.*$/, '').replace(/\.$/, ''); return null; });
      const goal = await knownGoal(row.goal_id);
      await alone(async (tx) => {
        if (!to) {
          const times = ((row.said.no_copy as NoCopy | undefined)?.times ?? 0) + 1;
          const hours = COPY_AGAIN_H[times - 1];
          const no: NoCopy = { times, next: hours ? new Date(Date.now() + hours * 3_600_000).toISOString() : 'infinity', why: failed };
          const written = await tx`UPDATE harness.goal_boards SET said = said || ${json(tx, { no_copy: no })} WHERE id = ${row.id} AND clip = ${row.clip} AND job_id IS NULL AND state = ${row.state} AND said -> 'no_copy' IS NOT DISTINCT FROM ${orNull(tx, row.said.no_copy)}::jsonb`;
          if (!written.count || hours || !goal || (row.state as string) === 'waiting') return;
          const why = notCopied(no);
          const gone = goalMoved({ ...row, state: 'draw', lost: Infinity, said: { ...row.said, no_copy: no } }, goal, null);
          await moved(tx, row, { ...gone, reason: gone.state === 'waiting' ? '' : why, said: { ...gone.said, ...(gone.said.gate ? { gate: { ok: false, reasons: [why], look: [], proof: [] } } : {}) } });
          return;
        }
        const [still] = await tx`SELECT 1 FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.id = ${row.id} AND b.state = ${row.state} AND b.job_id IS NULL AND b.clip = ${row.clip} AND g.mirrored_url = ${row.clip} FOR UPDATE`;
        if (!still) return;
        await tx`UPDATE harness.goal_boards SET clip = ${to}, said = (said - '{no_copy,drawn_on}'::text[]) || ${json(tx, { from: row.clip })} WHERE id = ${row.id}`;
        // Sent back to be drawn again, and the video is another one by now: nothing of the old drawing helps.
        if (row.said.drawn_on && row.said.drawn_on !== to) await tx`UPDATE harness.goal_boards SET board = NULL, game = NULL, said = said || '{"new_file": true}'::jsonb WHERE id = ${row.id}`;
        // Whatever was said of a file nobody named is said again.
        if (row.state !== 'draw' && !bytesNamed(row.clip)) await tx`UPDATE harness.goal_boards SET state = 'draw', said = said - '{draw,check,read,look}'::text[], updated_at = now() WHERE id = ${row.id}`;
        named += 1;
      });
    }
    return named;
  },

  /**
   * Whether only a person can take a waiting goal further (of `harness.goal_boards b`): the gate is off, it is his by rule or
   * wish, its calls are used up, its clip cannot be copied, or the gate has said no. Not one that still waits for its look or for the copy of its clip.
   */
  forPersonNow: (db: typeof sql) => db`
    b.state = 'waiting' AND coalesce(b.said -> 'no_copy' ->> 'next', 'infinity') = 'infinity'
    AND (NOT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'goals.auto'), false) OR b.said ? 'hand' OR b.said ? 'spent' OR ${givenUp(db)} OR ${forPerson(db)}
      OR (b.said -> 'gate' ->> 'ok' = 'false' AND NOT b.said -> 'gate' ? 'need'))`,

  /** Goals the maker could still take. */
  undrawnCount: async (db: typeof sql = sql): Promise<number> => (await db<Array<{ n: number }>>`SELECT count(*)::int AS n FROM goal_choreographies g WHERE ${undrawn(db)}`)[0]!.n,

  /** The day's goals: new ones for the players first, then those in the game with a board nobody drew from footage. */
  async takeDay(perDay: number, now: Date = new Date(), auto = false, most = MOST_WAITING): Promise<number> {
    const day = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' });
    const hour = Number(now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Tbilisi', hour: '2-digit' }));
    const asked = `${day}:${perDay}:${auto}:${most}`;
    if (hour < FROM_HOUR || looked === asked) return 0;
    const taken = await alone(async (tx) => {
      const [n] = await tx<Array<{ today: number; waiting: number }>>`
        SELECT count(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${day}::date)::int AS today, count(*) FILTER (WHERE state = ANY(${[...GOAL_STEPS, 'waiting']}::text[]) AND NOT (${auto} AND state = 'waiting' AND said ?| '{gate,hand}'::text[] AND said ->> 'hand' IS DISTINCT FROM ${BY_CLIP} AND NOT ${forPerson(tx)}))::int AS waiting FROM harness.goal_boards b`;
      const left = Math.min(perDay - n!.today, most - n!.waiting);
      // Too many wait now; that can change today. What the gate has seen no longer holds up the others; what it may never see does.
      if (left <= 0) return n!.today >= perDay ? 0 : null;
      const goals = await tx<Goal[]>`SELECT ${goalOf(tx)} FROM goal_choreographies g WHERE ${undrawn(tx)} ORDER BY (g.status = 'draft') DESC, array_position(ARRAY['whole', 'unseen', 'late'], coalesce(${clipShows(tx)}, 'unseen')), (${auto} AND EXISTS (SELECT 1 FROM harness.goal_facts f WHERE f.goal_id = g.id)) DESC, (g.source = 'seed') DESC, g.featured_rank NULLS LAST, g.created_at, g.id`;
      const mine = goals.filter(ready).slice(0, left);
      // Whoever sent it back or took it out saw something the gate did not, whatever clip it has now. What its clip shows is another matter: harness.goal_boards_to_person, here and in every round.
      for (const g of mine) await tx`
        INSERT INTO harness.goal_boards (goal_id, clip, said) SELECT ${g.id}, ${g.mirrored_url}, '{"seen": []}'::jsonb
               || coalesce((SELECT jsonb_build_object('hand', true, 'hand_by', coalesce(o.said ->> 'hand_by', o.decided_by)) FROM harness.goal_boards o WHERE o.goal_id = ${g.id} AND ${inAPersonsHand(tx)} ORDER BY o.created_at DESC LIMIT 1), '{}'::jsonb)`;
      await tx`SELECT harness.goal_boards_to_person()`;
      if (mine.length) await event(tx, `Guess the Goal: ${mine.length} goals are drawn from their clips today`);
      return mine.length;
    });
    if (taken !== null) looked = asked;
    return taken ?? 0;
  },

  /** A job for every goal whose turn it is: a clip takes an agent's whole attention. `lost`: also for those whose last job came to nothing. */
  async give(lost = true): Promise<number> {
    return (await alone(async (tx) => {
      const { on, auto, mostCalls } = await rulesNow(tx, true);
      // Also one that was taken before anybody had looked at its clip, and one whose clip got a name of its own since. What a reader or looker is doing this minute is found when he is done.
      await tx`SELECT harness.goal_boards_to_person()`;
      if (!auto) {
        // Off means no new paid work: what no worker has taken yet is taken back. A repair goes on where it stood when the switch is on again.
        await tx`UPDATE harness.jobs j SET status = 'cancelled', finished_at = now(), error = 'the gate is switched off' FROM harness.goal_boards b WHERE j.id = b.job_id AND j.status = 'queued' AND ${gateWork(tx)}`;
        await tx`
          UPDATE harness.goal_boards b SET state = 'waiting', lost = 0, job_id = NULL, answer = NULL, said = CASE WHEN b.state IN ('draw', 'check') THEN b.said || jsonb_build_object('held', b.state) ELSE b.said END, updated_at = now()
           WHERE ${gateWork(tx)} AND (b.job_id IS NULL OR EXISTS (SELECT 1 FROM harness.jobs j WHERE j.id = b.job_id AND j.status = 'cancelled'))`;
      }
      // The rest stands where it is.
      if (!on) return 0;
      // The number in HQ went up: they go on where they stood. What the gate wanted it asks for again itself.
      await tx`UPDATE harness.goal_boards b SET said = b.said - '{spent,stood}'::text[], state = CASE WHEN b.said ->> 'stood' IN ('draw', 'check', 'facts') AND (NOT b.said ? 'gate_work' OR b.said ? 'hand') THEN b.said ->> 'stood' ELSE b.state END WHERE b.state = 'waiting' AND b.said ? 'spent' AND NOT ${givenUp(tx)} AND (SELECT count(*) FROM harness.goal_calls c WHERE c.goal_id = b.goal_id) < ${mostCalls}`;
      const waiting = await tx<Array<Goal & { row: string; clip: string; board: J | null; game: J | null; said: J }>>`SELECT b.id AS row, b.clip, b.board, b.game, b.said, ${goalOf(tx)} FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.state = 'waiting' AND NOT b.said ? 'spent' AND NOT ${givenUp(tx)} FOR UPDATE OF b`;
      for (const { row: id, ...g } of waiting) {
        const goal = withClipOf(g as Goal, g);
        const words = !sameWords(goal, g.said.claims) && !askedInVain('facts', g, goal);
        // With the gate on, whatever waits and was not seen by it goes to the first one whose word is missing.
        const next = words ? 'facts' : !auto ? null : g.said.hand ? null : (g.said.held as string | undefined) ?? (g.said.gate ? null : owed(g, goal));
        if (next) await tx`UPDATE harness.goal_boards SET state = ${next}, said = (said - ${words ? ['twice', 'gate'] : ['held']}::text[]) || ${json(tx, { ...drawStamp(g, goal), ...(next === 'draw' || next === 'check' ? { gate_work: true } : {}) })}, lost = 0, updated_at = now() WHERE id = ${id}`;
      }
      const spent = await tx<Array<{ id: string }>>`
        UPDATE harness.goal_boards b SET state = 'waiting', lost = 0, said = b.said || ${json(tx, { spent: mostCalls })} || jsonb_build_object('stood', b.state), updated_at = now()
         WHERE b.state = ANY(${[...GOAL_STEPS]}::text[]) AND b.job_id IS NULL AND (SELECT count(*) FROM harness.goal_calls c WHERE c.goal_id = b.goal_id) >= ${mostCalls} RETURNING b.id`;
      if (spent.length) await event(tx, `Guess the Goal: ${spent.length} wait for a person, because ${mostCalls} calls went into each`);
      const rows = (await tx<Row[]>`SELECT * FROM harness.goal_boards WHERE state = ANY(${[...GOAL_STEPS]}::text[]) AND job_id IS NULL AND (${lost} OR lost = 0) ORDER BY created_at, id FOR UPDATE`).filter((r) => clipSha(r.clip));
      // So many goals a day are drawn again for the gate. What counts is when an agent begins (harness.goal_calls), and whatever is in the queue will.
      const repair = (r: Row) => r.state === 'draw' && Boolean(r.said.gate_work) && !r.said.hand;
      const begun = new Set((await tx<Array<{ goal_id: string }>>`SELECT goal_id FROM harness.goal_repairs_today() AS goal_id UNION SELECT b.goal_id FROM harness.jobs j JOIN harness.goal_boards b ON b.job_id = j.id WHERE j.kind = 'goal_draw' AND j.status IN ('queued', 'running') AND j.input ? 'gate'`).map((r) => r.goal_id));
      // Whatever is in the queue will cost a call too. The database stops what comes over it (trigger harness.goal_call_counted).
      const [{ left, repairs }] = (await tx`SELECT harness.goal_calls_most('goals.repairs_per_day') AS repairs, harness.goal_calls_most('goals.calls_per_day') - harness.goal_calls_today() - (SELECT count(*)::int FROM harness.jobs j JOIN harness.goal_boards b ON b.job_id = j.id WHERE j.status = 'queued') AS left`) as unknown as [{ left: number; repairs: number }];
      const today: Row[] = [];
      for (const row of rows) {
        if (today.length >= left) break;
        if (repair(row) && !begun.has(row.goal_id)) { if (begun.size >= repairs) continue; begun.add(row.goal_id); }
        today.push(row);
      }
      for (const row of today) {
        const [goal] = await tx<Goal[]>`SELECT ${goalOf(tx)} FROM goal_choreographies g WHERE g.id = ${row.goal_id}`;
        const [job] = await tx<Array<{ id: string }>>`
          INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES (${`goal_${row.state}`}, ${GOAL_AGENT[row.state]}, ${PRIORITY}, 2, ${json(tx, { game: 'guess-the-goal', ...(row.said.quiet ? { quiet: true } : {}), ...((row.state === 'draw' || row.state === 'check') && row.said.gate_work && !row.said.hand ? { gate: true } : {}), ...goalInput(row, withClipOf(goal!, row)) })}) RETURNING id`;
        await tx`UPDATE harness.goal_boards SET job_id = ${job!.id}, answer = NULL WHERE id = ${row.id}`;
      }
      return today.length;
    })) ?? 0;
  },

  /** What the gate finds right goes into the game, the first drawn first, so many a day. It looks at all that were read, every time: the goal or what our football database has on it may have changed. */
  async letIn(clock: () => Date = () => new Date()): Promise<number> {
    const found = new Map<string, string | null>();
    await goalBoards.letInOnce(clock, new Map(), found);
    // Every clip is read with nothing locked; then the gate looks at the goals afresh. One that is not there holds up no other.
    const clips = new Map<string, true | string>();
    for (const [clip, from] of found) clips.set(clip, await clipStands(clip, from).catch((error: unknown) => { logger.warn({ err: error, clip }, 'Goal maker: a clip could not be read'); return error instanceof ConflictError ? error.message : ''; }));
    return clips.size ? goalBoards.letInOnce(clock, clips) : 0;
  },

  /** `clips`: whether each clip is there, or why not. `find`: only collects those of the goals that would go in. */
  async letInOnce(clock: () => Date, clips: ReadonlyMap<string, true | string>, find?: Map<string, string | null>): Promise<number> {
    return (await alone(async (tx) => {
      const { on, auto, autoPerDay } = await rulesNow(tx, true);
      if (!on || !auto) return 0;
      // The day on which it goes in, not the one on which its clip began to load.
      const day = clock().toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' });
      // One that was taken out again today counts too.
      const [n] = await tx<Array<{ today: number }>>`SELECT count(*)::int AS today FROM harness.goal_boards WHERE said ->> 'let_in' = ${day}`;
      const rows = await tx<Drawn[]>`SELECT * FROM harness.goal_boards b WHERE state = 'waiting' AND NOT said ? 'hand' AND NOT ${forPerson(tx)} ORDER BY created_at, id FOR UPDATE`;
      let left = autoPerDay - n!.today;
      let put = 0;
      for (const row of rows) {
        const [goal] = await tx<Goal[]>`SELECT ${goalOf(tx)} FROM goal_choreographies g WHERE g.id = ${row.goal_id} FOR UPDATE`;
        // The round asks for what is missing first; where nobody can be asked, a person is told why.
        const seen = withClipOf(goal!, row);
        if (!row.said.read && owed(row as unknown as GoalRow, seen)) continue;
        // Held until the goal is in: what it was let in for must not change in between.
        const [known] = await tx<Array<{ facts: unknown }>>`SELECT facts FROM harness.goal_facts WHERE goal_id = ${row.goal_id} FOR SHARE`;
        let word = gated(row as unknown as GoalRow, seen, known?.facts ?? null);
        // With none a day the gate only says its word, for the person who decides.
        if (word.need && (left > 0 || autoPerDay === 0) && !row.said.spent) {
          await tx`UPDATE harness.goal_boards SET state = 'look', lost = 0, updated_at = now() WHERE id = ${row.id}`;
          continue;
        }
        if (word.ok && left > 0) {
          if (find) { find.set(row.clip, goal!.mirrored_url === row.clip ? null : goal!.mirrored_url); continue; }
          // It became right only now: the next round reads its clip.
          const there = clips.get(row.clip);
          if (there === undefined) continue;
          try {
            const leave = [...((row.said.leave as unknown[] | undefined) ?? []), ...(word.leave ?? [])];
            const built = textsFor(seen, known?.facts ?? null);
            if ('missing' in built) throw new ConflictError(built.missing.join(' '));
            await putIn(tx, { ...row, said: { ...row.said, leave } }, goal!, GATE, there, built);
            await tx`UPDATE harness.goal_boards SET said = said || ${json(tx, { let_in: day, gate: word, leave })} WHERE id = ${row.id}`;
            left -= 1; put += 1;
            continue;
          } catch (error) {
            // Every one of these is found before anything is written.
            if (!(error instanceof ConflictError)) throw error;
            word = { ...word, ok: false, reasons: [error.message] };
          }
        }
        // Only when it says something new: whoever has the page open would have to look again.
        await tx`UPDATE harness.goal_boards SET said = said || ${json(tx, { gate: word })}, updated_at = now() WHERE id = ${row.id} AND said -> 'gate' IS DISTINCT FROM ${json(tx, word)}::jsonb`;
      }
      return put;
    })) ?? 0;
  },

  /** The loop's round. Off, it takes in what was already on its way and gives nothing out. */
  async runDue(now?: Date): Promise<{ settled: number; taken: number; jobs: number; live: number } | null> {
    const settled = await goalBoards.settle();
    const rules = await rulesNow();
    // What the gate had in the queue is taken back all the same.
    if (!rules.on) { await goalBoards.give(false); return null; }
    const taken = await goalBoards.takeDay(rules.perDay, now ?? new Date(), rules.auto, rules.mostWaiting).catch((error: unknown) => { logger.warn({ err: error }, 'Goal maker: the goals of the day could not be taken'); return 0; });
    await goalBoards.nameClips().catch((error: unknown) => logger.warn({ err: error }, 'Goal maker: the clips could not be named'));
    const jobs = await goalBoards.give(true);
    // After what this round marked, before the gate: a clip found late ends now, one held without a person's reason goes on.
    await goalBoards.release().catch((error: unknown) => logger.warn({ err: error }, 'Goal maker: the goals held without a person\'s reason were not let go'));
    const live = await goalBoards.letIn(now && (() => now)).catch((error: unknown) => { logger.warn({ err: error }, 'Goal maker: the gate could not put its goals in the game'); return 0; });
    if (settled + taken + jobs + live > 0) logger.info({ settled, taken, jobs, live }, 'Goal maker');
    return { settled, taken, jobs, live };
  },

  /** What an agent brought back, or a person sent back, goes to its next step at once. New goals, and those whose job came to nothing, wait for the half-hour round: a short outage must not use up their tries. */
  async moveOn(): Promise<number> {
    if (!(await rulesNow()).on) return 0;
    await goalBoards.settle();
    await goalBoards.nameClips(false);
    return goalBoards.give(false);
  },

  /** A person's word on a goal: into the game, drawn again with a note, not at all, or its extra question back under it. `at`: the drawing they looked at (GoalCard.at). */
  async decide(id: string, what: GoalWord, by: string): Promise<{ state: string }> {
    const read = what.action === 'publish' ? await goalBoards.readClip(id) : null;
    return sql.begin((t) => goalBoards.decideIn(t as unknown as Db, id, what, by, read)) as Promise<{ state: string }>;
  },
  /** The clip of a goal that waits, when it can be read where the game plays it. Before anything is locked; whatever changes meanwhile is found by the decision. */
  async readClip(id: string): Promise<string | null> {
    const [g] = await sql<Array<{ clip: string; source: string | null }>>`SELECT b.clip, ${sourceOf(sql)} AS source FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.id = ${id} AND b.state = 'waiting'`;
    return g && clipSha(g.clip) && (await clipStands(g.clip, g.source)) ? g.clip : null;
  },
  /** The same in a transaction from outside. `read`: readClip, for a goal that goes in the game. */
  async decideIn(tx: Db, id: string, what: GoalWord, by: string, read: string | null): Promise<{ state: string }> {
    const note = what.note?.trim() ?? '';
    const [row] = await tx<Array<Omit<Row, 'state'> & { state: string; created_at: Date; decided_at: Date | null; updated_at: Date }>>`SELECT * FROM harness.goal_boards WHERE id = ${id} FOR UPDATE`;
    if (!row) throw new NotFoundError('This goal is not here any more.');
    if (row.updated_at.toISOString() !== timeIn(what.at)) throw new ConflictError(CHANGED);
    const [goal] = await tx<Goal[]>`SELECT ${goalOf(tx)} FROM goal_choreographies g WHERE g.id = ${row.goal_id} FOR UPDATE`;
    const name = `${goal!.scorer}, ${goal!.match_label}`;
    const decided = tx`decided_by = ${by}, decided_at = now(), updated_at = now()`;
    if (what.action === 'again') {
      if (!['waiting', 'refused', 'no_clip', 'dropped', 'undone'].includes(row.state)) throw new ConflictError('It cannot be drawn again now.');
      if (note.length < 5) throw new BadRequestError('Say what is not right, so that it can be put right.');
      const [other] = await tx`SELECT 1 FROM harness.goal_boards WHERE goal_id = ${row.goal_id} AND id <> ${id} AND state = ANY(${[...GOAL_STEPS, 'waiting', 'live']}::text[])`;
      if (other) throw new ConflictError('This goal is already on its way.');
      const [{ spent }] = (await tx`SELECT CASE WHEN (SELECT count(*) FROM harness.goal_calls c WHERE c.goal_id = ${row.goal_id}) >= harness.goal_calls_most('goals.calls_per_goal') THEN harness.goal_calls_most('goals.calls_per_goal') END AS spent`) as unknown as [{ spent: number | null }];
      if (spent) throw new ConflictError(usedUp(goal!, row.said, spent));
      const seen = (await badMarks(tx, row.goal_id, id)).map((m) => m.key);
      // What has its bytes in the name stays; any other address is read afresh, for there may be another file by now.
      const kept = (goal!.mirrored_url === row.clip && clipSha(row.clip) !== null) || (sameClip(goal!, row) && bytesNamed(goal!.mirrored_url) !== null);
      const clip = kept ? row.clip : goal!.mirrored_url ?? row.clip;
      const last = clipSha(row.clip) ? row.clip : row.said.drawn_on;
      const drawnOn = !kept && last && sameClip(goal!, row) ? { drawn_on: last } : {};
      await tx`UPDATE harness.goal_boards SET state = 'draw', clip = ${clip}, said = (said - '{person,silent,quiet,ended,twice,gate,read,look,check,facts,claims,tried,held,repairs,gate_work,spent,stood,no_copy,new_file,drawn_on,gate_version}'::text[] - ${clip === row.clip ? '' : 'from'}::text) || ${json(tx, { hand: true, hand_by: by, seen, ...drawnOn, fixes: [`${by} looked at it next to the clip: ${note}`] })} || ${seenNow(tx)}, rounds = 0, lost = 0, reason = '', before = NULL, job_id = NULL, answer = NULL, ${decided} WHERE id = ${id}`;
      await event(tx, `Guess the Goal: ${by} sent ${name} back to be drawn again`);
      return { state: 'draw' };
    }
    if (what.action === 'bonus') {
      const bonus = (row as unknown as { before: Before | null }).before?.bonus ?? null;
      if (row.state !== 'live' || goal!.bonus || !bonus) throw new ConflictError('There is no extra question to put back under this goal.');
      const another = otherGoal(goal!, row.game, (row as unknown as { before: Before }).before.of);
      // As the page showed it: the goal with the question that is to come back.
      if (markIn(what.at) !== shownMark({ ...goal!, bonus, clip: row.clip, game: row.game })) throw new ConflictError(CHANGED);
      if (another) throw new ConflictError(`The extra question may be about another goal: ${another}. Write a new one instead.`);
      const faults = [...languagesMissing({ ...goal!, bonus }).map((l) => `nothing in ${l}`), ...brokenIn({ title: null, options: null, fun_fact: null, bonus }), ...fitted({ ...goal!, bonus }, drawnSchema.parse(row.game)).faults];
      if (faults.length) throw new ConflictError(`The game would not take it: ${faults.slice(0, 3).join('; ')}`);
      await tx`UPDATE goal_choreographies SET bonus = ${json(tx, bonus)}, updated_at = now() WHERE id = ${row.goal_id}`;
      const leave = ((row.said.leave as Array<{ about: string }> | undefined) ?? []).filter((l) => l.about !== 'bonus');
      await tx`UPDATE harness.goal_boards SET said = said || ${json(tx, { leave, bonus_by: by })}, updated_at = now() WHERE id = ${id}`;
      await event(tx, `Guess the Goal: ${by} added the extra question of ${name}`);
      return { state: 'live' };
    }
    if (row.state !== 'waiting') throw new ConflictError('Somebody decided on this goal already.');
    if (what.action === 'refuse') {
      await tx`UPDATE harness.goal_boards SET state = 'refused', said = said || '{"person": true}', reason = ${note || `${by} turned it down`}, ${decided} WHERE id = ${id}`;
      return { state: 'refused' };
    }
    // The yes is about what was on the page: every language, and which answer is right.
    if (markIn(what.at) !== shownMark({ ...goal!, clip: row.clip, game: row.game })) throw new ConflictError(CHANGED);
    await putIn(tx, row, goal!, by, read === row.clip);
    return { state: 'live' };
  },

  /** Out of the game again, as it was before. `at`: as in decide. */
  async undo(id: string, at: string, by: string): Promise<{ state: string }> {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const [row] = await tx<Array<{ id: string; goal_id: string; clip: string; game: unknown; before: Before; updated_at: Date }>>`SELECT id, goal_id, clip, game, before, updated_at FROM harness.goal_boards WHERE id = ${id} AND state = 'live' FOR UPDATE`;
      if (!row) throw new ConflictError('The Goal maker has not put this one in the game.');
      if (row.updated_at.toISOString() !== timeIn(at)) throw new ConflictError(CHANGED);
      await takeBack(tx, row, by);
      await event(tx, `Guess the Goal: ${by} took a goal out again`);
      return { state: 'undone' };
    }) as Promise<{ state: string }>;
  },

  /** The goals an editor is shown (harness.editor-pages.ts): those that wait and are not and never were in the game. One read. */
  async newCards(): Promise<GoalCard[]> {
    return (await cardRows(sql`WHERE b.state = 'waiting' AND ${isNew(sql)}`)).map(cardOf);
  },
  newCount: async (): Promise<number> => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.state = 'waiting' AND ${isNew(sql)}`)[0]!.n,
  /** Whether it is such a goal; its name, or null. Holds the goal first and looks then: a look in the statement that waited for the lock would not see who published it meanwhile. */
  async newGoalIn(tx: Db, id: string): Promise<string | null> {
    await tx`SELECT 1 FROM goal_choreographies WHERE id = (SELECT goal_id FROM harness.goal_boards WHERE id = ${id}) FOR UPDATE`;
    const [goal] = await tx<Array<{ title: string }>>`SELECT g.scorer || ', ' || g.match_label AS title FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.id = ${id} AND ${isNew(tx)}`;
    return goal?.title ?? null;
  },
  /** Takes a word back that nobody has touched since: the goal waits again, as it did. One that was in the game is for a person from then on, never for the gate. `was`: the row before it, as JSON. The caller holds the row. */
  async putBackIn(tx: Db, id: string, was: string, by: string): Promise<void> {
    const [live] = await tx<Array<{ id: string; goal_id: string; clip: string; game: unknown; before: Before }>>`SELECT id, goal_id, clip, game, before FROM harness.goal_boards WHERE id = ${id} AND state = 'live'`;
    if (live) {
      await takeBack(tx, live, by);
      await event(tx, `Guess the Goal: ${by} took a goal out again`);
    }
    await tx`UPDATE harness.goal_boards b SET state = w.state, clip = w.clip, said = w.said || CASE WHEN ${live !== undefined} THEN jsonb_build_object('hand', coalesce(w.said -> 'hand', 'true'::jsonb), 'hand_by', ${by}::text) ELSE '{}'::jsonb END, rounds = w.rounds, lost = w.lost, reason = w.reason, before = w.before, answer = w.answer, job_id = w.job_id, decided_by = w.decided_by, decided_at = w.decided_at, updated_at = now()
      FROM jsonb_populate_record(NULL::harness.goal_boards, ${was}::text::jsonb) w WHERE b.id = ${id}`;
  },

  /** Everything the page shows: how the stock stands, and the goals on their way, waiting first. */
  /**
   * Reads what holds a waiting goal for a person the way the rules read it now, and changes only the board's own word:
   * - its clip does not show the move from its start (a look, or the gate: the board begins after the move did): it ends as
   *   no_clip and waits in HQ's list for another clip, which a person gives it; the same clip never takes it again;
   * - it was held only because we cut its clip, or by a decision nobody in HQ made (a Claude's, a row written outside this
   *   code): it goes the way of every goal, the second maker's read, the look and the gate, on GPT's quiet share.
   * What a real person decided holds. Nothing written by hand is deleted: the board keeps what held it as `hand_was`.
   */
  async release(): Promise<{ ended: number; freed: number }> {
    return (await alone(async (tx) => {
      const late = await tx`
        UPDATE harness.goal_boards b SET state = 'no_clip', reason = left(${ANOTHER_CLIP} || ': ' || coalesce(
                 (SELECT x FROM jsonb_array_elements_text(coalesce(b.said -> 'gate' -> 'reasons', '[]')) x WHERE starts_with(x, ${BEGINS_LATE}) LIMIT 1),
                 (SELECT nullif(btrim(l.why), '') FROM harness.goal_clip_looks l WHERE l.goal_id = b.goal_id AND l.clip IN (b.clip, b.said ->> 'from') AND l.shows <> 'whole' ORDER BY nullif(btrim(l.why), '') IS NULL LIMIT 1),
                 'the clip does not show the move from its start'), 500),
               said = b.said || jsonb_build_object('ended', 'late', 'another_clip', true), job_id = NULL, updated_at = now()
         WHERE b.state = 'waiting' AND b.decided_by IS DISTINCT FROM ${GATE}
           AND NOT EXISTS (SELECT 1 FROM harness.goal_boards o WHERE o.goal_id = b.goal_id AND ${inAPersonsHand(tx)})
           AND (harness.goal_for_person(b) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(b.said -> 'gate' -> 'reasons', '[]')) x WHERE starts_with(x, ${BEGINS_LATE})))`;
      const freed = await tx`
        UPDATE harness.goal_boards b SET said = (b.said - 'hand') || jsonb_build_object('hand_was', b.said -> 'hand', 'quiet', true), updated_at = now()
         WHERE b.state = 'waiting' AND b.said ? 'hand' AND NOT harness.goal_for_person(b)
           AND NOT EXISTS (SELECT 1 FROM harness.goal_boards o WHERE o.goal_id = b.goal_id AND ${inAPersonsHand(tx)})`;
      if (late.count + freed.count > 0) await event(tx, `Guess the Goal: ${late.count} goals wait for another clip, ${freed.count} go the normal way again`);
      return { ended: late.count, freed: freed.count };
    })) ?? { ended: 0, freed: 0 };
  },

  async view(): Promise<GoalsView> {
    const [cards, goals] = await Promise.all([
      cardRows(),
      sql<Array<Goal & { undrawn: boolean; no_clip: boolean }>>`
        SELECT ${goalOf(sql)}, (${undrawn(sql)}) AS undrawn, NOT EXISTS (SELECT 1 FROM harness.goal_boards b WHERE b.goal_id = g.id AND b.state = ANY(${[...GOAL_STEPS, 'waiting', 'live']}::text[]))
               AND (g.mirrored_url IS NULL OR ${poorClip(sql)} OR EXISTS (SELECT 1 FROM harness.goal_boards b WHERE b.goal_id = g.id AND b.state = 'no_clip' AND ${onItsClip(sql)})) AS no_clip
          FROM goal_choreographies g WHERE g.status <> 'archived'`,
    ]);
    const another = await sql<Array<{ id: string; scorer: string; match: string; year: number; reason: string | null; at: Date }>>`
      SELECT b.id, g.scorer, g.match_label AS match, g.year, b.reason, b.updated_at AS at FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id
       WHERE b.state = 'no_clip' AND b.said ->> 'another_clip' = 'true' AND ${onItsClip(sql)} ORDER BY b.updated_at DESC LIMIT 100`;
    const next = goals.filter((g) => g.undrawn);
    const can = next.filter(ready).length;
    return {
      cards: cards.map(cardOf),
      stock: {
        live: goals.filter((g) => g.status === 'published').length, fromClips: cards.filter((c) => c.state === 'live').length, next: can, notReady: next.length - can,
        noClip: goals.filter((g) => g.no_clip).length,
      },
      anotherClip: another.map((a) => ({ ...a, at: a.at.toISOString() })),
    };
  },
};

export interface GoalsView {
  cards: GoalCard[];
  /** `fromClips`: of those in the game, drawn by this line. `next`: ready to be drawn. `notReady`: a language or a detail is missing. `noClip`: no clip at all, or one that does not show the goal. */
  stock: { live: number; fromClips: number; next: number; notReady: number; noClip: number };
  /** Goals whose clip does not show the move from its start: a person gives each another clip (match, year, why). */
  anotherClip: Array<{ id: string; scorer: string; match: string; year: number; reason: string | null; at: string }>;
}

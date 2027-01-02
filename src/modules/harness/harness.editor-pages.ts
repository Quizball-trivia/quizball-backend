import { z } from 'zod';
import { ConflictError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { doubtChecker } from './harness.doubts.js';
import { forgetRepairs, lockRepairs } from './harness.doubts.fix.js';
import { goalBoards } from './harness.goal-boards.js';
import type { GoalCard } from './harness.goal-boards.rules.js';
import { localDesk, type LocalDeskActor } from './harness.local-desk.js';
import { refusedAnswers } from './harness.refused.js';
import type { EditorRights } from './local-editor.js';

// The two other pages of an HQ editor (local-editor.ts): the goals that wait for a person, and doubtful answers. An editor
// sees what waits, decides, and takes back their own last decision. The decisions themselves are those of the admins'
// pages; here is only who decided what, how it was before, and whether anybody touched it since. A decision and what is
// written down of it are one transaction, and so is taking it back.

type Kind = 'goal' | 'doubt' | 'refused';
type Word = 'yes' | 'no' | 'unsure' | 'again';
const PAGES = { goals: ['goal'], answers: ['doubt', 'refused'] } as const satisfies Record<string, readonly Kind[]>;
export type EditorPage = keyof typeof PAGES;

const word = z.string().trim().min(5, 'Say in a few words what is not right.').max(1000);
export const editorGoalBodySchema = z.discriminatedUnion('word', [
  z.object({ word: z.literal('yes'), at: z.string().datetime() }).strict(),
  z.object({ word: z.enum(['again', 'no']), at: z.string().datetime(), note: word }).strict(),
]);
export const editorAnswerBodySchema = z.object({ word: z.enum(['yes', 'no', 'unsure']) }).strict();
export type EditorGoalBody = z.infer<typeof editorGoalBodySchema>;
export type EditorAnswerBody = z.infer<typeof editorAnswerBodySchema>;

/** `changed`: somebody worked on it since, so it cannot be taken back here. */
export interface LastDecision { id: string; title: string; word: Word; at: string; changed: boolean }
type Db = typeof sql;

const MEANWHILE = 'Somebody decided it meanwhile. Load the page again.';
const SINCE = 'Somebody worked on this since. Ask the team.';
/** The Monday show is played for prizes: its questions stay with the team. What an editor has answered or left to the team is off their list. */
const openDoubts = () => sql`AND c.shelf <> 'show' AND NOT EXISTS (SELECT 1 FROM harness.editor_decisions e WHERE e.kind = 'doubt' AND e.item_id = c.id::text AND e.undone_at IS NULL)`;
const openRefused = () => sql`AND NOT EXISTS (SELECT 1 FROM harness.editor_decisions e WHERE e.kind = 'refused' AND e.item_id = a.id AND e.undone_at IS NULL)`;

const TABLE = { goal: 'harness.goal_boards', doubt: 'harness.doubt_checks', refused: 'harness.refused_answers' } as const;
/** Holds the row until the transaction ends. As the database writes it: read into this program and back, a number could lose a digit. */
const hold = async (tx: Db, kind: Kind, id: string): Promise<string | undefined> => (await tx<Array<{ row: string }>>`SELECT to_jsonb(r)::text AS row FROM ${tx(TABLE[kind])} r WHERE r.id = ${id} FOR UPDATE`)[0]?.row;
/** The versions of everything a decision touches (xmin: whoever writes a row changes it, and no writer can forget to); of a doubt also how its item reads. Null: something of it is gone. */
async function versions(db: Db, kind: Kind, id: string): Promise<string | null> {
  const [now] = kind === 'goal' ? await db<Array<{ v: string }>>`SELECT concat_ws('/', b.xmin, g.xmin, p.xmin) AS v FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id LEFT JOIN harness.goals_published p ON p.goal_id = g.id WHERE b.id = ${id}`
    : kind === 'refused' ? await db<Array<{ v: string }>>`SELECT xmin::text AS v FROM harness.refused_answers WHERE id = ${id}`
    : await db<Array<{ v: string }>>`SELECT c.xmin || '/' || q.xmin AS v FROM harness.doubt_checks c JOIN harness.quality_readings q ON q.game = c.game AND q.shelf = c.shelf AND q.item_id = c.item_id AND q.read_at = c.read_at WHERE c.id = ${id}`;
  if (!now) return null;
  return kind === 'doubt' ? `${now.v}/${await doubtChecker.reads(db, id)}` : now.v;
}
/** One transaction for everything about one item. Repairs take their turn before every other lock. */
async function together<T>(kind: Kind, work: (tx: Db) => Promise<T>): Promise<T> {
  const done = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    if (kind === 'doubt') await lockRepairs(tx);
    return work(tx);
  }) as T;
  if (kind === 'doubt') forgetRepairs();
  return done;
}

/** Claims the item, decides, and writes down how it was and how it was left. */
async function decide<R>(kind: Kind, itemId: string, said: Word, by: LocalDeskActor, work: (tx: Db) => Promise<{ title: string; result: R }>): Promise<R> {
  const result = await together(kind, async (tx) => {
    const [claim] = await tx<Array<{ id: string }>>`
      INSERT INTO harness.editor_decisions (user_id, member, kind, item_id, word) VALUES (${by.id}, ${by.name.slice(0, 200)}, ${kind}, ${itemId}, ${said}) ON CONFLICT DO NOTHING RETURNING id`;
    const before = claim && (await hold(tx, kind, itemId));
    if (!claim || !before) throw new ConflictError(MEANWHILE);
    const done = await work(tx);
    await tx`UPDATE harness.editor_decisions SET title = ${done.title.slice(0, 300)}, before = ${before}::text::jsonb, after = ${await versions(tx, kind, itemId)} WHERE id = ${claim.id}`;
    return done.result;
  });
  logger.info({ editor: by.id, kind, item: itemId, word: said }, 'An editor of HQ decided');
  return result;
}

interface Decided { id: string; kind: Kind; item_id: string; word: Word; title: string; before: string; after: string | null; decided_at: Date; undone: boolean }
/** An editor's last decision on a page, by who they are: a nickname can change. */
const lastOf = async (db: Db, page: EditorPage, by: LocalDeskActor, held = false): Promise<Decided | undefined> => (await db<Decided[]>`
  SELECT id, kind, item_id, word, title, before::text AS before, after, decided_at, undone_at IS NOT NULL AS undone FROM harness.editor_decisions
   WHERE user_id = ${by.id} AND kind = ANY(${[...PAGES[page]]}::text[]) ORDER BY decided_at DESC LIMIT 1 ${held ? db`FOR UPDATE` : db``}`)[0];
const untouched = async (db: Db, d: Decided): Promise<boolean> => d.after !== null && d.after === (await versions(db, d.kind, d.item_id));
async function last(page: EditorPage, by: LocalDeskActor): Promise<LastDecision | null> {
  const d = await lastOf(sql, page, by);
  return d && !d.undone ? { id: d.id, title: d.title, word: d.word, at: d.decided_at.toISOString(), changed: !(await untouched(sql, d)) } : null;
}

export async function waitingForEditors() {
  const goal = await goalBoards.newCount();
  const doubt = await doubtChecker.waitingCount(openDoubts());
  const refused = await refusedAnswers.waitingCount(openRefused());
  return { goal, doubt, refused };
}

export const editorPages = {
  /** What waits on each page an editor has; null for a page that is not theirs, or that cannot be counted now. */
  async waiting(rights: EditorRights, by: LocalDeskActor): Promise<Record<keyof EditorRights, number | null>> {
    const count = async (has: boolean, of: () => Promise<number>) => (has ? of().catch((err: unknown) => { logger.warn({ err }, 'What waits for an editor could not be counted'); return null; }) : null);
    // One after the other: this is asked with every page, and the games of players use the same connections.
    const desk = await count(rights.desk, () => localDesk.waiting(by));
    const goals = await count(rights.goals, async () => goalBoards.newCount());
    const answers = await count(rights.answers, async () => (await doubtChecker.waitingCount(openDoubts())) + (await refusedAnswers.waitingCount(openRefused())));
    return { desk, goals, answers };
  },

  async goals(by: LocalDeskActor): Promise<{ goals: Array<Omit<GoalCard, 'by'>>; last: LastDecision | null }> {
    const [cards, mine] = await boundedAll([() => goalBoards.newCards(), () => last('goals', by)]);
    return { goals: cards.map(({ by: _by, ...c }) => c), last: mine };
  },

  /** Only a goal that is not and never was in the game: one that players know is the team's. */
  async decideGoal(id: string, body: EditorGoalBody, by: LocalDeskActor): Promise<{ state: string }> {
    // Read over the network, so before anything is held.
    const clip = body.word === 'yes' ? await goalBoards.readClip(id) : null;
    return decide('goal', id, body.word, by, async (tx) => {
      const title = await goalBoards.newGoalIn(tx, id);
      if (!title) throw new ConflictError(MEANWHILE);
      return { title, result: await goalBoards.decideIn(tx, id, { action: body.word === 'yes' ? 'publish' : body.word === 'no' ? 'refuse' : 'again', at: body.at, ...('note' in body ? { note: body.note } : {}) }, by.name, clip) };
    });
  },

  async answers(by: LocalDeskActor) {
    const [doubts, refused, doubtCount, refusedCount, mine] = await boundedAll([
      () => doubtChecker.waiting(openDoubts()), () => refusedAnswers.waiting(openRefused()), () => doubtChecker.waitingCount(openDoubts()), () => refusedAnswers.waitingCount(openRefused()), () => last('answers', by),
    ]);
    return { doubts, refused, total: doubtCount + refusedCount, last: mine };
  },

  /** Yes: it is right as it stands. No: it is wrong, and is put right or leaves the game; where no program can do that, the team is told. */
  async decideDoubt(id: string, { word: said }: EditorAnswerBody, by: LocalDeskActor): Promise<{ note: string }> {
    return decide('doubt', id, said, by, async (tx) => {
      const was = await doubtChecker.asItIs(id, tx);
      // Only what is on their list.
      if (!was || was.state !== 'person' || was.shelf === 'show') throw new ConflictError(MEANWHILE);
      const result = said === 'unsure' || (said === 'no' && !was.canOut)
        ? await doubtChecker.leave(tx, id, said === 'no' ? `${by.name} says it is wrong. It has to be corrected by hand.` : `${by.name} is not sure.`)
        : await doubtChecker.decide(id, { action: said === 'yes' ? 'fine' : 'out' }, by.name, undefined, tx);
      return { title: was.title, result: { note: result.note } };
    });
  },

  /** Yes: the game takes this answer once the nightly tests pass. No: it stays refused. */
  async decideRefused(id: string, { word: said }: EditorAnswerBody, by: LocalDeskActor): Promise<{ note: string }> {
    return decide('refused', id, said, by, async (tx) => {
      const was = await refusedAnswers.waitingOne(id, tx);
      if (!was) throw new ConflictError(MEANWHILE);
      if (said !== 'unsure') await refusedAnswers.decideAs(id, { state: said === 'yes' ? 'ready' : 'held' }, by.name, tx);
      return { title: was.answer, result: { note: '' } };
    });
  },

  /** Their own last decision on a page, and nothing older; only while nobody has written to anything it touched. The item goes back first, and then it is free for the next. */
  async undo(page: EditorPage, decisionId: string, by: LocalDeskActor): Promise<{ undone: true; note: string }> {
    const kind = (await lastOf(sql, page, by))?.kind ?? PAGES[page][0];
    return together(kind, async (tx) => {
      const d = await lastOf(tx, page, by, true);
      if (!d || d.id !== decisionId || d.undone || d.kind !== kind) throw new ConflictError('Only your own last decision can be undone, and only once.');
      await hold(tx, d.kind, d.item_id);
      // (A yes has published the goal itself, and `untouched` knows that record from any other.)
      const isNew = d.kind !== 'goal' || (await goalBoards.newGoalIn(tx, d.item_id)) !== null || d.word === 'yes';
      if (!isNew || !(await untouched(tx, d))) throw new ConflictError(SINCE);
      if (d.kind === 'goal') await goalBoards.putBackIn(tx, d.item_id, d.before, by.name);
      else if (d.kind === 'doubt') await doubtChecker.putBackIn(tx, d.item_id, d.before, by.name);
      else await refusedAnswers.putBackIn(tx, d.item_id, d.before);
      await tx`UPDATE harness.editor_decisions SET undone_at = now() WHERE id = ${d.id}`;
      return { undone: true as const, note: d.kind === 'goal' && d.word === 'yes' ? 'It is out of the game again. The team decides about it now.' : '' };
    });
  },
};

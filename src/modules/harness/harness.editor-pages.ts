import { z } from 'zod';
import { ConflictError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { doubtChecker } from './harness.doubts.js';
import { goalBoards } from './harness.goal-boards.js';
import type { GoalCard } from './harness.goal-boards.rules.js';
import { localDesk, type LocalDeskActor } from './harness.local-desk.js';
import { refusedAnswers } from './harness.refused.js';
import type { EditorRights } from './local-editor.js';

// The two other pages of an HQ editor (local-editor.ts): the goals that wait for a person, and doubtful answers. An editor
// sees what waits, decides, and takes back their own last decision. The decisions themselves are those of the admins'
// pages; here is only who decided what, and how it was before.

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

export interface LastDecision { id: string; title: string; word: Word; at: string }

const MEANWHILE = 'Somebody decided it meanwhile. Load the page again.';
/** The Monday show is played for prizes: its questions stay with the team. What an editor has answered or left to the team is off their list. */
const openDoubts = () => sql`AND c.shelf <> 'show' AND NOT EXISTS (SELECT 1 FROM harness.editor_decisions e WHERE e.kind = 'doubt' AND e.item_id = c.id::text AND e.undone_at IS NULL)`;
const openRefused = () => sql`AND NOT EXISTS (SELECT 1 FROM harness.editor_decisions e WHERE e.kind = 'refused' AND e.item_id = a.id AND e.undone_at IS NULL)`;

/** Writes down who decides, does it, and keeps what is needed to take it back. What was refused leaves no trace. */
async function decide<R>(kind: Kind, itemId: string, said: Word, by: LocalDeskActor, work: () => Promise<{ title: string; before: unknown; after: string; result: R }>): Promise<R> {
  const [claim] = await sql<Array<{ id: string }>>`
    INSERT INTO harness.editor_decisions (user_id, member, kind, item_id, word) VALUES (${by.id}, ${by.name.slice(0, 200)}, ${kind}, ${itemId}, ${said}) ON CONFLICT DO NOTHING RETURNING id`;
  if (!claim) throw new ConflictError(MEANWHILE);
  let done;
  try {
    done = await work();
  } catch (error) {
    await sql`DELETE FROM harness.editor_decisions WHERE id = ${claim.id}`;
    throw error;
  }
  await sql`UPDATE harness.editor_decisions SET title = ${done.title.slice(0, 300)}, before = ${sql.json((done.before ?? null) as never)}, after = ${done.after} WHERE id = ${claim.id}`;
  logger.info({ editor: by.id, kind, item: itemId, word: said }, 'An editor of HQ decided');
  return done.result;
}

const last = async (page: EditorPage, by: LocalDeskActor): Promise<LastDecision | null> => {
  const [row] = await sql<Array<{ id: string; title: string; word: Word; decided_at: Date; can: boolean }>>`
    SELECT id, title, word, decided_at, undone_at IS NULL AND after IS NOT NULL AS can FROM harness.editor_decisions
     WHERE user_id = ${by.id} AND kind = ANY(${[...PAGES[page]]}::text[]) ORDER BY decided_at DESC LIMIT 1`;
  return row?.can ? { id: row.id, title: row.title, word: row.word, at: row.decided_at.toISOString() } : null;
};

export const editorPages = {
  /** What waits on each page an editor has; null for a page that is not theirs, or that cannot be counted now. */
  async waiting(rights: EditorRights, by: LocalDeskActor): Promise<Record<keyof EditorRights, number | null>> {
    const count = async (has: boolean, of: () => Promise<number>) => (has ? of().catch((err: unknown) => { logger.warn({ err }, 'What waits for an editor could not be counted'); return null; }) : null);
    const [desk, goals, answers] = await Promise.all([
      count(rights.desk, () => localDesk.waiting(by)),
      count(rights.goals, () => goalBoards.waitingCount()),
      count(rights.answers, async () => (await doubtChecker.waitingCount(openDoubts())) + (await refusedAnswers.waitingCount(openRefused()))),
    ]);
    return { desk, goals, answers };
  },

  async goals(by: LocalDeskActor): Promise<{ goals: Array<Omit<GoalCard, 'by'>>; last: LastDecision | null }> {
    const [{ cards }, mine] = await Promise.all([goalBoards.view(), last('goals', by)]);
    return { goals: cards.filter((c) => c.state === 'waiting').map(({ by: _by, ...c }) => c), last: mine };
  },

  async decideGoal(id: string, body: EditorGoalBody, by: LocalDeskActor): Promise<{ state: string }> {
    return decide('goal', id, body.word, by, async () => {
      const before = await goalBoards.asItIs(id);
      const result = await goalBoards.decide(id, { action: body.word === 'yes' ? 'publish' : body.word === 'no' ? 'refuse' : 'again', at: body.at, ...('note' in body ? { note: body.note } : {}) }, by.name);
      return { title: before.title, before: before.row, after: (await goalBoards.asItIs(id)).at, result };
    });
  },

  async answers(by: LocalDeskActor) {
    const [doubts, refused, doubtCount, refusedCount, mine] = await Promise.all([
      doubtChecker.waiting(openDoubts()), refusedAnswers.waiting(openRefused()), doubtChecker.waitingCount(openDoubts()), refusedAnswers.waitingCount(openRefused()), last('answers', by),
    ]);
    return { doubts, refused, total: doubtCount + refusedCount, last: mine };
  },

  /** Yes: it is right as it stands. No: it is wrong, and is put right or leaves the game; where no program can do that, the team is told. */
  async decideDoubt(id: string, { word: said }: EditorAnswerBody, by: LocalDeskActor): Promise<{ note: string }> {
    return decide('doubt', id, said, by, async () => {
      const was = await doubtChecker.asItIs(id);
      // Only what is on their list.
      if (!was || was.state !== 'person' || was.shelf === 'show') throw new ConflictError(MEANWHILE);
      const result = said === 'unsure' || (said === 'no' && !was.canOut)
        ? await doubtChecker.leave(id, said === 'no' ? `${by.name} says it is wrong. It has to be corrected by hand.` : `${by.name} is not sure.`)
        : await doubtChecker.decide(id, { action: said === 'yes' ? 'fine' : 'out' }, by.name);
      return { title: was.title, before: { note: was.note }, after: said, result: { note: result.note } };
    });
  },

  /** Yes: the game takes this answer once the nightly tests pass. No: it stays refused. */
  async decideRefused(id: string, { word: said }: EditorAnswerBody, by: LocalDeskActor): Promise<{ note: string }> {
    return decide('refused', id, said, by, async () => {
      const was = await refusedAnswers.waitingOne(id);
      if (!was) throw new ConflictError(MEANWHILE);
      const now = said === 'unsure' ? null : await refusedAnswers.decideAs(id, { state: said === 'yes' ? 'ready' : 'held' }, by.name, true);
      return { title: was.answer, before: { state: was.state }, after: now?.stateAt ?? said, result: { note: '' } };
    });
  },

  /** Their own last decision on a page, and nothing older. Whatever changed since stops it, with a sentence that says so. */
  async undo(page: EditorPage, decisionId: string, by: LocalDeskActor): Promise<{ undone: true }> {
    const kinds = [...PAGES[page]] as string[];
    const [d] = await sql<Array<{ kind: Kind; item_id: string; word: Word; before: Record<string, unknown>; after: string }>>`
      UPDATE harness.editor_decisions e SET undone_at = now() WHERE e.id = ${decisionId} AND e.user_id = ${by.id} AND e.kind = ANY(${kinds}::text[]) AND e.undone_at IS NULL AND e.after IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM harness.editor_decisions n WHERE n.user_id = e.user_id AND n.kind = ANY(${kinds}::text[]) AND n.decided_at > e.decided_at)
      RETURNING kind, item_id, word, before, after`;
    if (!d) throw new ConflictError('Only your own last decision can be undone, and only once.');
    try {
      if (d.kind === 'goal') await goalBoards.putBack(d.item_id, d.word, d.before, d.after, by.name);
      else if (d.kind === 'doubt') await doubtChecker.putBack(d.item_id, String(d.before.note ?? ''), by.name);
      else if (d.word !== 'unsure') await refusedAnswers.putBack(d.item_id, String(d.before.state), d.after, by.name);
    } catch (error) {
      await sql`UPDATE harness.editor_decisions SET undone_at = NULL WHERE id = ${decisionId}`;
      throw error;
    }
    return { undone: true };
  },
};

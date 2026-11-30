import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql } from '../../db/index.js';

// Engineering tasks (table harness.eng_tasks): work on the game itself, which
// no agent builds. A person writes an idea, the HQ Assistant sees that it needs
// the game changed and writes a brief for it, and accepting the idea puts the
// task here. The engineers copy the prompt into Claude Code and build it by
// hand; here they only say who has it and when it is done.

type Db = typeof sql;

export const ENG_TASK_STATUSES = ['open', 'doing', 'done', 'dropped'] as const;
export type EngTaskStatus = (typeof ENG_TASK_STATUSES)[number];

export interface EngTaskRow {
  id: string;
  number: number;
  title: string;
  what: string;
  prompt: string;
  idea_id: string | null;
  idea_number: number | null;
  created_by: string | null;
  status: EngTaskStatus;
  status_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}
const COLUMNS = sql`t.id, t.number, t.title, t.what, t.prompt, t.idea_id, i.number AS idea_number, t.created_by, t.status, t.status_by, t.created_at, t.updated_at`;
const FROM = sql`harness.eng_tasks t LEFT JOIN harness.ideas i ON i.id = t.idea_id`;

/** The idea a task came from, as the brief quotes it. */
export interface EngTaskOrigin {
  ideaId: string;
  number: number;
  /** The idea in the words it was written in. */
  text: string;
  by: string | null;
}

/** Pure: a task as HQ shows it. */
export function engTaskView(r: EngTaskRow) {
  return {
    id: r.id,
    number: r.number,
    title: r.title,
    what: r.what,
    prompt: r.prompt,
    ideaNumber: r.idea_number,
    createdBy: r.created_by,
    status: r.status,
    statusBy: r.status_by,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/**
 * Pure: the whole text an engineer gives to Claude Code. The brief was written by an agent that has never seen the
 * code, so the text says so and asks for it to be checked against the code first.
 */
export function engTaskPrompt(task: { number: number; title: string; brief: string }, origin?: EngTaskOrigin | null): string {
  const asked = origin?.text.trim();
  return [
    'You are working in the QuizBall workspace: the website (web/, Next.js), the server (quizball-backend/, Node with Express) and the mobile app (quizball-mobile/, Expo). ' +
      'Follow the CLAUDE.md in the workspace and in each repository.',
    `This is engineering task #${task.number} from QuizBall HQ: ${task.title}`,
    'The brief below was written by an agent that has not seen the code. Before you write anything, find the code it touches and check each assumption in the brief against it. ' +
      'Where the brief and the code disagree, or the brief leaves something open, stop and ask instead of guessing.',
    ...(asked ? [`## What the team asked, in their own words (idea #${origin!.number}${origin!.by ? `, from ${origin!.by}` : ''})\n${asked}`] : []),
    `## Brief\n${task.brief.trim()}`,
  ].join('\n\n');
}

export const engineering = {
  /** Everything still to build, and what was finished or dropped in the last 30 days. */
  async list() {
    const rows = await sql<EngTaskRow[]>`
      (SELECT ${COLUMNS} FROM ${FROM} WHERE t.status IN ('open', 'doing') ORDER BY t.created_at DESC LIMIT 300)
      UNION ALL
      (SELECT ${COLUMNS} FROM ${FROM} WHERE t.status IN ('done', 'dropped') AND t.updated_at > now() - interval '30 days' ORDER BY t.updated_at DESC LIMIT 100)`;
    return { tasks: rows.map(engTaskView) };
  },

  /** Puts a task on the list. An idea puts one task here, once. */
  async create(input: { title: string; what: string; brief: string; by: string }, origin?: EngTaskOrigin | null) {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      // The number is part of the prompt, so it is taken first.
      const [next] = await tx<Array<{ n: string }>>`SELECT nextval('harness.eng_task_number') AS n`;
      const number = Number(next!.n);
      const prompt = engTaskPrompt({ number, title: input.title, brief: input.brief }, origin);
      const rows = await tx<Array<{ id: string }>>`
        INSERT INTO harness.eng_tasks (number, title, what, prompt, idea_id, created_by)
        VALUES (${number}, ${input.title}, ${input.what}, ${prompt}, ${origin?.ideaId ?? null}, ${input.by})
        ON CONFLICT (idea_id) WHERE idea_id IS NOT NULL DO NOTHING
        RETURNING id`;
      if (!rows.length) throw new ConflictError('This idea already has a task on the Engineering list.');
      await tx`INSERT INTO harness.events (type, level, message) VALUES ('engineering', 'info', ${`Engineering task ${number} added by ${input.by}: ${input.title}`.slice(0, 1000)})`;
      return { id: rows[0]!.id, number };
    });
  },

  /** Someone takes a task, finishes it, drops it, or puts it back. */
  async setStatus(id: string, status: EngTaskStatus, by: string) {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const [before] = await tx<Array<{ status: EngTaskStatus; number: number; status_by: string | null }>>`SELECT status, number, status_by FROM harness.eng_tasks WHERE id = ${id} FOR UPDATE`;
      if (!before) throw new NotFoundError('That task no longer exists.');
      // Two people pressed "I am doing it": the second is told, so the same thing is not built twice.
      if (status === 'doing' && before.status === 'doing' && before.status_by !== by) throw new ConflictError(`${before.status_by ?? 'Someone else'} already took this task.`);
      if (before.status !== status) {
        // Back on the list, it is nobody's.
        await tx`UPDATE harness.eng_tasks SET status = ${status}, status_by = ${status === 'open' ? null : by}, updated_at = now() WHERE id = ${id}`;
        const did = status === 'doing' ? 'taken' : status === 'done' ? 'marked done' : status === 'dropped' ? 'dropped' : 'put back on the list';
        await tx`INSERT INTO harness.events (type, level, message) VALUES ('engineering', 'info', ${`Engineering task ${before.number} ${did} by ${by}`.slice(0, 1000)})`;
      }
      const [row] = await tx<EngTaskRow[]>`SELECT ${COLUMNS} FROM ${FROM} WHERE t.id = ${id}`;
      return engTaskView(row!);
    });
  },
};

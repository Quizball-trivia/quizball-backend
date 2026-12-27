import type { sql } from '../../db/index.js';
import { goalSchema, type MinutoGoal } from '../minuto/minuto.goal.js';
import { minuteText } from './harness.days.minuto.js';

// Stored What Minute? days held against HQ's own list of goals (harness.minuto_candidates). A goal is on that list only with
// the minute of the official match record, so a goal corrected there is a mistake in every day that still has it as it was.
// The days before HQ made them came from files: a goal without a row, or one that cannot be read, is counted, never taken for right.

type Db = typeof sql;
type Stored = ReadonlyArray<{ day: string; content: object }>;

const score = ([home, away]: readonly [number, number]) => `${home}-${away}`;
/** What the two are compared in. Names in other languages are not: their spelling is corrected in the stored days, not on the list. */
const SAYS: ReadonlyArray<[string, (g: MinutoGoal) => string]> = [
  ['minute', (g) => minuteText(g.minute)],
  ['scorer', (g) => g.scorer.name.en],
  ['match', (g) => `${g.home.name.en} against ${g.away.name.en}`],
  ['date', (g) => g.date],
  ['competition', (g) => `${g.comp} ${g.year}, ${g.stage}${g.group ? ` ${g.group}` : ''}${g.leg ? `, leg ${g.leg}` : ''}`],
  ['final score', (g) => `${score(g.score)}${g.aet ? ' after extra time' : ''}${g.pens ? `, ${score(g.pens)} on penalties` : ''}`],
  ['score after the goal', (g) => score(g.scoreAfter)],
  ['side', (g) => g.side],
  ['kind of goal', (g) => (g.penalty ? 'a penalty' : 'no penalty')],
];

/** Pure: what the list says otherwise about a goal of a day, in words. */
export const goalMistakes = (stored: MinutoGoal, listed: MinutoGoal): string[] =>
  SAYS.flatMap(([what, of]) => (of(stored) === of(listed) ? [] : [`${stored.scorer.name.en}, ${stored.home.name.en} against ${stored.away.name.en}, ${stored.date}: the day has ${of(stored)} as the ${what}, but the list of goals says ${of(listed)}`]));

async function read(tx: Db, rows: Stored) {
  const days = rows.map(({ day, content }) => {
    const all = Array.isArray(content) ? content : [];
    return { day, all: all.length, goals: all.flatMap((raw) => { const g = goalSchema.safeParse(raw); return g.success ? [g.data] : []; }) };
  });
  const ids = days.flatMap((d) => d.goals.map((g) => g.id));
  const listed = new Map((await tx<Array<{ goal: unknown }>>`SELECT goal FROM harness.minuto_candidates WHERE goal_id = ANY(${ids}::text[])`)
    .flatMap(({ goal }) => { const g = goalSchema.safeParse(goal); return g.success ? [[g.data.id, g.data] as const] : []; }));
  return { days, listed };
}

export async function minutoWrongNow(tx: Db, rows: Stored): Promise<Map<string, string[]>> {
  const { days, listed } = await read(tx, rows);
  return new Map(days.flatMap(({ day, goals }) => {
    const wrong = goals.flatMap((g) => (listed.has(g.id) ? goalMistakes(g, listed.get(g.id)!) : []));
    return wrong.length ? [[day, wrong] as const] : [];
  }));
}

/** Goals of these days that nothing was compared with. */
export async function minutoUnseen(tx: Db, rows: Stored): Promise<number> {
  const { days, listed } = await read(tx, rows);
  return days.reduce((n, d) => n + d.all - d.goals.filter((g) => listed.has(g.id)).length, 0);
}

import type { sql } from '../../db/index.js';
import type { Alarm } from './harness.output.js';
import { forPerson } from './harness.refused.js';

// Two lines of the output alarm about what players type: an answer refused by mistake that nobody works on, and the
// account of the live answer check when it is nearly used up.

type Db = typeof sql;
const HOUR = 3_600_000;
/** The two nightly lists. Nobody works for any other name yet, apart from the page a person reads (forPerson). */
const AT_WORK = ['spelling list', 'tic tac toe facts'];
const WAITS_MS = 24 * HOUR;

/** What was found before this day is the old pile: it is worked off and told beside the new ones, but it raises no alarm by itself. */
const PILE_UNTIL = new Date('2026-12-31T20:00:00Z');

export interface NoStep { fresh: number; oldest: Date | null; pile: number }
/** Answers refused by mistake, found longer ago than a day, with no job and no person for them. */
export const readNoStep = async (tx: Db, now: Date): Promise<NoStep> => (await tx<[NoStep]>`
  SELECT count(*) FILTER (WHERE a.state_at >= ${PILE_UNTIL})::int AS fresh, min(a.state_at) FILTER (WHERE a.state_at >= ${PILE_UNTIL}) AS oldest,
         count(*) FILTER (WHERE a.state_at < ${PILE_UNTIL})::int AS pile
    FROM harness.refused_answers a
   WHERE a.verdict = 'right' AND a.state = 'found' AND a.state_at < ${new Date(now.getTime() - WAITS_MS)}
     AND NOT (${forPerson()}) AND NOT (a.action <> '' AND lower(btrim(a.owner)) = ANY(${AT_WORK}::text[]))`)[0];

/** Pure. */
export function noStepAlarm({ fresh, oldest, pile }: NoStep, ge: (at: Date | string) => string): Alarm[] {
  if (!fresh || !oldest) return [];
  const one = fresh === 1;
  const text = `Answers players typed: ${fresh.toLocaleString('en-US')} new right ${one ? 'answer is' : 'answers are'} still refused and nobody works on ${one ? 'it' : 'them'}, the oldest since ${ge(oldest)}`
    + (pile ? `. Besides, ${pile.toLocaleString('en-US')} old ${pile === 1 ? 'one' : 'ones'} from before 1 January 2027 ${pile === 1 ? 'is' : 'are'} left` : '');
  return [{ key: 'no-step:refused-answers', name: 'Answers players typed', level: 'orange', text, plain: text }];
}

export type Windows = Record<string, { utilization?: number | null; resets_at?: string | null }>;
/** Told while there is still time to do something: at 90% the check stops by itself. */
export const NEARLY = 0.8;
const OF: Readonly<Record<string, string>> = { five_hour: 'its 5 hours', seven_day: 'its week' };
/** Without its account or its row it is not known, which is not the same as having room: then it says so. */
export async function readCheckSeat(tx: Db, account: string | null): Promise<Windows> {
  const [row] = account ? await tx<Array<{ windows: Windows | null }>>`SELECT windows FROM harness.accounts WHERE id = ${account}` : [];
  if (!row) throw new Error('The account of the live answer check is not known yet');
  return row.windows ?? {};
}

/** Pure. */
export function checkSeatAlarm(windows: Windows | null, now: Date, ge: (at: Date | string) => string): Alarm[] {
  const full = Object.entries(OF).flatMap(([key, name]) => {
    const w = windows?.[key];
    return typeof w?.utilization === 'number' && w.utilization >= NEARLY && w.resets_at && Date.parse(w.resets_at) > now.getTime()
      ? [`${Math.round(w.utilization * 100)}% of ${name} (new ${ge(w.resets_at)})`] : [];
  });
  if (!full.length) return [];
  const text = `Live answer check: its account has used ${full.join(' and ')}. When it is full, right answers that are not on a list do not count`;
  return [{ key: 'seat:live-check', name: 'Live answer check', level: 'orange', text, plain: text }];
}

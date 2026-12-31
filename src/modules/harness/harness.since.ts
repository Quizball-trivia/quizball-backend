import { sql, withStatementTimeout } from '../../db/index.js';

// Since when something is as it is now, where no table says it: one small row for each question, so that every server
// gives the same answer, also one that has just started. What is no longer so is forgotten, and starts anew when it is back.
// The row keeps when its picture was taken, by the database's clock: a server that looked earlier, or at the same moment, and
// writes later changes nothing.

type Db = typeof sql;
interface Kept { at: string; of: Record<string, string> }
const keyOf = (name: string): string => `since.${name}`;
const times = (kept: Kept | undefined): Map<string, Date> => new Map(Object.entries(kept?.of ?? {}).map(([k, at]) => [k, new Date(at)]));

/** For a note beside other work: whoever holds the row or the database up, it gives up after a moment. */
export const shortly = <T>(work: (db: Db) => Promise<T>): Promise<T> => withStatementTimeout(async (t) => {
  const tx = t as unknown as Db;
  await tx`SELECT set_config('lock_timeout', '2000', true)`;
  return work(tx);
}, 5_000);

/** The database's clock, the same for every server. */
export async function databaseNow(db: Db = sql): Promise<Date> {
  const [row] = await db<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  return row!.now;
}

export async function sinceWhen(db: Db, name: string): Promise<Map<string, Date>> {
  const [row] = await db<Array<{ value: Kept }>>`SELECT value FROM harness.policies WHERE key = ${keyOf(name)}`;
  return times(row?.value);
}

/** Notes what was so when it was read (`readAt`, taken before the reading). The first time of each stays. One that is not newer than the picture kept is refused, and what is kept is the answer. */
export async function noteSince(db: Db, name: string, now: readonly string[], readAt: Date): Promise<Map<string, Date>> {
  const at = readAt.toISOString();
  const [row] = await db<Array<{ value: Kept }>>`
    INSERT INTO harness.policies AS p (key, value, note) VALUES (${keyOf(name)}, ${db.json({ at, of: Object.fromEntries(now.map((k) => [k, at])) } as never)}, 'Written by HQ itself: since when')
    ON CONFLICT (key) DO UPDATE SET updated_at = now(), value = jsonb_build_object('at', excluded.value -> 'at',
      'of', (SELECT coalesce(jsonb_object_agg(k.key, coalesce(p.value -> 'of' -> k.key, k.value)), '{}') FROM jsonb_each(excluded.value -> 'of') AS k))
      WHERE (p.value ->> 'at')::timestamptz < (excluded.value ->> 'at')::timestamptz
    RETURNING value`;
  return row ? times(row.value) : sinceWhen(db, name);
}

/** The same for one thing at a time, under a name only this writes: that it is so (the first time stays), or no longer. */
export async function setSince(db: Db, name: string, thing: string, so: boolean, at: Date = new Date()): Promise<void> {
  if (!so) { await db`UPDATE harness.policies SET value = value #- ARRAY['of', ${thing}::text], updated_at = now() WHERE key = ${keyOf(name)} AND value -> 'of' ? ${thing}`; return; }
  const seen = at.toISOString();
  await db`INSERT INTO harness.policies AS p (key, value, note) VALUES (${keyOf(name)}, ${db.json({ at: seen, of: { [thing]: seen } } as never)}, 'Written by HQ itself: since when')
    ON CONFLICT (key) DO UPDATE SET value = jsonb_build_object('at', excluded.value -> 'at', 'of', (excluded.value -> 'of') || (p.value -> 'of')), updated_at = now() WHERE NOT p.value -> 'of' ? ${thing}`;
}

/** The rounds of the servers that start HQ's work (harness.reports.ts), as they are noted here: every half hour, and every three minutes. */
export const ROUNDS = { half: 'rounds.half', quick: 'rounds.quick' } as const;
/** When such a round last came to its end on any server, by when it began, and since when each step of it fails. Null: none was noted yet. */
export async function roundState(db: Db, name: string): Promise<{ at: Date; broken: Map<string, Date> } | null> {
  const [row] = await db<Array<{ value: Kept }>>`SELECT value FROM harness.policies WHERE key = ${keyOf(name)}`;
  return row ? { at: new Date(row.value.at), broken: times(row.value) } : null;
}

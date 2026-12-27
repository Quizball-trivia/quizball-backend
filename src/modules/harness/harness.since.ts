import { sql } from '../../db/index.js';

// Since when something is as it is now, where no table says it: one small row for each question, so that every server
// gives the same answer, also one that has just started. What is no longer so is forgotten, and starts anew when it is back.

type Db = typeof sql;
const keyOf = (name: string): string => `since.${name}`;

export async function sinceWhen(db: Db, name: string): Promise<Map<string, Date>> {
  const [row] = await db<Array<{ value: Record<string, string> }>>`SELECT value FROM harness.policies WHERE key = ${keyOf(name)}`;
  return new Map(Object.entries(row?.value ?? {}).map(([k, at]) => [k, new Date(at)]));
}

/** Notes what is so now. Writes only when something came or went; of two servers the first one's time stays. */
export async function noteSince(db: Db, name: string, now: readonly string[], at: Date = new Date()): Promise<Map<string, Date>> {
  const known = await sinceWhen(db, name);
  const here = [...new Set(now)];
  if (here.length === known.size && here.every((k) => known.has(k))) return known;
  const fresh = db.json(Object.fromEntries(here.map((k) => [k, at.toISOString()])) as never);
  await db`
    INSERT INTO harness.policies AS p (key, value, note) VALUES (${keyOf(name)}, ${fresh}, 'Written by HQ itself: since when')
    ON CONFLICT (key) DO UPDATE SET updated_at = now(),
      value = (SELECT coalesce(jsonb_object_agg(k.key, coalesce(p.value -> k.key, k.value)), '{}') FROM jsonb_each(excluded.value) AS k)`;
  return sinceWhen(db, name);
}

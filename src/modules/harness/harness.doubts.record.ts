import { ConflictError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { byNewGame, type NewGameKey } from '../games/new-games.js';

// The change record of the Doubt Checker's repairs (harness.doubts.fix.ts), the same for every list: each row a repair
// changes, or whose text its verdict is about, exactly as it was, with a fingerprint of it before, and its version after. It is written in
// the transaction of the change. A row of another version was written since, by somebody else: then nothing is put back,
// also when it reads the same again (switched on and off once more by a person).

type Db = typeof sql;
/** By table: its key, and what putting back writes. A table without columns to write is only watched, or put back by the program of its game. */
type DayTable = { key: [['day', 'date']]; write: [] };
const TABLES = {
  questions: { key: [['id', 'uuid']], write: ['status'] },
  question_payloads: { key: [['question_id', 'uuid']], write: [] },
  partner_content_pool: { key: [['partner_slug', 'text'], ['game_id', 'text'], ['question_id', 'uuid']], write: ['active'] },
  'harness.type_drafts': { key: [['id', 'uuid']], write: ['state', 'undone_by'] },
  room_pool: { key: [['game', 'text'], ['item_id', 'text']], write: ['enabled', 'payload'] },
  duel_pool: { key: [['game', 'text'], ['item_id', 'text']], write: ['enabled'] },
  shared_player_days: { key: [['day', 'date']], write: ['pairs', 'content_version'] },
  conexiones_days: { key: [['day', 'date']], write: [] },
  buscaminas_days: { key: [['day', 'date']], write: [] },
  tenable_days: { key: [['day', 'date']], write: [] },
  card_detective_days: { key: [['day', 'date']], write: [] },
  ...(byNewGame(() => ({ key: [['day', 'date']], write: [] }), (g) => g.days) as Record<`${NewGameKey}_days`, DayTable>),
} as const satisfies Record<string, { key: ReadonlyArray<readonly [string, string]>; write: readonly string[] }>;

export interface RowKey { table: keyof typeof TABLES; key: string[] }
export interface Kept extends RowKey { before: string; after: string }

const at = (r: RowKey) => TABLES[r.table].key.map(([column, type], i) => `t.${column} = $${i + 1}::${type}`).join(' AND ');
type Held = Record<'before' | 'after' | 'row', string>;
/**
 * The row as the database writes it: read into this program and back, a number could lose a digit. `before` is what it says;
 * `after` has the transaction that wrote it last too (xmin), which every table has and no writer can forget.
 */
async function held(tx: Db, r: RowKey): Promise<Held | null> {
  const [found] = await tx.unsafe<Held[]>(`SELECT x.print AS before, x.print || '/' || x.xmin AS after, x.row FROM (
    SELECT md5((to_jsonb(t) - 'updated_at')::text) AS print, t.xmin::text AS xmin, to_jsonb(t)::text AS row FROM ${r.table} t WHERE ${at(r)} FOR UPDATE) x`, r.key);
  return found ?? null;
}

/** Holds the rows, lets `work` change them, and returns the record of it as JSON. Null: `work` changed nothing. */
export async function changing<T>(tx: Db, rows: readonly RowKey[], work: () => Promise<T | null>): Promise<{ did: T; rows: string } | null> {
  const close = await opening(tx, rows);
  const did = await work();
  return did === null ? null : { did, rows: await close() };
}
/** The same in two steps, for a change another program makes in between. */
export async function opening(tx: Db, rows: readonly RowKey[]): Promise<() => Promise<string>> {
  const before: Held[] = [];
  for (const r of rows) {
    const now = await held(tx, r);
    if (!now) throw new Error(`Nothing is stored in ${r.table} for ${r.key.join(', ')}`);
    before.push(now);
  }
  return async () => {
    const out: string[] = [];
    for (const [i, r] of rows.entries()) {
      const after = await held(tx, r);
      out.push(`{"table":${JSON.stringify(r.table)},"key":${JSON.stringify(r.key)},"before":"${before[i]!.before}","after":"${after?.after ?? 'gone'}","row":${before[i]!.row}}`);
    }
    return `[${out.join(',')}]`;
  };
}

export const CHANGED_SINCE = 'It was changed since, by a person or another program, so nothing was put back. Look at it by hand.';
/** Throws unless every row is still as the repair left it, or, with `before`, as it was before the repair. */
export async function untouched(tx: Db, rows: readonly Kept[], which: 'after' | 'before' = 'after'): Promise<void> {
  if (rows.length === 0) throw new ConflictError('Nothing was kept of it, so it cannot be put back.');
  for (const r of rows) if ((await held(tx, r))?.[which] !== r[which]) throw new ConflictError(CHANGED_SINCE);
}

/** Writes the kept rows of a check over what is there now. Everything is as it was before the repair, or this throws. */
export async function putBackRows(tx: Db, check: string, rows: readonly Kept[]): Promise<void> {
  await untouched(tx, rows);
  for (const [i, r] of rows.entries()) {
    const { key, write } = TABLES[r.table];
    if (write.length === 0) continue;
    await tx.unsafe(`UPDATE ${r.table} t SET ${write.map((c) => `${c} = o.${c}`).join(', ')}
      FROM harness.doubt_checks d, LATERAL jsonb_populate_record(NULL::${r.table}, d.fix->'rows'->$${key.length + 1}::int->'row') o WHERE ${at(r)} AND d.id = $${key.length + 2}::uuid`, [...r.key, i, check] as never[]);
  }
  await untouched(tx, rows, 'before');
}

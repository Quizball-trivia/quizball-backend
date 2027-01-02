import { randomBytes } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { d501CategorySchema, finishWithin, MAX_VALUE, type D501Category } from '../darts501/darts501.content.js';
import { conflict, D501_CONTENT_LOCK, keysOf, pairsComparable, sharedFinish, versionOf, type Item, type LedgerRow } from '../darts501/darts501.seed.js';
import { SAME_MAN_VERSION } from '../footballers/footballers.same-man.js';
import type { Held } from './harness.days.facts.js';
import type { OwnGame } from './harness.days.own.js';
import type { Plan } from './harness.days.remake.js';
import { faultWords, saidOf, type FactFault } from './harness.fact-days.js';

// Stored Darts 501 boards. Whether a number is right, who is missing, and whether a number is two men's: only the football
// database's machine can tell, and it says so every night (harness.fact-days.ts). What this server knows by itself is which
// two records are one man (footballer_same_man): a board that has both would score him twice.
//
// Such a board is not made again but put right: the numbers that were proved wrong are changed and everything else stays.
// The rules of the seed script count for the new board as they did for the old one (darts501.seed.ts).

type Db = typeof sql;
type Row = { day: string; content: object; version?: string };

/** A correction is a few numbers. With more than this the board, or the records, need a person. */
const MOST_FIXES = 10;
/** Families of sources that have to agree before a number is changed without a person. */
const PROOF = 2;
const surely = (f: FactFault): boolean => new Set(f.by.map((b) => b.toLowerCase())).size >= PROOF;

/** Two records of one man that both have a number on a board, by day. */
async function twiceOn(tx: Db, days: ReadonlyArray<{ day: string; eids: string[] }>): Promise<Map<string, string[]>> {
  const all = [...new Set(days.flatMap((d) => d.eids))];
  const pairs = all.length === 0 ? [] : await tx<Array<{ pid: string; same: string; name: string | null }>>`
    SELECT s.pid, s.same_as AS same, (SELECT w.name FROM wordgame_players w WHERE w.pid = s.pid ORDER BY w.release_id DESC LIMIT 1) AS name
      FROM footballer_same_man s WHERE s.version = ${SAME_MAN_VERSION} AND s.pid = ANY(${tx.array(all)}::text[]) AND s.same_as = ANY(${tx.array(all)}::text[])`;
  return new Map(days.flatMap(({ day, eids }) => {
    const on = new Set(eids);
    const twice = [...new Set(pairs.filter((p) => on.has(p.pid) && on.has(p.same)).map((p) => `${p.name ?? p.pid} is on the board twice, under two records`))];
    return twice.length ? [[day, twice] as const] : [];
  }));
}

export async function dartsWrongNow(tx: Db, rows: ReadonlyArray<Row>, _today?: string, now: Date = new Date()): Promise<Held> {
  const days = rows.map((r) => ({ day: r.day, board: d501CategorySchema.safeParse(r.content).data }));
  const twice = await twiceOn(tx, days.flatMap((d) => (d.board ? [{ day: d.day, eids: d.board.entries.map((e) => e.eid) }] : [])));
  const said = await saidOf(tx, 'darts501', rows, now);
  const wrong = new Map(days.flatMap(({ day, board }) => {
    const all = [...(board ? [] : ['The board can no longer be read']), ...(said.get(day)?.wrong ?? []).map(faultWords), ...(twice.get(day) ?? [])];
    return all.length ? [[day, all] as const] : [];
  }));
  // Numbers nobody could hold against anything: all of a board the machine has said nothing about.
  const seen = (day: string) => (said.get(day)?.fresh ? said.get(day)! : null);
  return {
    factKeys: new Map(days.flatMap(({ day, board }) => {
      const f = seen(day)?.wrong[0];
      return board && f && surely(f) ? [[day, JSON.stringify([board.topicKey, f.eid, f.kind, faultWords(f)])] as const] : [];
    })),
    wrong, unseen: days.reduce((n, d) => n + (seen(d.day)?.unsure ?? d.board?.entries.length ?? 0), 0),
    unread: days.filter((d) => !seen(d.day)).length,
  };
}

/** Pure: the board with its proved mistakes put right, or why a person has to do it. */
export function corrected(board: D501Category, faults: readonly FactFault[]): { board: D501Category } | { why: string } {
  if (faults.length === 0) return { why: 'The football database names no wrong number on it' };
  if (faults.length > MOST_FIXES) return { why: `${faults.length} numbers are wrong: that is more than a correction` };
  const unproved = faults.find((f) => !surely(f));
  if (unproved) return { why: `Only one source speaks against the number of ${unproved.name}` };
  const at = new Map(board.entries.map((e) => [e.eid, e.value]));
  for (const f of faults) {
    if (f.kind === 'missing' ? at.has(f.eid) : at.get(f.eid) !== f.has) return { why: `The board does not have the number of ${f.name} that was read` };
    const is = f.kind === 'gone' ? 0 : f.is;
    if (is === null) return { why: `${f.name} is two men, and the right number is not known` };
    if (is === 0) { at.delete(f.eid); continue; }
    if (!Number.isInteger(is) || is > MAX_VALUE) return { why: `${is} is no number a dart can have` };
    at.set(f.eid, is);
  }
  const had = board.entries;
  const falls = had.every((e, i) => i === 0 || had[i - 1]!.value >= e.value);
  const entries = [...at].map(([eid, value]) => ({ eid, value }));
  const next = d501CategorySchema.safeParse({ ...board, entries: falls ? entries.sort((a, b) => b.value - a.value) : entries });
  if (!next.success) return { why: `The board would not be playable: ${next.error.issues[0]!.message}` };
  if (finishWithin(board) && !finishWithin(next.data)) return { why: 'With the right numbers nobody could finish from 501 in a few darts' };
  return { board: next.data };
}

/** Pure: why the right numbers would give away another board, or be given away by one, though the old ones did not. */
export function givesAway(day: string, old: D501Category, next: D501Category, shown: readonly LedgerRow[]): string | null {
  const others = shown.filter((r) => !(r.side === 'daily' && r.day === day));
  const why = (category: D501Category) => {
    const item: Item = { category, day };
    return others.map((r) => conflict('daily', item, r)).find(Boolean) ?? sharedFinish('daily', item, others);
  };
  if (why(old) === null && why(next) !== null) return why(next);
  const before = new Set(keysOf(old));
  const added = keysOf(next).filter((k) => !before.has(k));
  const mine = (c: D501Category): LedgerRow => ({ side: 'daily', category_id: c.id, topic_key: c.topicKey, entry_keys: keysOf(c), day });
  for (const r of others.filter((o) => pairsComparable(o.topic_key, next.topicKey) && added.some((k) => o.entry_keys.includes(k)))) {
    const entries = r.entry_keys.map((k) => ({ eid: k.slice(0, k.lastIndexOf('=')), value: Number(k.slice(k.lastIndexOf('=') + 1)) }));
    const item: Item = { category: { ...next, id: r.category_id, topicKey: r.topic_key, entries }, day: r.day };
    const rest = others.filter((o) => o !== r);
    if (sharedFinish(r.side, item, [...rest, mine(next)]) && !sharedFinish(r.side, item, [...rest, mine(old)])) return `${r.category_id} could be finished with what the two boards share`;
  }
  return null;
}

const ledger = (tx: Db) => tx<LedgerRow[]>`SELECT side, category_id, topic_key, entry_keys, day::text AS day FROM darts501_ledger`;

export const DARTS: OwnGame = {
  label: 'Darts 501', table: 'darts501_days', column: 'category', lock: D501_CONTENT_LOCK, store: 'hurt.darts501', finds: 'darts',
  wrongNow: dartsWrongNow,
  async plan(db, day, now) {
    const [row] = await db<Array<{ number: number; version: string; content: object }>>`SELECT number, content_version::text AS version, category AS content FROM darts501_days WHERE day = ${day}::date`;
    if (!row) return { gone: true };
    const board = d501CategorySchema.safeParse(row.content).data;
    if (!board) return { person: 'The board can no longer be read' };
    const twice = (await twiceOn(db, [{ day, eids: board.entries.map((e) => e.eid) }])).get(day);
    if (twice) return { person: `${twice[0]}: which of the two numbers is right, a person has to say` };
    const said = (await saidOf(db, 'darts501', [{ day, version: row.version }], now)).get(day);
    if (said?.wrong.length && !said.fresh) return { waits: 'The football database last spoke of this board more than three days ago: it has to check it again first' };
    const right = corrected(board, said?.wrong ?? []);
    if ('why' in right) return { person: right.why };
    const come = said!.wrong.filter((f) => f.kind === 'missing').map((f) => f.eid);
    if (come.length > 0) {
      const [known] = await db<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM darts501_coverage c JOIN wordgame_players w ON w.release_id = ${board.release} AND w.pid = c.pid WHERE c.coverage_id = ${board.coverage} AND c.pid = ANY(${db.array(come)}::text[])`;
      if (known!.n < come.length) return { person: 'A footballer who is missing is not among those this board can take: it needs a new board' };
    }
    const away = givesAway(day, board, right.board, await ledger(db));
    if (away) return { person: `The right numbers would give answers away: ${away}` };
    const text = (c: D501Category) => `${c.title.en}: ${c.entries.length} footballers`;
    const plan: Plan = {
      id: `darts501-${now.toISOString().slice(0, 19)}-${randomBytes(3).toString('hex')}`, game: 'darts501', madeAt: now.toISOString(), rooms: '', left: [],
      days: [{
        day, before: { number: row.number, version: row.version, content: row.content, apart: null }, after: { day, number: row.number, contentVersion: versionOf(right.board), content: right.board }, state: 'good', word: said!.row,
        items: { before: [{ key: board.id, text: text(board) }], after: [{ key: board.id, text: text(right.board) }] },
      }],
    };
    return { plan };
  },
  // A word that has grown old meanwhile is none.
  async facts(db, d, held, now) {
    const said = (await saidOf(db, 'darts501', [{ day: d.day, version: d.before.version }], now, held)).get(d.day);
    return said?.fresh ? said.row : '';
  },
  // A room or a day loaded since could be given away by it.
  guard: async (tx, d) => (givesAway(d.day, d501CategorySchema.parse(d.before.content), d501CategorySchema.parse(d.after.content), await ledger(tx)) ? 'other boards were loaded since: plan it again' : null),
  // As the seed script does: every board ever stored is kept there, so what comes later gives none of them away.
  async stored(tx, _plan, d) {
    const board = d501CategorySchema.parse(d.after.content);
    await tx`
      INSERT INTO darts501_ledger (side, category_id, revision, topic_key, title_en, entry_keys, day)
      VALUES ('daily', ${board.id}, ${String(d.after.contentVersion)}, ${board.topicKey}, ${board.title.en}, ${tx.array(keysOf(board))}::text[], ${d.day}) ON CONFLICT (side, category_id, revision) DO NOTHING`;
  },
};

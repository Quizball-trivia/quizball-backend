import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { aproximadoItemSchema, type AproximadoItem } from '../room/room.types.js';
import { kickoffItem, poolItem, type ShelfItem } from './harness.game-shelves.js';
import { readWords } from './harness.quality.js';

// Closest Wins takes the number questions of Kick Off that also suit it. They were answered blind by two checkers and
// read by the judge of quality before, so nothing is written or checked again here: this only decides which of them
// make a good round of "the closest wins", and keeps the copies the same as their originals. One that is no longer
// right in Kick Off leaves here too, and with the switch off all of them leave. Questions a person loaded are never touched.

const TAG = 'kick-off';
/** Switched off by this code, so it may come back by it. One a person switched off stays off. */
const LEFT = 'left';
/** Below this most people type the exact number, and the closest wins nothing. */
const LEAST = 8;
/** Kinds of number nobody can come close to by thinking, or that are nobody's business: there is no "nearly" in a shirt number or a minute. */
const NOT_HERE = new Set(['shirt_number', 'goal_minute', 'age', 'transfer_age', 'birth_year']);

type Kind = AproximadoItem['kind'];
type Words = Record<string, string>;
export interface KickOffNumber { item_id: string; difficulty: string; payload: { kind?: string; prompt: Words; unit: Words; value: number; precision?: number; source?: string } }
export interface ClosestRow { item_id: string; difficulty: string; fingerprint: string; payload: AproximadoItem }

/** Pure: what kind of round a number question makes; null when it does not suit the game. */
export function closestKind({ kind = '', prompt, unit, value }: KickOffNumber['payload']): Kind | null {
  // One broken row must not stop the round for all of them.
  const asked = prompt?.en ?? '';
  if (!asked || !unit) return null;
  const measure = unit.en ?? '';
  if (NOT_HERE.has(kind) || /\b(shirt|squad|jersey) number\b|\b(which|what) minute\b|\bhow old\b|\b(which|what) age\b|\b(born|birth)\b/i.test(asked)) return null;
  if (value <= 0) return null;
  // The game says "Transfer fee" or "Market value" over it: what a stadium cost is neither.
  if (measure === '€M') return kind === 'peak_value' || /\bmarket value\b/i.test(asked) ? 'value' : /\btransfer window\b|\bspen[dt]\b/i.test(asked) ? null : kind === 'transfer_fee' || /\b(transfer(red)?|fee|join(ed)?|sign(ed)?)\b/i.test(asked) ? 'fee' : null;
  if (measure === 'cm') return 'height';
  if (value < LEAST) return null;
  if (measure === 'goals') return 'goals';
  // A stadium's matches are nobody's appearances.
  if (measure === 'matches') return kind.startsWith('stadium_') ? 'count' : 'apps';
  if (measure === 'points') return 'points';
  if (measure !== '') return null;
  // "In which year did a crowd of 90,000 come?" asks for a year; "how big was the crowd at the World Cup final?" does not.
  const asksYear = /\b(which|what) year\b|^when\b/i.test(asked)
    || (/\b(year|when|world cup|tournament|season|edition)\b/i.test(asked) && !/\bhow (many|much)\b|\b(attendance|crowd|capacity|spectators|people|fans)\b/i.test(asked));
  return asksYear && Number.isInteger(value) && value >= 1850 && value <= 2100 ? 'year' : 'count';
}

/** Pure: Kick Off's question as a round of Closest Wins. */
export function closestRow(q: KickOffNumber): ClosestRow | null {
  const kind = closestKind(q.payload);
  if (!kind) return null;
  const id = `cw-${q.item_id.replace(/^zs-/, '')}`;
  const parsed = aproximadoItemSchema.safeParse({
    id, kind, prompt: q.payload.prompt, unit: q.payload.unit, precision: q.payload.precision ?? 0, value: q.payload.value,
    // In a crowd of 80,000 nobody types the last three digits.
    exactWithin: q.payload.value >= 10_000 ? 500 : 0,
    source: { from: 'kick-off', item: q.item_id, checked: q.payload.source ?? '' },
  });
  // Rows without a unit carry empty words for it, which the schema of the loaded ones does not know.
  return parsed.success ? { item_id: id, difficulty: q.difficulty, fingerprint: `${TAG}:${q.item_id}`, payload: parsed.data } : null;
}

const names = (prompt: string): string[] => [...prompt.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}'’-]{2,}/gu)].filter((m) => m.index > 0).map((m) => m[0].toLowerCase());
/** The loaded questions call a crowd an attendance; one of Kick Off's is a count here. */
const sameKind = (kind: Kind): Kind => (kind === 'attendance' ? 'count' : kind);
/** Pure: whether a loaded question already asks this: the same number of the same kind, about the same names. */
export function asksTheSame(loaded: Pick<AproximadoItem, 'kind' | 'value' | 'prompt'>, q: Pick<AproximadoItem, 'kind' | 'value' | 'prompt'>): boolean {
  if (sameKind(loaded.kind) !== sameKind(q.kind) || loaded.value !== q.value) return false;
  const here = new Set(names(q.prompt.en));
  const about = names(loaded.prompt.en).filter((w) => w !== 'transfermarkt');
  return about.length > 0 && about.every((w) => here.has(w));
}

interface Original extends KickOffNumber { enabled: boolean; created_at: Date; title: string | null; lines: ShelfItem['lines'] | null; verdict: string | null; doubt: string | null; read_at: Date | null }
interface Marked { game: string; item_id: string; title: string; lines: ShelfItem['lines'] }
const asItem = (r: ClosestRow): ShelfItem => poolItem({ game: 'aproximado', item_id: r.item_id, difficulty: r.difficulty, enabled: true, payload: r.payload, tags: [TAG], created_at: new Date(), total: 1 }, null);

/**
 * Pure: what the judge and the team say of a question as it reads now. `good`: it may be asked here. `no`: it may not.
 * `unsaid`: nobody read these words and this number yet: it does not come in, and one that is in and has not changed stays.
 */
export function wordOn(q: Original, copy: ClosestRow, bad: readonly Marked[]): 'good' | 'no' | 'unsaid' {
  const [here, there] = [readWords(asItem(copy)), readWords(kickoffItem(q))];
  // Settling a mark says somebody dealt with it, not that these words are good: only other words or another number are.
  if (bad.some((m) => (m.game === 'aproximado' ? m.item_id === `aproximado:${copy.item_id}` && readWords(m) === here : m.item_id === q.item_id && readWords(m) === there))) return 'no';
  if (q.verdict === null || readWords({ title: q.title ?? '', lines: q.lines ?? [] }) !== there) return 'unsaid';
  return q.verdict === 'good' && q.doubt === '' ? 'good' : 'no';
}

/** What the last round here started from: the same again would change nothing. */
let last = '';
export interface Taken { added: number; changed: number; back: number; left: number; kept: number }

/** What Kick Off has for the game now. `read`: what the judge called good as it reads now, and since when. */
async function suiting(tx: typeof sql): Promise<{ rows: ClosestRow[]; read: Map<string, Date>; stays: Set<string>; live: Map<string, { item_id: string; difficulty: string; payload: AproximadoItem }> }> {
  // In a category players of every country can get, and in the game.
  const source = await tx<Original[]>`
    SELECT p.item_id, p.difficulty, p.payload, p.enabled, p.created_at, r.read_at, r.title, r.lines, r.verdict, r.doubt FROM room_pool p
      JOIN categories c ON c.id::text = p.payload -> 'category' ->> 'id' AND NOT c.market_only
      LEFT JOIN harness.quality_readings r ON r.game = 'zone-match' AND r.shelf = 'kickoff' AND r.item_id = p.item_id
     WHERE p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY['stat'] ORDER BY p.item_id`;
  const bad = await tx<Marked[]>`SELECT game, item_id, title, lines FROM harness.content_marks WHERE mark = 'bad' AND NOT (settled_at IS NOT NULL AND reasons = ARRAY['language']) AND (game = 'zone-match' OR (game = 'aproximado' AND item_id LIKE 'aproximado:cw-%'))`;
  // One a person switched off counts too: it must not come back in Kick Off's words.
  const loaded = await tx<Array<{ payload: AproximadoItem }>>`SELECT payload FROM room_pool WHERE game = 'aproximado' AND NOT tags @> ARRAY[${TAG}]`;
  const live = new Map((await tx<Array<{ item_id: string; difficulty: string; payload: AproximadoItem }>>`
    SELECT item_id, difficulty, payload FROM room_pool WHERE game = 'aproximado' AND enabled AND tags @> ARRAY[${TAG}]`).map((r) => [r.item_id, r]));
  const rows: ClosestRow[] = [];
  const read = new Map<string, Date>();
  const stays = new Set<string>();
  for (const q of source) {
    const row = closestRow(q);
    if (!row || loaded.some((l) => asksTheSame(l.payload, row.payload))) continue;
    const word = wordOn(q, row, bad);
    const now = live.get(row.item_id);
    // Nobody read it, but it says the same in English as the one that is in: its other languages and its level may still be put right.
    if (word !== 'good' && !(word === 'unsaid' && now && readWords(asItem({ ...row, ...now })) === readWords(asItem(row)))) continue;
    rows.push(row);
    stays.add(row.item_id);
    if (word === 'good') read.set(row.item_id, new Date(Math.max(q.created_at.getTime(), q.read_at!.getTime())));
  }
  return { rows, read, stays, live };
}

export const closestWins = {
  /** One round: what is new comes in, what changed is changed, what is no longer good in Kick Off leaves. */
  async sync(): Promise<Taken | null> {
    return sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      if (!(await alone(tx))) return null;
      const { rows, read, stays, live } = await suiting(tx);
      const leaving = [...live.keys()].filter((id) => !stays.has(id));
      const out: Taken = { added: 0, changed: 0, back: 0, left: 0, kept: live.size - leaving.length };
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        const done = await tx<Array<{ item_id: string; was: string }>>`
          WITH s AS (SELECT * FROM jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS s(item_id text, difficulty text, fingerprint text, payload jsonb)),
          had AS (SELECT p.item_id, p.enabled FROM room_pool p JOIN s USING (item_id) WHERE p.game = 'aproximado'),
          put AS (
            INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) SELECT 'aproximado', item_id, difficulty, fingerprint, payload, ARRAY[${TAG}] FROM s
            ON CONFLICT (game, item_id) DO UPDATE SET difficulty = excluded.difficulty, payload = excluded.payload, tags = excluded.tags, enabled = true, updated_at = now()
             WHERE (room_pool.enabled AND (room_pool.payload, room_pool.difficulty, room_pool.tags) IS DISTINCT FROM (excluded.payload, excluded.difficulty, excluded.tags)) OR (NOT room_pool.enabled AND room_pool.tags @> ARRAY[${LEFT}])
            RETURNING item_id)
          SELECT put.item_id, CASE WHEN had.item_id IS NULL THEN 'new' WHEN had.enabled THEN 'on' ELSE 'off' END AS was FROM put LEFT JOIN had USING (item_id)`;
        for (const d of done) out[d.was === 'new' ? 'added' : d.was === 'on' ? 'changed' : 'back'] += 1;
        await keepWord(tx, part.filter((r) => read.has(r.item_id) && done.some((d) => d.item_id === r.item_id)));
      }
      out.left = await takeOut(tx, leaving);
      return out;
    }) as Promise<Taken | null>;
  },

  /** Good questions that a round would take and none did yet, and since when. One that a person switched off does not wait. */
  async waiting(tx: typeof sql): Promise<{ n: number; oldest: Date | null }> {
    const { read, live } = await suiting(tx);
    const off = new Set((await tx<Array<{ item_id: string }>>`SELECT item_id FROM room_pool WHERE game = 'aproximado' AND NOT enabled AND NOT tags @> ARRAY[${LEFT}]`).map((r) => r.item_id));
    const since = [...read].filter(([id]) => !live.has(id) && !off.has(id)).map(([, at]) => at.getTime());
    return { n: since.length, oldest: since.length ? new Date(Math.min(...since)) : null };
  },

  /** With the switch off none of them is asked. They wait, and come back with the switch. */
  async allOut(): Promise<number> {
    return sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      if (!(await alone(tx))) return 0;
      const live = await tx<Array<{ item_id: string }>>`SELECT item_id FROM room_pool WHERE game = 'aproximado' AND enabled AND tags @> ARRAY[${TAG}]`;
      return takeOut(tx, live.map((r) => r.item_id));
    }) as Promise<number>;
  },

  /** The loop's round. It reads all the questions only when something it goes by has changed: here, in Kick Off, or in what was said of them. */
  async runDue(): Promise<Taken | null> {
    const [rules] = await sql<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'closest_wins.kick_off'), false) AS on`;
    if (!rules?.on) {
      last = '';
      const left = await closestWins.allOut();
      if (left > 0) logger.info({ left }, 'Closest Wins gave Kick Off’s number questions back');
      return null;
    }
    const now = await state();
    if (now === last) return null;
    const taken = await closestWins.sync();
    if (taken) last = now;
    if (taken && taken.added + taken.changed + taken.back + taken.left > 0) logger.info(taken, 'Closest Wins took Kick Off’s number questions');
    return taken;
  },
};

async function state(): Promise<string> {
  const [row] = await sql<Array<{ state: string }>>`
    SELECT concat_ws(' ',
      (SELECT sum(hashtext(concat(game, item_id, enabled, difficulty, tags::text, payload::text))::bigint) FROM room_pool WHERE game = 'aproximado' OR (game = 'zone_match' AND tags @> ARRAY['stat'])),
      (SELECT sum(hashtext(concat(item_id, title, lines::text, verdict, doubt))::bigint) FROM harness.quality_readings WHERE game = 'zone-match' AND shelf = 'kickoff'),
      (SELECT sum(hashtext(concat(id, mark, title, lines::text, reasons::text, settled_at IS NULL))::bigint) FROM harness.content_marks WHERE game IN ('zone-match', 'aproximado')),
      (SELECT sum(hashtext(concat(id, market_only))::bigint) FROM categories)) AS state`;
  return row!.state;
}

async function alone(tx: typeof sql): Promise<boolean> {
  const [lock] = await tx<Array<{ mine: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('harness_closest_wins')) AS mine`;
  return lock!.mine;
}

async function takeOut(tx: typeof sql, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  return (await tx`UPDATE room_pool SET enabled = false, tags = ARRAY[${TAG}, ${LEFT}], updated_at = now() WHERE game = 'aproximado' AND enabled AND tags @> ARRAY[${TAG}] AND item_id = ANY(${[...ids]}::text[])`).count;
}

/** What the judge said of the original stands at the copy too, so HQ shows it and nobody pays to read it twice. */
async function keepWord(tx: typeof sql, rows: readonly ClosestRow[]): Promise<void> {
  if (rows.length === 0) return;
  const said = rows.map((r) => {
    const item = asItem(r);
    return { from: `zs-${r.item_id.slice(3)}`, item_id: item.id, item_group: r.difficulty, title: item.title.trim().slice(0, 600), lines: item.lines, tags: item.tags, made_by: item.madeBy };
  });
  // A later word on the same question, read here, stands.
  await tx`
    INSERT INTO harness.quality_readings AS q (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, doubt, why, model, read_at)
    SELECT 'aproximado', 'room', s.item_id, s.item_group, s.title, s.lines, s.tags, s.made_by, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.model, r.read_at
      FROM jsonb_to_recordset(${tx.json(said as never)}::jsonb) AS s("from" text, item_id text, item_group text, title text, lines jsonb, tags text[], made_by text)
      JOIN harness.quality_readings r ON r.game = 'zone-match' AND r.shelf = 'kickoff' AND r.item_id = s."from"
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET item_group = excluded.item_group, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
      verdict = excluded.verdict, reasons = excluded.reasons, right_share = excluded.right_share, doubt = excluded.doubt, why = excluded.why, model = excluded.model, read_at = excluded.read_at, gone = false
     WHERE (q.title, q.lines) IS DISTINCT FROM (excluded.title, excluded.lines) OR q.read_at <= excluded.read_at`;
}

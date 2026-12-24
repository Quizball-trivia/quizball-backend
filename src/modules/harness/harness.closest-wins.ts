import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { aproximadoItemSchema, type AproximadoItem } from '../room/room.types.js';
import { poolItem } from './harness.game-shelves.js';

// Closest Wins takes the number questions of Kick Off that also suit it. They were answered blind by two checkers and
// read by the judge of quality before, so nothing is written or checked again here: this only decides which of them
// make a good round of "the closest wins", and keeps the copies the same as their originals. One that leaves Kick Off
// leaves here too. Off until its switch is on; questions a person loaded are never touched.

const TAG = 'kick-off';
/** Switched off by this code, so it may come back by it. One a person switched off stays off. */
const LEFT = 'left';
/** Below this most people type the exact number, and the closest wins nothing. */
const LEAST = 8;
/** Copies leave when their originals do. Many at once is a fault somewhere, not a decision: then nothing leaves. */
export const MOST_LEAVING = { share: 0.2, few: 20 } as const;
/** Kick Off's numbers change slowly, and every round reads all of them. */
const REST_MS = 6 * 3_600_000;

type Kind = AproximadoItem['kind'];
type Words = Record<string, string>;
export interface KickOffNumber { item_id: string; difficulty: string; payload: { kind?: string; prompt: Words; unit: Words; value: number; precision?: number; source?: string } }
export interface ClosestRow { item_id: string; difficulty: string; fingerprint: string; payload: AproximadoItem }

/** Pure: what kind of round a number question makes; null when it does not suit the game. */
export function closestKind({ kind = '', prompt, unit, value }: KickOffNumber['payload']): Kind | null {
  const asked = prompt.en ?? '';
  const measure = unit.en ?? '';
  // Numbers nobody can come close to by thinking: there is no "nearly" in a shirt number or a minute.
  if (kind === 'shirt_number' || kind === 'goal_minute' || /\b(shirt|squad|jersey) number\b|\b(which|what) minute\b|\bhow old\b/i.test(asked)) return null;
  if (measure === '€M') return kind === 'peak_value' || /\bvalue\b/i.test(asked) ? 'value' : 'fee';
  if (measure === 'cm') return 'height';
  if (value < LEAST) return null;
  if (measure === 'goals') return 'goals';
  // A stadium's matches are nobody's appearances.
  if (measure === 'matches') return kind.startsWith('stadium_') ? 'count' : 'apps';
  if (measure === 'points') return 'points';
  if (measure !== '') return null;
  return Number.isInteger(value) && value >= 1850 && value <= 2100 && !/\bhow (many|much)\b/i.test(asked) ? 'year' : 'count';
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
/** Pure: whether a loaded question already asks this: the same number of the same kind, about the same names. */
export function asksTheSame(loaded: Pick<AproximadoItem, 'kind' | 'value' | 'prompt'>, q: Pick<AproximadoItem, 'kind' | 'value' | 'prompt'>): boolean {
  if (loaded.kind !== q.kind || loaded.value !== q.value) return false;
  const here = new Set(names(q.prompt.en));
  const about = names(loaded.prompt.en).filter((w) => w !== 'transfermarkt');
  return about.length > 0 && about.every((w) => here.has(w));
}

let last = 0;
export interface Taken { added: number; changed: number; back: number; left: number; kept: number }

export const closestWins = {
  /** One round: what is new comes in, what changed is changed, what left Kick Off leaves. */
  async sync(): Promise<Taken | null> {
    return sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      const [lock] = await tx<Array<{ mine: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('harness_closest_wins')) AS mine`;
      if (!lock!.mine) return null;
      // Good as it stands now, nothing doubted, no "bad" of a person on it in either game, and not kept for one country.
      const source = await tx<KickOffNumber[]>`
        SELECT p.item_id, p.difficulty, p.payload FROM room_pool p
          JOIN harness.quality_readings r ON r.game = 'zone-match' AND r.shelf = 'kickoff' AND r.item_id = p.item_id
           AND r.verdict = 'good' AND r.doubt = '' AND r.title = left(btrim(p.payload -> 'prompt' ->> 'en'), 600)
         WHERE p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY['stat']
           AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'bad' AND m.settled_at IS NULL
             AND ((m.game = 'zone-match' AND m.item_id = p.item_id) OR (m.game = 'aproximado' AND m.item_id = 'aproximado:cw-' || substr(p.item_id, 4))))
           AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.id::text = p.payload -> 'category' ->> 'id' AND c.market_only)
         ORDER BY p.item_id`;
      const loaded = await tx<Array<{ payload: AproximadoItem }>>`SELECT payload FROM room_pool WHERE game = 'aproximado' AND enabled AND NOT tags @> ARRAY[${TAG}]`;
      const rows = source.flatMap((q) => closestRow(q) ?? []).filter((r) => !loaded.some((l) => asksTheSame(l.payload, r.payload)));
      const wanted = rows.map((r) => r.item_id);
      const [live] = await tx<Array<{ n: number; leaving: number }>>`
        SELECT count(*)::int AS n, count(*) FILTER (WHERE item_id <> ALL(${wanted}::text[]))::int AS leaving FROM room_pool WHERE game = 'aproximado' AND enabled AND tags @> ARRAY[${TAG}]`;
      const tooMany = live!.leaving > Math.max(MOST_LEAVING.few, live!.n * MOST_LEAVING.share);
      if (tooMany) logger.error({ live: live!.n, leaving: live!.leaving }, 'Closest Wins: too many of Kick Off’s questions gone at once, none taken out');
      const out: Taken = { added: 0, changed: 0, back: 0, left: 0, kept: live!.n - live!.leaving };
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        const done = await tx<Array<{ item_id: string; was: string }>>`
          WITH s AS (SELECT * FROM jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS s(item_id text, difficulty text, fingerprint text, payload jsonb)),
          had AS (SELECT p.item_id, p.enabled FROM room_pool p JOIN s USING (item_id) WHERE p.game = 'aproximado'),
          put AS (
            INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) SELECT 'aproximado', item_id, difficulty, fingerprint, payload, ARRAY[${TAG}] FROM s
            ON CONFLICT (game, item_id) DO UPDATE SET difficulty = excluded.difficulty, payload = excluded.payload, tags = excluded.tags, enabled = true, updated_at = now()
             WHERE (room_pool.enabled AND (room_pool.payload, room_pool.difficulty) IS DISTINCT FROM (excluded.payload, excluded.difficulty)) OR (NOT room_pool.enabled AND room_pool.tags @> ARRAY[${LEFT}])
            RETURNING item_id)
          SELECT put.item_id, CASE WHEN had.item_id IS NULL THEN 'new' WHEN had.enabled THEN 'on' ELSE 'off' END AS was FROM put LEFT JOIN had USING (item_id)`;
        for (const d of done) out[d.was === 'new' ? 'added' : d.was === 'on' ? 'changed' : 'back'] += 1;
        await keepWord(tx, part.filter((r) => done.some((d) => d.item_id === r.item_id)));
      }
      if (live!.leaving && !tooMany) {
        out.left = (await tx`UPDATE room_pool SET enabled = false, tags = ARRAY[${TAG}, ${LEFT}], updated_at = now() WHERE game = 'aproximado' AND enabled AND tags @> ARRAY[${TAG}] AND item_id <> ALL(${wanted}::text[])`).count;
      }
      return out;
    }) as Promise<Taken | null>;
  },

  /** The loop's round. */
  async runDue(now = Date.now()): Promise<Taken | null> {
    const [rules] = await sql<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'closest_wins.kick_off'), false) AS on`;
    if (!rules?.on) { last = 0; return null; }
    if (now - last < REST_MS) return null;
    const taken = await closestWins.sync();
    if (taken) last = now;
    if (taken && taken.added + taken.changed + taken.back + taken.left > 0) logger.info(taken, 'Closest Wins took Kick Off’s number questions');
    return taken;
  },
};

/** What the judge said of the original stands at the copy too, so HQ shows it and nobody pays to read it twice. */
async function keepWord(tx: typeof sql, rows: readonly ClosestRow[]): Promise<void> {
  if (rows.length === 0) return;
  const said = rows.map((r) => {
    const item = poolItem({ game: 'aproximado', item_id: r.item_id, difficulty: r.difficulty, enabled: true, payload: r.payload, tags: [TAG], created_at: new Date(), total: 1 }, null);
    return { from: `zs-${r.item_id.slice(3)}`, item_id: item.id, item_group: r.difficulty, title: item.title.trim().slice(0, 600), lines: item.lines, tags: item.tags, made_by: item.madeBy };
  });
  await tx`
    INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, doubt, why, model, read_at)
    SELECT 'aproximado', 'room', s.item_id, s.item_group, s.title, s.lines, s.tags, s.made_by, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.model, r.read_at
      FROM jsonb_to_recordset(${tx.json(said as never)}::jsonb) AS s("from" text, item_id text, item_group text, title text, lines jsonb, tags text[], made_by text)
      JOIN harness.quality_readings r ON r.game = 'zone-match' AND r.shelf = 'kickoff' AND r.item_id = s."from"
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET item_group = excluded.item_group, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
      verdict = excluded.verdict, reasons = excluded.reasons, right_share = excluded.right_share, doubt = excluded.doubt, why = excluded.why, model = excluded.model, read_at = excluded.read_at, gone = false`;
}

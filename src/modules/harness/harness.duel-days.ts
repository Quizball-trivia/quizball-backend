import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { parsePoolFile, type PoolRow } from '../duel/duel.seed.js';
import { DUEL_GAMES, type DuelGameId } from '../duel/duel.types.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import { releaseDay } from '../daily/daily.calendar.js';
import type { UltimoCategory } from '../ultimo/ultimo.match.js';
import { keysOf, sameKeys, type CategoryKeys } from '../ultimo/ultimo.seed.js';
import { LANGS, pacer } from './harness.days.facts.js';
import { SHELF_PAGE, SHELVES } from './harness.game-shelves.js';
import { readWords } from './harness.quality.js';

// Friend duels play the rounds of the daily games. A person loaded a small set of their own, so people who play often
// met the same rounds again, while a new daily round was made every day and asked once. Here the rounds of days played
// more than a month ago come in too: they were checked before their day, and only those the Quality Reader calls good
// are asked. What was said of a day's round stands for its copy; the others are read first (harness.quality.ts).

/** A round is asked in duels this long after its day, when nobody plays that day any more. */
const DAYS_AGO = 30;
/** Days brought in per game and round of the loop. */
const AT_ONCE = 10;

const DAYS: Readonly<Record<DuelGameId, { table: string; column: string; answers: boolean }>> = {
  pistas: { table: 'pistas_days', column: 'rounds', answers: false },
  buscaminas: { table: 'buscaminas_days', column: 'board', answers: true },
  minuto: { table: 'minuto_days', column: 'goals', answers: false },
  ultimo: { table: 'ultimo_days', column: 'categories', answers: false },
};

export type Held = 'language' | 'repeat';
export interface PastRound extends PoolRow { dayPart: string; held: Held | null }

/** Pure: a day's rounds as duels keep them, in the day's order. Rounds a day only numbers get a name of their own. */
export function roundsOfDay(game: DuelGameId, day: string, content: unknown, answers: unknown): unknown[] {
  const list = (game === 'buscaminas' ? (content as { rounds?: unknown })?.rounds : content) as unknown;
  if (!Array.isArray(list)) return [];
  if (game === 'minuto' || game === 'ultimo') return list;
  const right = (answers ?? {}) as Record<string, unknown>;
  return list.map((raw, i) => {
    const round = raw as { id?: string };
    return { ...round, id: `d${day.replaceAll('-', '')}-${i + 1}`, ...(game === 'buscaminas' ? { ok: right[round.id ?? ''] ?? [] } : {}) };
  });
}

/** Pure: whether every text of a round is there in all languages. A text is whatever has an English and a Spanish side. */
export function inEveryLanguage(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(inEveryLanguage);
  if (!value || typeof value !== 'object') return true;
  const o = value as Record<string, unknown>;
  if (typeof o.en === 'string' && typeof o.es === 'string') return LANGS.every((lang) => typeof o[lang] === 'string' && (o[lang] as string).trim() !== '');
  return Object.values(o).every(inEveryLanguage);
}

/** The rounds there are already. Two ask the same: the footballer (as samePlayer tells), the claim, the goal, or a list much like it. */
export class KnownRounds {
  private readonly keys = new Set<string>();
  private readonly names = new Set<string>();
  private readonly spellings = new Set<string>();
  private readonly lists: CategoryKeys[] = [];

  constructor(private readonly game: DuelGameId) {}

  private namesOf({ player }: PoolRow): [string[], string[]] {
    const norm = (values: readonly string[]) => values.map(normalizeAnswer).filter((v) => v.length > 2);
    const names = norm(player!.display);
    return [names, [...names, ...norm(player!.accepted)]];
  }

  has(row: PoolRow): boolean {
    if (this.game === 'pistas') {
      const [names, spellings] = this.namesOf(row);
      return names.some((n) => this.spellings.has(n)) || spellings.some((n) => this.names.has(n));
    }
    if (this.game === 'ultimo') {
      const keys = keysOf(row.payload as UltimoCategory);
      return this.lists.some((l) => sameKeys(keys, l));
    }
    return this.keys.has(this.game === 'buscaminas' ? row.keys[0]! : row.fingerprint);
  }

  add(row: PoolRow): void {
    if (this.game === 'pistas') {
      const [names, spellings] = this.namesOf(row);
      for (const n of names) this.names.add(n);
      for (const n of spellings) this.spellings.add(n);
    } else if (this.game === 'ultimo') this.lists.push(keysOf(row.payload as UltimoCategory));
    else this.keys.add(this.game === 'buscaminas' ? row.keys[0]! : row.fingerprint);
  }
}

const valid = (game: DuelGameId, item: unknown): PoolRow | null => {
  try {
    return parsePoolFile(game, { game, items: [item] })[0] ?? null;
  } catch {
    return null;
  }
};

/** What of these days may come in, each round with what holds it back, against what is there already. */
export async function pastRounds(game: DuelGameId, days: ReadonlyArray<{ day: string; content: unknown; answers: unknown }>, there: readonly PoolRow[]): Promise<PastRound[]> {
  const pace = pacer();
  const known = new KnownRounds(game);
  for (const row of there) {
    await pace();
    known.add(row);
  }
  const ids = new Set(there.map((r) => r.itemId));
  const out: PastRound[] = [];
  for (const { day, content, answers } of days) {
    for (const [i, raw] of roundsOfDay(game, day, content, answers).entries()) {
      await pace();
      const row = valid(game, raw);
      if (!row || ids.has(row.itemId)) continue;
      const twin = known.has(row);
      const held: Held | null = twin ? 'repeat' : inEveryLanguage(row.payload) ? null : 'language';
      ids.add(row.itemId);
      if (!twin) known.add(row);
      out.push({ ...row, dayPart: `${day}:${i}`, held });
    }
  }
  return out;
}

const id = (r: { game: string; item_id: string }) => `${r.game}:${r.item_id}`;
/** Days none of whose rounds could be read, on this server: not looked at again on every round. */
const empty = new Set<string>();

export interface Moved { added: number; asked: number; out: number }

export const duelDays = {
  /** The rounds of days that became old enough. They wait, switched off, until the reader has called them good. */
  async bringIn(today: string = releaseDay(new Date())): Promise<number> {
    let added = 0;
    for (const game of DUEL_GAMES) {
      const { table, column, answers } = DAYS[game];
      // Table and column come from the fixed list above.
      const days = await sql.unsafe<Array<{ day: string; content: unknown; answers: unknown }>>(
        `SELECT d.day::text AS day, d.${column} AS content, ${answers ? 'd.answers' : 'NULL::jsonb'} AS answers FROM public.${table} d
          WHERE d.day < $1::date - ${DAYS_AGO} AND NOT (d.day::text = ANY($2::text[]))
            AND NOT EXISTS (SELECT 1 FROM duel_pool p WHERE p.game = '${game}' AND split_part(p.day_part, ':', 1) = d.day::text)
          ORDER BY d.day DESC LIMIT ${AT_ONCE}`, [today, [...empty].filter((k) => k.startsWith(`${game}:`)).map((k) => k.slice(game.length + 1))]);
      if (days.length === 0) continue;
      const there = (await sql<Array<{ payload: unknown }>>`SELECT payload FROM duel_pool WHERE game = ${game} AND held IS DISTINCT FROM 'repeat'`)
        .flatMap((r) => valid(game, r.payload) ?? []);
      const rounds = await pastRounds(game, days, there);
      for (const { day } of days) if (!rounds.some((r) => r.dayPart.startsWith(`${day}:`))) empty.add(`${game}:${day}`);
      if (rounds.length === 0) continue;
      added += (await sql`
        INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, enabled, day_part, held)
        SELECT ${game}, s.item_id, s.difficulty, s.fingerprint, s.payload, false, s.day_part, s.held
          FROM jsonb_to_recordset(${sql.json(rounds.map((r) => ({ item_id: r.itemId, difficulty: r.difficulty, fingerprint: r.fingerprint, payload: r.payload, day_part: r.dayPart, held: r.held })) as never)}::jsonb)
            AS s(item_id text, difficulty text, fingerprint text, payload jsonb, day_part text, held text)
        ON CONFLICT (game, item_id) DO NOTHING`).count;
    }
    return added;
  },

  /** What the reader said of a round in its day stands for its copy here, as long as it reads the same. */
  async keepWord(): Promise<number> {
    const read = await sql<Array<{ game: string; item_id: string; title: string; lines: Array<{ text: string; mark: 'right' | 'wrong' | null }>; from: string }>>`
      SELECT p.game, p.item_id, r.title, r.lines, r.item_id AS "from" FROM duel_pool p
        JOIN harness.quality_readings r ON r.game = p.game AND r.shelf = 'days' AND r.item_id = p.day_part
       WHERE p.held IS NULL AND NOT EXISTS (SELECT 1 FROM harness.quality_readings q WHERE q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = p.game || ':' || p.item_id)
       ORDER BY p.game, p.item_id`;
    let kept = 0;
    for (let i = 0; i < read.length; i += SHELF_PAGE) {
      const part = read.slice(i, i + SHELF_PAGE);
      const now = new Map((await SHELVES.duel.items('duels', { page: 0, ids: part.map(id) })).items.map((x) => [x.id, x]));
      const same = part.filter((r) => now.has(id(r)) && readWords(now.get(id(r))!) === readWords(r));
      if (same.length === 0) continue;
      kept += (await sql`
        INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, doubt, why, model, read_at)
        SELECT 'duels', 'duel', s.item_id, s.item_group, r.title, r.lines, r.tags, r.made_by, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.model, r.read_at
          FROM jsonb_to_recordset(${sql.json(same.map((r) => ({ game: r.game, item_id: id(r), item_group: now.get(id(r))!.tags.at(-1) ?? '', from: r.from })) as never)}::jsonb) AS s(game text, item_id text, item_group text, "from" text)
          JOIN harness.quality_readings r ON r.game = s.game AND r.shelf = 'days' AND r.item_id = s."from"
        ON CONFLICT (game, shelf, item_id) DO NOTHING`).count;
    }
    return kept;
  },

  /**
   * Asked are the good ones: called good, with no doubt whether they are true, and called bad by nobody. A claim that a
   * day of Minesweeper asks again rests until that day is old too.
   */
  async settle(on: boolean, today: string = releaseDay(new Date())): Promise<Pick<Moved, 'asked' | 'out'>> {
    const moved = await sql<Array<{ enabled: boolean }>>`
      UPDATE duel_pool p SET enabled = w.ok, updated_at = now() FROM (
        SELECT d.game, d.item_id, ${on} AND d.held IS NULL AND coalesce(q.verdict = 'good' AND q.doubt = '', false)
            AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'bad' AND m.shelf = 'duel' AND m.game = d.game AND m.item_id = d.game || ':' || d.item_id)
            AND NOT (d.game = 'buscaminas' AND EXISTS (
              SELECT 1 FROM buscaminas_days b, jsonb_array_elements(b.board -> 'rounds') r
               WHERE b.day >= ${today}::date - ${DAYS_AGO}::int AND r -> 'prompt' ->> 'es' = d.payload -> 'prompt' ->> 'es')) AS ok
          FROM duel_pool d LEFT JOIN harness.quality_readings q ON q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = d.game || ':' || d.item_id
         WHERE d.day_part IS NOT NULL) w
       WHERE p.game = w.game AND p.item_id = w.item_id AND p.enabled <> w.ok
      RETURNING p.enabled`;
    return { asked: moved.filter((m) => m.enabled).length, out: moved.filter((m) => !m.enabled).length };
  },

  /** The loop's round. With the switch off none of them is asked, and none comes in. */
  async runDue(): Promise<Moved | null> {
    const [rules] = await sql<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'duels.past_days'), false) AS on`;
    const on = rules?.on ?? false;
    const added = on ? await duelDays.bringIn() : 0;
    if (on) await duelDays.keepWord();
    const moved = { added, ...(await duelDays.settle(on)) };
    if (moved.added + moved.asked + moved.out > 0) logger.info(moved, 'Friend duels took rounds of days played long ago');
    return moved;
  },

  /** Rounds that wait for the reader's word, the newest day first. */
  async unread(game: string, limit: number): Promise<string[]> {
    const rows = await sql<Array<{ id: string }>>`
      SELECT p.game || ':' || p.item_id AS id FROM duel_pool p
       WHERE p.game = ${game} AND p.day_part IS NOT NULL AND p.held IS NULL AND NOT p.enabled
         AND NOT EXISTS (SELECT 1 FROM harness.quality_readings q WHERE q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = p.game || ':' || p.item_id)
       ORDER BY p.day_part DESC LIMIT ${limit}`;
    return rows.map((r) => r.id);
  },
};

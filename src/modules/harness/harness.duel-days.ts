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
    const round = raw as { id?: string } | null;
    return { ...round, id: `d${day.replaceAll('-', '')}-${i + 1}`, ...(game === 'buscaminas' ? { ok: right[round?.id ?? ''] ?? [] } : {}) };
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

/** What tells one round from another; a whole round has it, and so has the light part of one the pool is asked for. */
export interface Asked { fingerprint: string; payload: unknown }
/** That light part, per game (SQL on duel_pool p). */
const LIGHT: Readonly<Record<DuelGameId, string>> = {
  pistas: `jsonb_build_object('answer', p.payload -> 'answer')`,
  buscaminas: `jsonb_build_object('prompt', jsonb_build_object('es', p.payload -> 'prompt' -> 'es'))`,
  minuto: `'{}'::jsonb`,
  ultimo: 'p.payload',
};

/** The rounds there are already. Two ask the same: the footballer (as samePlayer tells), the claim, the goal, or a list much like it. */
export class KnownRounds {
  private readonly keys = new Set<string>();
  private readonly names = new Set<string>();
  private readonly spellings = new Set<string>();
  private readonly lists: CategoryKeys[] = [];

  constructor(private readonly game: DuelGameId) {}

  private namesOf({ payload }: Asked): [string[], string[]] {
    const { answer } = payload as { answer: { display: Record<string, string>; accepted: string[] } };
    const norm = (values: readonly string[]) => values.map(normalizeAnswer).filter((v) => v.length > 2);
    const names = norm(Object.values(answer.display));
    return [names, [...names, ...norm(answer.accepted)]];
  }

  private keyOf({ payload, fingerprint }: Asked): string {
    return this.game === 'buscaminas' ? normalizeAnswer((payload as { prompt: { es: string } }).prompt.es) : fingerprint;
  }

  has(round: Asked): boolean {
    if (this.game === 'pistas') {
      const [names, spellings] = this.namesOf(round);
      return names.some((n) => this.spellings.has(n)) || spellings.some((n) => this.names.has(n));
    }
    if (this.game === 'ultimo') {
      const keys = keysOf(round.payload as UltimoCategory);
      return this.lists.some((l) => sameKeys(keys, l));
    }
    return this.keys.has(this.keyOf(round));
  }

  add(round: Asked): void {
    if (this.game === 'pistas') {
      const [names, spellings] = this.namesOf(round);
      for (const n of names) this.names.add(n);
      for (const n of spellings) this.spellings.add(n);
    } else if (this.game === 'ultimo') this.lists.push(keysOf(round.payload as UltimoCategory));
    else this.keys.add(this.keyOf(round));
  }
}

const valid = (game: DuelGameId, item: unknown): PoolRow | null => {
  try {
    return parsePoolFile(game, { game, items: [item] })[0] ?? null;
  } catch {
    return null;
  }
};

interface Day { day: string; content: unknown; answers: unknown }
/** A round duels have. `counts`: it is asked, or may be: one that waits for a language or was called weak keeps no other out. */
export interface There extends Asked { itemId: string; counts?: boolean }

/** What of these days may come in, each round with what holds it back, against what is there already. */
export async function pastRounds(game: DuelGameId, days: readonly Day[], there: readonly There[]): Promise<PastRound[]> {
  const pace = pacer();
  const known = new KnownRounds(game);
  for (const row of there) {
    await pace();
    if (row.counts ?? true) known.add(row);
  }
  const ids = new Set(there.map((r) => r.itemId));
  const out: PastRound[] = [];
  for (const { day, content, answers } of days) {
    for (const [i, raw] of roundsOfDay(game, day, content, answers).entries()) {
      await pace();
      const row = valid(game, raw);
      if (!row || ids.has(row.itemId)) continue;
      const held: Held | null = !inEveryLanguage(row.payload) ? 'language' : known.has(row) ? 'repeat' : null;
      ids.add(row.itemId);
      if (!held) known.add(row);
      out.push({ ...row, dayPart: `${day}:${i}`, held });
    }
  }
  return out;
}

const id = (r: { game: string; item_id: string }) => `${r.game}:${r.item_id}`;
/** Days none of whose rounds could be read, on this server: not looked at again on every round. */
const empty = new Set<string>();

/**
 * One game's rounds of days that became old enough, and again those of days corrected since. A day with a round that
 * lacks a language is looked at once a day: the languages are filled in there.
 */
async function bringInGame(game: DuelGameId, today: string): Promise<number> {
  const { table, column, answers } = DAYS[game];
  // Table, column and expressions come from the fixed lists above.
  const days = await sql.unsafe<Day[]>(`
    SELECT d.day::text AS day, d.${column} AS content, ${answers ? 'd.answers' : 'NULL::jsonb'} AS answers FROM public.${table} d
      LEFT JOIN (SELECT split_part(day_part, ':', 1) AS day, min(updated_at) AS taken, bool_or(held = 'language') AS lacks FROM duel_pool WHERE game = '${game}' AND day_part IS NOT NULL GROUP BY 1) p ON p.day = d.day::text
     WHERE d.day < $1::date - ${DAYS_AGO} AND NOT (d.day::text = ANY($2::text[]))
       AND (p.day IS NULL OR d.updated_at > p.taken OR (p.lacks AND p.taken < now() - interval '1 day'))
     ORDER BY d.day DESC LIMIT ${AT_ONCE}`, [today, [...empty].filter((k) => k.startsWith(`${game}:`)).map((k) => k.slice(game.length + 1))]);
  if (days.length === 0) return 0;
  const taken = days.map((d) => d.day);
  const there = await sql.unsafe<Array<There & { counts: boolean }>>(`
    SELECT p.item_id AS "itemId", p.fingerprint, ${LIGHT[game]} AS payload,
           p.held IS NULL AND NOT (p.day_part IS NOT NULL AND EXISTS (SELECT 1 FROM harness.quality_readings q WHERE q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = p.game || ':' || p.item_id AND q.verdict <> 'good')) AS counts
      FROM duel_pool p WHERE p.game = '${game}' AND (p.day_part IS NULL OR NOT (split_part(p.day_part, ':', 1) = ANY($1::text[])))`, [taken]);
  const rounds = await pastRounds(game, days, there);
  for (const day of taken) if (!rounds.some((r) => r.dayPart.startsWith(`${day}:`))) empty.add(`${game}:${day}`);
  const [done] = await sql<Array<{ added: number }>>`
    WITH s AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${sql.json(rounds.map((r) => ({ item_id: r.itemId, difficulty: r.difficulty, fingerprint: r.fingerprint, payload: r.payload, day_part: r.dayPart, held: r.held })) as never)}::jsonb)
        AS s(item_id text, difficulty text, fingerprint text, payload jsonb, day_part text, held text)
    ), had AS MATERIALIZED (
      SELECT p.item_id, p.payload IS DISTINCT FROM s.payload AS other, s.item_id IS NULL AS gone FROM duel_pool p LEFT JOIN s USING (item_id)
       WHERE p.game = ${game} AND split_part(p.day_part, ':', 1) = ANY(${taken}::text[])
    ), gone AS (
      DELETE FROM duel_pool p USING had WHERE p.game = ${game} AND p.item_id = had.item_id AND had.gone
    ), unsaid AS (
      -- What was said of a round was about its old words.
      DELETE FROM harness.quality_readings q USING had WHERE q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = ${game} || ':' || had.item_id AND had.other
    ), kept AS (
      INSERT INTO duel_pool AS p (game, item_id, difficulty, fingerprint, payload, enabled, day_part, held)
      SELECT ${game}, item_id, difficulty, fingerprint, payload, false, day_part, held FROM s
      ON CONFLICT (game, item_id) DO UPDATE SET difficulty = excluded.difficulty, fingerprint = excluded.fingerprint, payload = excluded.payload, day_part = excluded.day_part, held = excluded.held, updated_at = now()
        WHERE p.day_part IS NOT NULL
      RETURNING p.item_id
    ) SELECT count(*) FILTER (WHERE item_id NOT IN (SELECT item_id FROM had))::int AS added FROM kept`;
  return done!.added;
}

/** The rest goes on when one part fails: a round called bad must leave whatever else is wrong. */
async function orNone(what: string, work: Promise<number>): Promise<number> {
  try {
    return await work;
  } catch (err) {
    logger.warn({ err }, `Friend duels: ${what}`);
    return 0;
  }
}

export interface Moved { added: number; asked: number; out: number }

export const duelDays = {
  /** The rounds of days that became old enough. They wait, switched off, until the reader has called them good. */
  async bringIn(today: string = releaseDay(new Date())): Promise<number> {
    let added = 0;
    for (const game of DUEL_GAMES) added += await orNone(`no rounds of past days of ${game}`, bringInGame(game, today));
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
   * Asked are the good ones: called good, with no doubt whether they are true, and called bad by nobody, here or on their
   * day. A claim that a day of Minesweeper asks again rests until that day is old too. (updated_at stays: it says when a
   * round was taken from its day.)
   */
  async settle(on: boolean, today: string = releaseDay(new Date())): Promise<Pick<Moved, 'asked' | 'out'>> {
    const moved = await sql<Array<{ enabled: boolean }>>`
      UPDATE duel_pool p SET enabled = w.ok FROM (
        SELECT d.game, d.item_id, ${on} AND d.held IS NULL AND coalesce(q.verdict = 'good' AND q.doubt = '', false)
            AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'bad' AND m.game = d.game
              AND ((m.shelf = 'duel' AND m.item_id = d.game || ':' || d.item_id) OR (m.shelf = 'days' AND m.item_id = d.day_part)))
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
    if (on) await orNone('what was said of a day’s rounds was not taken over', duelDays.keepWord());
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

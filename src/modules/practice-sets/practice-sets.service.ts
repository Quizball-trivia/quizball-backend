import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { AppError, ErrorCode, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { canonical } from '../pistas/pistas.seed.js';
import { ROOM_LOCALES, type RoomLocale } from '../room/room.types.js';
import { PRACTICE_SET_GAMES, PRACTICE_SETS, practiceSetsFileSchema, type PracticeSetGame } from './practice-sets.schemas.js';

const FRESH_MS = 10 * 60_000;
/** That there is none is asked again soon: a seed follows the first start. */
const NONE_MS = 5_000;
export interface PracticeSet { game: PracticeSetGame; locale: string; version: string; set: unknown }
interface Kept { at: number; row: PracticeSet | null }

/** A few small rows that change a few times a year: every server keeps what it has read, and goes on with it when the database does not answer. */
export function createPracticeSets(read: (game: PracticeSetGame, locale: RoomLocale) => Promise<PracticeSet | null>, now: () => number = Date.now) {
  const kept = new Map<string, Kept>();
  const reading = new Map<string, Promise<PracticeSet | null>>();
  return async function setOf(game: PracticeSetGame, locale: RoomLocale): Promise<PracticeSet> {
    const key = `${game}:${locale}`;
    const had = kept.get(key);
    let row = had?.row ?? null;
    if (!had || now() - had.at > (had.row ? FRESH_MS : NONE_MS)) {
      let look = reading.get(key);
      if (!look) reading.set(key, look = read(game, locale).finally(() => reading.delete(key)));
      try {
        row = await look;
        kept.set(key, { at: now(), row });
      } catch (error) {
        logger.warn({ err: error, game, locale }, 'A practice set could not be read');
        if (!had?.row) throw new AppError('The practice questions could not be read', 503, ErrorCode.EXTERNAL_SERVICE_ERROR);
      }
    }
    if (!row) throw new NotFoundError('There is no practice set for this game');
    return row;
  };
}

export const practiceSetOf = createPracticeSets(async (game, locale) => {
  const [row] = await sql<Array<{ locale: string; version: string; content: unknown }>>`
    SELECT locale, version, content FROM practice_sets WHERE game = ${game} AND locale = ANY(${[locale, 'en']}::text[]) ORDER BY locale = ${locale} DESC LIMIT 1`;
  return row ? { game, locale: row.locale, version: row.version, set: row.content } : null;
});

export interface SetRow { game: PracticeSetGame; locale: RoomLocale; version: string; content: object }
/** Pure: the rows of a private file, or why it is refused. Says where something is wrong, never what stands there. */
export function practiceSetRows(raw: unknown): SetRow[] {
  const file = practiceSetsFileSchema.parse(raw);
  const rows: SetRow[] = [];
  for (const [game, languages] of Object.entries(file)) {
    const schema = PRACTICE_SETS[game as PracticeSetGame];
    if (!schema) throw new Error(`${game}: no practice round has this name`);
    if (!languages.en) throw new Error(`${game}: English is missing, which everybody without a set of their own gets`);
    for (const [locale, content] of Object.entries(languages)) {
      if (!(ROOM_LOCALES as readonly string[]).includes(locale)) throw new Error(`${game}: ${locale} is no language of ours`);
      const read = schema.safeParse(content);
      if (!read.success) throw new Error(`${game} ${locale}: ${read.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} (${i.code})`).join(', ')}`);
      rows.push({ game: game as PracticeSetGame, locale: locale as RoomLocale, content: read.data, version: createHash('sha256').update(canonical(read.data)).digest('hex').slice(0, 12) });
    }
  }
  const missing = PRACTICE_SET_GAMES.filter((g) => !file[g]);
  if (missing.length) throw new Error(`not in the file: ${missing.join(', ')}`);
  return rows;
}

/** Stores them in one go. A language that is not in the file any more goes. Returns how many changed. */
export async function storePracticeSets(db: Sql, rows: readonly SetRow[]): Promise<{ changed: number; gone: number }> {
  return await db.begin(async (t) => {
    const tx = t as unknown as Sql;
    await tx`SET LOCAL lock_timeout = '5s'`;
    // One file after the other: rows that are not there yet cannot be locked.
    await tx`SELECT pg_advisory_xact_lock(hashtext('practice_sets'))`;
    const had = new Map((await tx<Array<{ key: string; version: string }>>`SELECT game || ':' || locale AS key, version FROM practice_sets FOR UPDATE`).map((r) => [r.key, r.version]));
    const change = rows.filter((r) => had.get(`${r.game}:${r.locale}`) !== r.version);
    const keys = new Set(rows.map((r) => `${r.game}:${r.locale}`));
    const gone = [...had.keys()].filter((k) => !keys.has(k));
    for (const r of change) await tx`
      INSERT INTO practice_sets (game, locale, version, content) VALUES (${r.game}, ${r.locale}, ${r.version}, ${tx.json(r.content as never)})
      ON CONFLICT (game, locale) DO UPDATE SET version = EXCLUDED.version, content = EXCLUDED.content, updated_at = now()`;
    if (gone.length) await tx`DELETE FROM practice_sets WHERE game || ':' || locale = ANY(${gone}::text[])`;
    return { changed: change.length, gone: gone.length };
  }) as { changed: number; gone: number };
}

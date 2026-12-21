import { randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';

/**
 * Which footballers people think of: how often players name each one on this game's boards. In real matches a cell whose
 * footballers are named often is answered right far more than one whose footballers are not, so a rated bot knows the
 * first kind and struggles with the second, and answers with the names people answer with.
 *
 * Read from a sample of real claims, once a day per replica; until it is there (or where too few games were played) the
 * bots play as if every cell were ordinary.
 */
const SAMPLE = 30_000;
const ENOUGH = 2_000;
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

export interface GridFame {
  /** Share of all named footballers that this one is; 0 for one nobody named. */
  share(footballPlayerId: string): number;
}

export function gridFameOf(rows: ReadonlyArray<{ id: string; named: number }>): GridFame | null {
  const total = rows.reduce((sum, r) => sum + r.named, 0);
  if (total < ENOUGH) return null;
  const shares = new Map(rows.map((r) => [r.id, r.named / total]));
  return { share: (id) => shares.get(id) ?? 0 };
}

let fame: GridFame | null = null;
let nextAt = 0;
let loading: Promise<void> | null = null;

async function load(): Promise<void> {
  // Ids are random: a run of them from a random place is a random sample, read through the primary key.
  const from = randomUUID().replace(/^./, () => '01234567'[Math.floor(Math.random() * 8)]);
  const rows = await sql<Array<{ id: string; named: number }>>`
    SELECT s.football_player_id AS id, count(*)::int AS named
    FROM (SELECT football_player_id, claimant_user_id FROM football_grid_claims WHERE id > ${from} ORDER BY id LIMIT ${SAMPLE}) s
    JOIN users u ON u.id = s.claimant_user_id AND NOT u.is_ai
    GROUP BY 1`;
  fame = gridFameOf(rows) ?? fame;
}

/** What is known now (a refresh runs in the background, never in a bot's turn). */
export function gridFame(nowMs = Date.now()): GridFame | null {
  if (nowMs >= nextAt && !loading) {
    nextAt = nowMs + REFRESH_MS;
    loading = load()
      .catch((error) => { nextAt = nowMs + RETRY_MS; logger.warn({ err: error }, 'Football Grid bot fame unavailable'); })
      .finally(() => { loading = null; });
  }
  return fame;
}

/** The share an ordinary cell's footballers have together. */
const ORDINARY_CELL = 0.03;
/** How much easier (or harder) than an ordinary cell this one is, on the log-odds scale, from who can still be named in it. */
export function cellEase(known: GridFame, unusedPlayerIds: readonly string[]): number {
  const share = unusedPlayerIds.reduce((sum, id) => sum + known.share(id), 0);
  return Math.max(-1.6, Math.min(0.9, 0.5 * Math.log((share + 0.0005) / ORDINARY_CELL)));
}

/** The footballer it names: as people do, the well-known ones mostly; `unit` (0..1) is its draw. Stronger players reach a little further. */
export function nameFootballer(known: GridFame, unusedPlayerIds: readonly string[], strength: number, unit: number): string | null {
  const weights = unusedPlayerIds.map((id) => known.share(id) ** (1.25 - 0.5 * strength));
  let roll = unit * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < weights.length; i += 1) {
    if (weights[i] <= 0) continue;
    roll -= weights[i];
    if (roll <= 0) return unusedPlayerIds[i];
  }
  return null;
}

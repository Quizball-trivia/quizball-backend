import { config } from '../../core/config.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { georgiaToday } from './analytics-board.days.js';
import { internalEmails, readOnly } from './analytics-board.db.js';
import { personsRepo, type PersonsQuery, type PersonsPage } from './analytics-board.persons.js';
import { personRepo, type PersonDetail, type PersonEvent, type PersonEventsQuery, type PersonParams } from './analytics-board.person.js';
import type { TileDef, TileResult, TileRow } from './analytics-board.types.js';
import { activeUsersTiles } from './tiles/active-users.js';
import { eventsMiscTiles } from './tiles/events-misc.js';
import { extraDbTiles } from './tiles/extra-db.js';
import { freecrocoTiles } from './tiles/freecroco.js';
import { journeysTiles } from './tiles/journeys.js';
import { matchesTiles } from './tiles/matches.js';
import { monitoringTiles } from './tiles/monitoring.js';
import { playersTiles } from './tiles/players.js';
import { seoTiles } from './tiles/seo.js';
import { tableDerbyTiles } from './tiles/table-derby.js';

const TILES = new Map<string, TileDef>([...activeUsersTiles, ...freecrocoTiles, ...journeysTiles, ...matchesTiles, ...playersTiles, ...monitoringTiles, ...eventsMiscTiles, ...extraDbTiles, ...tableDerbyTiles, ...seoTiles].map((t) => [t.id, t]));

const CACHE_MS = 5 * 60_000;
// pending: a Refresh joins a computation already running for the tile instead of queueing another.
const cache = new Map<string, { at: number; day: string; value: Promise<TileResult>; pending: boolean }>();

let warnedNoInternal = false;

async function compute(def: TileDef): Promise<TileResult> {
  const internal = internalEmails();
  if (internal.length === 0 && config.NODE_ENV !== 'local' && !warnedNoInternal) {
    warnedNoInternal = true;
    logger.warn('ANALYTICS_INTERNAL_EMAILS is not set: team accounts on personal emails are counted as players');
  }
  let read: { rows: TileRow[]; uncounted: number };
  try {
    read = await readOnly(async (tx) => {
    const r = [...(await def.run(tx, { internal }))];
    if (!def.from) return { rows: r, uncounted: 0 };
    // Past days the audience worker has not finalised (never refreshed, or reopened for a recount) can read low;
    // today is always partial and refreshed every 10 minutes, so it is not flagged.
    const today = georgiaToday();
    const [c] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM generate_series(${def.from()}::date, ${today}::date - 1, interval '1 day') d
       WHERE NOT EXISTS (SELECT 1 FROM audience.refresh_state s WHERE s.day = d::date AND s.complete)`;
    return { rows: r, uncounted: c?.n ?? 0 };
  });
  } catch (error) {
    // A table a release has not created yet (analytics.events before its migration) must read as "no data", not 500.
    if ((error as { code?: string })?.code !== '42P01') throw error;
    read = { rows: [], uncounted: 0 };
  }
  const { rows, uncounted } = read;
  const notes = [def.note, uncounted > 0 ? `${uncounted} past day(s) in this range are still being counted and may read low.` : null];
  return {
    id: def.id,
    columns: rows[0] ? Object.keys(rows[0]) : [],
    rows,
    note: notes.filter(Boolean).join(' ') || null,
    computedAt: new Date().toISOString(),
  };
}

export const analyticsBoardService = {
  tileIds(): string[] {
    return [...TILES.keys()];
  },

  /** One tile's rows; cached for five minutes per tile so a dashboard full of admins doesn't re-run every query. */
  async tile(id: string, fresh = false): Promise<TileResult> {
    const def = TILES.get(id);
    if (!def) throw new AppError('Tile not available yet', 404, ErrorCode.NOT_FOUND, { reason: 'not_ported' });
    const hit = cache.get(id);
    // A result from before Georgia midnight answers "today" for the wrong day.
    const day = georgiaToday();
    if (hit && hit.day === day && (hit.pending || (!fresh && Date.now() - hit.at < CACHE_MS))) return hit.value;
    const value = compute(def);
    const entry = { at: Date.now(), day, value, pending: true };
    cache.set(id, entry);
    // Settle only this entry: a calculation from before midnight must not clear the one that replaced it.
    value.then(() => { entry.pending = false; }, () => { if (cache.get(id) === entry) cache.delete(id); });
    return value;
  },

  persons(q: PersonsQuery): Promise<PersonsPage> {
    return readOnly((tx) => personsRepo.list(tx, q, { internal: internalEmails() }));
  },

  async person(p: PersonParams): Promise<PersonDetail> {
    // One snapshot: identity, browser ownership, totals and latest-device rows must describe the same moment.
    const found = await readOnly((tx) => personRepo.detail(tx, p), { snapshot: true });
    if (!found) throw new AppError('Person not found', 404, ErrorCode.NOT_FOUND);
    return found;
  },

  async personEvents(
    p: PersonParams, q: PersonEventsQuery,
  ): Promise<{ events: PersonEvent[]; nextBefore: string | null; tracked: boolean }> {
    const page = await readOnly((tx) => personRepo.events(tx, p, q), { snapshot: true });
    if (!page) throw new AppError('Person not found', 404, ErrorCode.NOT_FOUND);
    return page;
  },
};

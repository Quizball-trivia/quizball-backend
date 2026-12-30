import { inSlices } from '../../core/index-build.js';
import { contentFreshness, type ContentFreshness } from '../../core/content-freshness.js';

export interface ContentSource<Row> {
  /** Changes whenever the days table changes (a seed); cheap enough to ask every few seconds. */
  fingerprint(): Promise<string>;
  load(): Promise<Row[]>;
}

export interface ContentLog {
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface ContentStore<Day> {
  /** Days in serving form; re-read from the database only when its fingerprint changes. */
  get(): Promise<ReadonlyMap<string, Day>>;
  /** The next get() re-checks the database instead of waiting out the refresh interval. */
  invalidate(): void;
}

/**
 * A daily game's days, cached per replica and re-read only when the table's fingerprint changes. A malformed
 * row is logged and not served; a failed re-check keeps serving what was loaded.
 */
export function createDailyContentStore<Row extends { day: string }, Day>(
  source: ContentSource<Row>,
  index: (row: Row) => Day | null,
  opts: { refreshMs: number; now: () => number; log: ContentLog; label: string; freshness?: ContentFreshness },
): ContentStore<Day> {
  let cached: { fingerprint: string; index: ReadonlyMap<string, Day>; checkedAt: number } | null = null;
  let inflight: Promise<ReadonlyMap<string, Day>> | null = null;
  /** Counts invalidate(): one that comes while the days are being read must not be lost when they arrive. */
  let asked = 0;
  const freshness = opts.freshness ?? contentFreshness;

  async function refresh(): Promise<ReadonlyMap<string, Day>> {
    const askedBefore = asked;
    const fingerprint = await source.fingerprint();
    if (cached && cached.fingerprint === fingerprint) {
      cached.checkedAt = opts.now();
      return cached.index;
    }
    const days = new Map<string, Day>();
    await inSlices(await source.load(), (row) => {
      const day = index(row);
      if (day) days.set(row.day, day);
      else opts.log.error({ day: row.day }, `${opts.label} day has malformed content; it is not served`);
    });
    cached = { fingerprint, index: days, checkedAt: asked === askedBefore ? opts.now() : Number.NEGATIVE_INFINITY };
    return days;
  }

  async function tracked(): Promise<ReadonlyMap<string, Day>> {
    freshness.started(opts.label);
    try {
      const days = await refresh();
      freshness.succeeded(opts.label);
      return days;
    } catch (error) {
      freshness.failed(opts.label);
      throw error;
    }
  }

  return {
    async get() {
      if (cached && opts.now() - cached.checkedAt < opts.refreshMs) return cached.index;
      inflight ??= tracked().finally(() => { inflight = null; });
      try {
        return await inflight;
      } catch (error) {
        if (!cached) throw error;
        opts.log.warn({ err: error }, `${opts.label} content refresh failed; serving the previous copy`);
        cached.checkedAt = opts.now();
        return cached.index;
      }
    },
    invalidate() {
      asked += 1;
      if (cached) cached.checkedAt = Number.NEGATIVE_INFINITY;
    },
  };
}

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
  let cached: { fingerprint: string; index: ReadonlyMap<string, Day>; checkedAt: number; asked: number } | null = null;
  let inflight: { asked: number; days: Promise<ReadonlyMap<string, Day>> } | null = null;
  /** Counts invalidate(): what was asked before the last one may be out of date, however late it arrives. */
  let asked = 0;
  const freshness = opts.freshness ?? contentFreshness;
  /** The moment to remember for a check begun at `began`: none when the days were declared old since. */
  const checked = (began: number): number => (began === asked ? opts.now() : Number.NEGATIVE_INFINITY);

  async function refresh(began: number): Promise<ReadonlyMap<string, Day>> {
    const fingerprint = await source.fingerprint();
    if (cached && cached.fingerprint === fingerprint) {
      cached.checkedAt = Math.max(cached.checkedAt, checked(began));
      return cached.index;
    }
    const days = new Map<string, Day>();
    await inSlices(await source.load(), (row) => {
      const day = index(row);
      if (day) days.set(row.day, day);
      else opts.log.error({ day: row.day }, `${opts.label} day has malformed content; it is not served`);
    });
    // One begun earlier never replaces what a later one read.
    if (!cached || began >= cached.asked) cached = { fingerprint, index: days, checkedAt: checked(began), asked: began };
    return cached.index;
  }

  async function tracked(began: number): Promise<ReadonlyMap<string, Day>> {
    freshness.started(opts.label);
    try {
      const days = await refresh(began);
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
      const began = asked;
      if (inflight?.asked !== began) {
        const mine = { asked: began, days: tracked(began).finally(() => { if (inflight === mine) inflight = null; }) };
        inflight = mine;
      }
      try {
        return await inflight!.days;
      } catch (error) {
        if (!cached) throw error;
        opts.log.warn({ err: error }, `${opts.label} content refresh failed; serving the previous copy`);
        cached.checkedAt = Math.max(cached.checkedAt, checked(began));
        return cached.index;
      }
    },
    invalidate() {
      asked += 1;
      if (cached) cached.checkedAt = Number.NEGATIVE_INFINITY;
    },
  };
}

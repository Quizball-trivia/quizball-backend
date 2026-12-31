import { logger } from '../../core/logger.js';

// What stands still is told from many reads, and each stands alone: one that is too slow or fails takes nothing else with
// it. Its last good answer of the same day is used and marked with its time; without one it is unknown, and said by name.

/** A part that could not be read now. `at`: when the answer used instead was counted; null: nothing is known of it. */
export interface NotRead { key: string; name: string; at: string | null }

/** An older answer says too little of now. */
const KEEP_MS = 6 * 3_600_000;
/** With less time left than this a read is not begun. */
const LEAST_MS = 500;

export interface PartRules<T> {
  /** Not read again while it is younger than this. */
  freshMs?: number;
  /** When it was really counted, for an answer that comes out of a cache. */
  countedAt?: (value: T) => number;
}

/** Not waited for any longer. The database ends the read itself (its own time limit); what still comes counts for nothing. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`Not read within ${ms} ms`)), ms); })]);
  } finally { clearTimeout(timer); }
}

export function partsKeeper({ eachMs, allMs, now = () => Date.now() }: { eachMs: number; allMs: number; now?: () => number }) {
  const kept = new Map<string, { day: string; at: number; value: unknown }>();
  let generation = 0;
  return {
    /** One look at the page: all its reads together take no longer than `allMs`, each at most `eachMs`. */
    look(day: string) {
      const until = now() + allMs;
      const gen = generation;
      const notRead: NotRead[] = [];
      return {
        notRead,
        /** `run` gets the time it has, for the limit of its queries. Undefined: nobody knows. */
        async read<T>(key: string, name: string, run: (ms: number) => Promise<T>, { freshMs = 0, countedAt }: PartRules<T> = {}): Promise<{ value: T; at: Date } | undefined> {
          const had = kept.get(key);
          const last = had?.day === day ? had : undefined;
          if (last && now() - last.at < freshMs) return { value: last.value as T, at: new Date(last.at) };
          const at = now();
          try {
            const ms = Math.min(eachMs, until - at);
            if (ms < LEAST_MS) throw new Error('No time was left to read it');
            const value = await within(ms, run(ms));
            const counted = countedAt?.(value) ?? at;
            if (gen === generation) kept.set(key, { day, at: counted, value });
            return { value, at: new Date(counted) };
          } catch (err) {
            const usable = last && at - last.at < KEEP_MS ? last : undefined;
            logger.warn({ err, part: key, instead: usable ? new Date(usable.at).toISOString() : null }, 'A part of what stands still could not be read');
            notRead.push({ key, name, at: usable ? new Date(usable.at).toISOString() : null });
            return usable && { value: usable.value as T, at: new Date(usable.at) };
          }
        },
      };
    },
    clear(): void { generation += 1; kept.clear(); },
  };
}

import { logger } from '../../core/logger.js';

// What stands still is told from many reads, and each stands alone: one that is too slow or fails takes nothing else with
// it. Its last good answer of the same day is used and marked with its time; without one it is unknown, and said by name.

/** A part that could not be read. `at`: when the answer used instead was read; null: nothing is known of it. `core`: alarms rest on it, so without it their silence means nothing. */
export interface NotRead { key: string; name: string; at: string | null; core: boolean }

/** An older answer says too little of now. */
const KEEP_MS = 6 * 3_600_000;
/** With less time left than this a read is not begun. */
const LEAST_MS = 500;

export interface PartRules {
  /** Not read again while it is younger than this. */
  freshMs?: number;
  /** False: nothing but its own line rests on it. */
  core?: boolean;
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
        /** `run` gets the time it may take and has to keep to it. Undefined: nobody knows. */
        async read<T>(key: string, name: string, run: (ms: number) => Promise<T>, { freshMs = 0, core = true }: PartRules = {}): Promise<{ value: T; at: Date } | undefined> {
          const had = kept.get(key);
          const last = had?.day === day ? had : undefined;
          if (last && now() - last.at < freshMs) return { value: last.value as T, at: new Date(last.at) };
          const at = now();
          try {
            const ms = Math.min(eachMs, until - at);
            if (ms < LEAST_MS) throw new Error('No time was left to read it');
            const value = await run(ms);
            if (gen === generation) kept.set(key, { day, at, value });
            return { value, at: new Date(at) };
          } catch (err) {
            const usable = last && at - last.at < KEEP_MS ? last : undefined;
            logger.warn({ err, part: key, instead: usable ? new Date(usable.at).toISOString() : null }, 'A part of what stands still could not be read');
            notRead.push({ key, name, at: usable ? new Date(usable.at).toISOString() : null, core });
            return usable && { value: usable.value as T, at: new Date(usable.at) };
          }
        },
      };
    },
    clear(): void { generation += 1; kept.clear(); },
  };
}

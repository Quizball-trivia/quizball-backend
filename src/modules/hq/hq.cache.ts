// Per-replica TTL cache with single-flight: concurrent callers for the same key
// share one computation, and a value is reused until it is `ttlMs` old. Only
// successful results are cached, and of those only the ones `keep` accepts. For dashboard aggregates that change slowly
// and are polled by several open tabs.
export function ttlCache<K, V>(ttlMs: number, now: () => number = () => Date.now(), keep: (value: V) => boolean = () => true) {
  const values = new Map<K, { at: number; value: V }>();
  const inflight = new Map<K, Promise<V>>();
  // Bumped by clear(): a computation started before it never repopulates the cache.
  let generation = 0;
  return {
    get(key: K, compute: () => Promise<V>): Promise<V> {
      const hit = values.get(key);
      if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.value);
      const running = inflight.get(key);
      if (running) return running;
      const gen = generation;
      const p: Promise<V> = compute()
        .then((value) => {
          if (gen === generation && keep(value)) {
            values.set(key, { at: now(), value });
            if (values.size > 200) values.delete(values.keys().next().value as K);
          }
          return value;
        })
        .finally(() => {
          if (inflight.get(key) === p) inflight.delete(key);
        });
      inflight.set(key, p);
      return p;
    },
    clear(): void {
      generation++;
      values.clear();
      inflight.clear();
    },
  };
}

/**
 * One value read again when it is `freshMs` old. A read that fails is not tried again for `restMs`, and meanwhile the
 * last good answer is given, marked `old`; without one the error is thrown. `freshMs` can depend on the answer.
 */
export function steadyCache<V>(freshMs: number | ((value: V) => number), restMs: number, now: () => number = () => Date.now()) {
  let kept: { at: number; value: V } | null = null;
  let failed: { at: number; error: unknown } | null = null;
  let inflight: Promise<{ at: number; value: V; old: boolean }> | null = null;
  let generation = 0;
  const instead = (error: unknown) => { if (kept) return { ...kept, old: true }; throw error; };
  return {
    async get(compute: () => Promise<V>): Promise<{ at: number; value: V; old: boolean }> {
      if (kept && now() - kept.at < (typeof freshMs === 'number' ? freshMs : freshMs(kept.value))) return { ...kept, old: false };
      if (inflight) return inflight;
      if (failed && now() - failed.at < restMs) return instead(failed.error);
      const gen = generation;
      const p = compute().then((value) => {
        const read = { at: now(), value };
        if (gen === generation) { kept = read; failed = null; }
        return { ...read, old: false };
      }, (error: unknown) => {
        if (gen === generation) failed = { at: now(), error };
        return instead(error);
      }).finally(() => { if (inflight === p) inflight = null; });
      inflight = p;
      return p;
    },
    clear(): void {
      generation++;
      kept = null;
      failed = null;
      inflight = null;
    },
  };
}

const RETRY_AFTER_MS = 30_000;

/** Where a snapshot survives a restart. Both may fail: the page is then computed as if nothing was kept. */
export interface SnapshotStore { read(key: string): Promise<string | null>; write(key: string, value: string): Promise<unknown> }

/**
 * For pages that must open at once: the last known answer is served immediately, however old, and a newer one is
 * computed behind it once it is `freshMs` old. Nothing runs while nobody looks. The value's own `at` tells its age, so
 * a page that got an old one asks again a moment later. Only the very first call of all waits.
 * After a failed try the next one waits half a minute: a database in trouble must not get the same reads again at once.
 */
export function snapshotCache<V extends { at: string }>(name: string, freshMs: number, store: () => SnapshotStore | null, now: () => number = Date.now) {
  const values = new Map<string, V>();
  const inflight = new Map<string, Promise<V>>();
  const failed = new Map<string, { at: number; error: unknown }>();
  let generation = 0;
  const place = (key: string) => `hq:snapshot:${name}:${key}`;
  const refresh = (key: string, compute: () => Promise<V>): Promise<V> => {
    const running = inflight.get(key);
    if (running) return running;
    const gen = generation;
    const p: Promise<V> = compute()
      .then((value) => {
        if (gen === generation) {
          values.set(key, value);
          failed.delete(key);
          void store()?.write(place(key), JSON.stringify(value)).catch(() => undefined);
        }
        return value;
      }, (error: unknown) => {
        failed.set(key, { at: now(), error });
        throw error;
      })
      .finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
    inflight.set(key, p);
    return p;
  };
  const kept = async (key: string): Promise<V | null> => {
    try {
      const text = await store()?.read(place(key));
      const value = text ? (JSON.parse(text) as V) : null;
      return value && typeof value.at === 'string' ? value : null;
    } catch { return null; }
  };
  const isOld = (value: V): boolean => now() - Date.parse(value.at) >= freshMs;
  /** What this server holds, or what another server kept since. */
  const newest = async (key: string): Promise<V | undefined> => {
    const mine = values.get(key);
    if (mine && (!isOld(mine) || inflight.has(key))) return mine;
    const found = await kept(key);
    const held = values.get(key);
    if (!found || (held && Date.parse(held.at) >= Date.parse(found.at))) return held;
    values.set(key, found);
    return found;
  };
  return {
    async get(key: string, compute: () => Promise<V>): Promise<V> {
      const value = await newest(key);
      const last = failed.get(key);
      const resting = last !== undefined && now() - last.at < RETRY_AFTER_MS;
      if (!value) {
        if (resting && !inflight.has(key)) throw last.error;
        return refresh(key, compute);
      }
      // A failed refresh keeps the old answer: its own "at" shows how old it is.
      if (isOld(value) && !resting) refresh(key, compute).catch(() => undefined);
      return value;
    },
    /** For work done behind a page: waits for a new answer when the known one is old. */
    async fresh(key: string, compute: () => Promise<V>): Promise<V> {
      const value = await newest(key);
      return value && !isOld(value) ? value : refresh(key, compute);
    },
    clear(): void {
      generation++;
      values.clear();
      inflight.clear();
      failed.clear();
    },
  };
}

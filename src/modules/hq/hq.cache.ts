// Per-replica TTL cache with single-flight: concurrent callers for the same key
// share one computation, and a value is reused until it is `ttlMs` old. Only
// successful results are cached, and of those only the ones `keep` accepts. For dashboard aggregates that change slowly
// and are polled by several open tabs.
export function ttlCache<K, V>(ttlMs: number, now: () => number = Date.now, keep: (value: V) => boolean = () => true) {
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

/** Where a snapshot survives a restart. Both may fail: the page is then computed as if nothing was kept. */
export interface SnapshotStore { read(key: string): Promise<string | null>; write(key: string, value: string): Promise<unknown> }

/**
 * For pages that must open at once: the last known answer is served immediately, however old, and a newer one is
 * computed behind it once it is `freshMs` old. Nothing runs while nobody looks. The value's own `at` tells its age, so
 * a page that got an old one asks again a moment later. Only the very first call of all waits.
 */
export function snapshotCache<V extends { at: string }>(name: string, freshMs: number, store: () => SnapshotStore | null, now: () => number = Date.now) {
  const values = new Map<string, V>();
  const inflight = new Map<string, Promise<V>>();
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
          void store()?.write(place(key), JSON.stringify(value)).catch(() => undefined);
        }
        return value;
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
  return {
    async get(key: string, compute: () => Promise<V>): Promise<V> {
      let value = values.get(key);
      if (!value) {
        const found = await kept(key);
        value = values.get(key) ?? found ?? undefined;
        if (value && !values.has(key)) values.set(key, value);
      }
      if (!value) return refresh(key, compute);
      // A failed refresh keeps the old answer: its own "at" shows how old it is.
      if (now() - Date.parse(value.at) >= freshMs) refresh(key, compute).catch(() => undefined);
      return value;
    },
    clear(): void {
      generation++;
      values.clear();
      inflight.clear();
    },
  };
}

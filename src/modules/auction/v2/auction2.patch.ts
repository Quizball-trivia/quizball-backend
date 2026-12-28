/** One change to a public state: the value now at `path`, or, without a `value`, the key that is gone. */
export interface StatePatchOp {
  path: Array<string | number>;
  value?: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What turns `before` into `after`, both as JSON carries them (a key set to undefined is a key that is not there). */
export function diffState(before: unknown, after: unknown): StatePatchOp[] {
  const ops: StatePatchOp[] = [];
  const walk = (from: unknown, to: unknown, path: Array<string | number>): void => {
    if (Object.is(from, to)) return;
    // A shorter list is sent whole; one that grew keeps what it had and gets its new items.
    if (Array.isArray(from) && Array.isArray(to) && to.length >= from.length) {
      to.forEach((item, at) => (at < from.length ? walk(from[at], item, [...path, at]) : ops.push({ path: [...path, at], value: item })));
      return;
    }
    if (isObject(from) && isObject(to)) {
      for (const key of Object.keys(from)) if (from[key] !== undefined && to[key] === undefined) ops.push({ path: [...path, key] });
      for (const key of Object.keys(to)) {
        if (to[key] === undefined) continue;
        if (from[key] === undefined) ops.push({ path: [...path, key], value: to[key] });
        else walk(from[key], to[key], [...path, key]);
      }
      return;
    }
    ops.push({ path, value: to });
  };
  walk(before, after, []);
  return ops;
}

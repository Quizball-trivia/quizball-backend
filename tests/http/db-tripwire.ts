/**
 * A stand-in for `sql` from src/db that records and refuses every database use: a route test mounts it to prove a
 * switched-off route answered without touching the database. Like postgres.js a query runs only when awaited (modules
 * build fragments at import), so awaiting one, `sql.begin`, `sql.reserve`, ... counts; `sql.json`-style helpers do not.
 */
export function dbTripwire() {
  const calls: string[] = [];
  const refused = (what: string): Promise<never> => {
    calls.push(what);
    return Promise.reject(new Error(`database touched: ${what}`));
  };
  const lazyQuery = (what: string): object => {
    const query: object = new Proxy({}, {
      get: (_target, key) => {
        if (key === 'then') return (onFulfilled?: (v: never) => unknown, onRejected?: (e: unknown) => unknown) => refused(what).then(onFulfilled, onRejected);
        if (key === 'catch') return (onRejected?: (e: unknown) => unknown) => refused(what).catch(onRejected);
        return () => query;
      },
    });
    return query;
  };
  const sql = new Proxy(function sql() {}, {
    apply: (_target, _this, args: unknown[]) => lazyQuery(Array.isArray(args[0]) ? (args[0] as string[]).join('?').replace(/\s+/g, ' ').trim().slice(0, 80) : 'sql(helper)'),
    get: (_target, key) => {
      if (key === 'then') return undefined;
      if (key === 'unsafe' || key === 'file') return (text: unknown) => lazyQuery(`sql.${String(key)} ${String(text).slice(0, 60)}`);
      if (['begin', 'reserve', 'listen', 'notify', 'subscribe', 'end', 'close'].includes(String(key))) return () => refused(`sql.${String(key)}`);
      return () => ({});
    },
  });
  return { sql, calls, reset: () => { calls.length = 0; } };
}

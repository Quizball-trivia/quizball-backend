import type postgres from 'postgres';

type Pool = ReturnType<typeof postgres>;
type Query = object & PromiseLike<unknown>;
type Change = 'simple' | 'values' | 'raw';

const FORBIDDEN = new Set<PropertyKey>(['file', 'reserve', 'listen', 'notify', 'subscribe', 'largeObject']);
/** What Postgres allows in a read-only transaction although it reaches past it. */
const OUTLIVES = /\b(pg_notify|pg_(try_)?advisory_lock(_shared)?|nextval|setval)\s*\(|\bset_config\s*\((?![^)]*,\s*true\s*\))/i;
/** A text that ends its own transaction, or sets something for the session, would leave the read-only one. */
const LEAVES = /(^|;)\s*(commit|end|rollback|abort|begin|start\s+transaction|set\s+(?!local\b)|reset|discard|prepare\s+transaction)\b/i;

/** With and without its comments: a comment could hide the word, and two dashes inside a text would hide the rest. */
const either = (rule: RegExp, text: string): boolean => rule.test(text) || rule.test(text.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' '));
function refuse(text: string, whole = true): void {
  if (either(OUTLIVES, text)) throw new Error('A read-only database takes no statement that reaches past its transaction');
  if (whole && either(LEAVES, text)) throw new Error('A read-only database takes no statement that ends its transaction');
}
/** The words of a tagged statement, or null when the call only names a table or a list. */
const wordsOf = (first: unknown): string | null => (Array.isArray(first) && Array.isArray((first as { raw?: unknown }).raw) ? (first as string[]).join('?') : null);

/** The same rules for what the games run inside a transaction of their own. */
function guarded(tx: postgres.TransactionSql): postgres.TransactionSql {
  return new Proxy(tx, {
    apply(target, thisArg, args: unknown[]) {
      const words = wordsOf(args[0]);
      if (words !== null) refuse(words);
      return Reflect.apply(target as never, thisArg, args) as unknown;
    },
    get(target, property) {
      if (property === 'unsafe') return (text: string, ...rest: never[]) => { refuse(text); return target.unsafe(text, ...rest); };
      if (property === 'savepoint') {
        return (...args: unknown[]) => {
          const fn = args.pop() as (inner: postgres.TransactionSql) => Promise<unknown>;
          return (target.savepoint as (...a: unknown[]) => unknown)(...args, (inner: postgres.TransactionSql) => fn(guarded(inner)));
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * A pool that cannot write (DB_READ_ONLY=on, for programs that run the games' own code against a live database). Every
 * statement goes out in a transaction Postgres itself holds read only: no session setting, which the pooler would hand
 * to somebody else, and no list of tables or statements that could miss one.
 */
export function readOnlyPool(pool: Pool): Pool {
  const run = (build: (tx: postgres.TransactionSql) => Query, changes: readonly Change[]) =>
    pool.begin('read only', async (tx) => {
      await tx.unsafe('SET LOCAL statement_timeout = 30000');
      const query = build(tx) as Query & Record<Change, () => unknown>;
      for (const change of changes) query[change]();
      return query;
    });

  // Still the driver's own query object: put inside another statement it is a fragment, and never runs by itself.
  const later = (query: Query, build: (tx: postgres.TransactionSql) => Query, changes: Change[] = []): Query => {
    let running: Promise<unknown> | null = null;
    const start = () => (running ??= run(build, changes) as Promise<unknown>);
    const proxy: Query = new Proxy(query, {
      get(target, property) {
        if (property === 'then' || property === 'catch' || property === 'finally') return (...args: never[]) => (start()[property] as (...a: never[]) => unknown)(...args);
        if (property === 'execute') return () => { void start(); return proxy; };
        if (property === 'simple' || property === 'values' || property === 'raw') return () => { changes.push(property); return proxy; };
        if (property === 'cursor' || property === 'forEach' || property === 'describe') throw new Error(`${property} is not available on a read-only database`);
        return Reflect.get(target, property, target);
      },
    });
    return proxy;
  };

  return new Proxy(pool, {
    apply(target, thisArg, args: unknown[]) {
      const made = Reflect.apply(target as never, thisArg, args) as Query;
      const words = wordsOf(args[0]);
      if (words === null) return made;
      // It may be a piece of another statement ("SET name = …"): only one that runs by itself can end its transaction.
      refuse(words, false);
      return later(made, (tx) => { refuse(words); return (tx as unknown as (...a: unknown[]) => Query)(...args); });
    },
    get(target, property) {
      if (FORBIDDEN.has(property)) return () => { throw new Error(`${String(property)} is not available on a read-only database`); };
      if (property === 'begin') {
        return (...args: unknown[]) => {
          const fn = args.pop() as (tx: postgres.TransactionSql) => Promise<unknown>;
          return target.begin(`${String(args[0] ?? '').replace(/read\s+write/gi, '')} read only`.trim(), (tx) => fn(guarded(tx)));
        };
      }
      if (property === 'unsafe') {
        return (text: string, ...rest: never[]) => {
          refuse(text);
          return later(target.unsafe(text, ...rest) as unknown as Query, (tx) => tx.unsafe(text, ...rest) as unknown as Query);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Pool;
}

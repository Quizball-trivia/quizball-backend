import type { sql } from '../../db/index.js';

// Shared predicate for questions imported from the old bank (stored under `scope.import_origin` on
// `harness.items` and `said.import_origin` on `harness.type_drafts`). Used across HQ accounting so
// imported questions stay out of "written today / made by HQ agents / agent-made / 7-day fill" while
// genuine "went live" counts and real checker costs stay intact.

type Db = typeof sql;

export const IMPORT_ORIGIN_KEY = 'import_origin';
export const IMPORTED_MAKER = 'Imported from old bank';

/** Pure: whether a JSON object (`harness.items.scope` or `harness.type_drafts.said`) marks an imported question. */
export const isImported = (bag: unknown): boolean =>
  typeof bag === 'object' && bag !== null && !Array.isArray(bag) && (bag as Record<string, unknown>)[IMPORT_ORIGIN_KEY] != null;

const ALIAS = /^[a-z_][a-z0-9_]*$/i;
const qualified = (column: 'scope' | 'said', alias?: string): string => {
  if (!alias) return column;
  if (!ALIAS.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  return `${alias}.${column}`;
};

/** Raw SQL condition (for `sql.unsafe`): row is NOT an imported question. */
export const notImportedRaw = (column: 'scope' | 'said', alias?: string): string =>
  `coalesce(jsonb_typeof(${qualified(column, alias)} -> '${IMPORT_ORIGIN_KEY}'), 'null') = 'null'`;

/** Tagged-SQL condition (for `postgres` template queries): row is NOT an imported question. */
export const notImportedSql = (db: Db, column: 'scope' | 'said', alias?: string) =>
  db`coalesce(jsonb_typeof(${db(qualified(column, alias))} -> ${IMPORT_ORIGIN_KEY}), 'null') = 'null'`;

/** Shared predicates for `harness.items` (`scope.import_origin`). */
export const notImportedItemSql = (db: Db, alias?: string) => notImportedSql(db, 'scope', alias);
export const notImportedItemRaw = (alias?: string) => notImportedRaw('scope', alias);

/** Shared predicates for `harness.type_drafts` (`said.import_origin`). */
export const notImportedDraftSql = (db: Db, alias?: string) => notImportedSql(db, 'said', alias);
export const notImportedDraftRaw = (alias?: string) => notImportedRaw('said', alias);

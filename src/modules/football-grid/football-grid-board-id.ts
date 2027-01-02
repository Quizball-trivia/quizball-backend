import type { sql } from '../../db/index.js';

type Db = typeof sql;
type Fragment = ReturnType<Db>;

// A stored day names its board in JSON, and nothing in the database says that it is an id. Compared as an id it goes through the
// index (as text every board is read for every day), and one that is no id finds no board instead of stopping the whole query.

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
export const isBoardId = (id: unknown): id is string => typeof id === 'string' && new RegExp(UUID, 'i').test(id);
/** `text`: the column or the JSON field with the board's id. NULL when it is none. */
export const boardId = (db: Db, text: Fragment): Fragment => db`(CASE WHEN ${text} ~* ${UUID} THEN (${text})::uuid END)`;

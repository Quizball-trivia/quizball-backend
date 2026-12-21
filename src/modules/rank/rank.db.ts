import { sql, type TransactionSql } from '../../db/index.js';

export type Q = TransactionSql | typeof sql;

let ready = false;
let failed = false;

let checking: Promise<boolean> | null = null;
/**
 * Whether this database has the rank layer's tables. The room runtime's hooks (a table's bot seats at its start, a
 * rated outcome at its end) run only once this is known to be true, so a server started before the migration keeps
 * starting and finishing ordinary rooms exactly as before. Checked at boot and by the reconciler until it is true;
 * never read from inside another transaction (the hooks use `rankLayerKnown`).
 */
export async function rankLayerReady(): Promise<boolean> {
  if (ready) return true;
  // (The Elo release's schema too, `20261221200000_elo_ratings`: this code writes `place` and reads head starts.)
  checking ??= sql<Array<{ ok: boolean }>>`SELECT to_regclass('public.rated_admissions') IS NOT NULL AND to_regclass('public.rated_outcomes') IS NOT NULL
  AND to_regclass('public.room_searches') IS NOT NULL AND to_regclass('public.rank_head_starts') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.rating_changes') AND attname = 'place' AND NOT attisdropped)
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.football_grid_series') AND attname = 'rank_seats' AND NOT attisdropped) AS ok`
    .then(([row]) => { failed = false; ready = row?.ok === true; return ready; })
    .catch(() => { failed = true; return false; })
    .finally(() => { checking = null; });
  return checking;
}
export const rankLayerKnown = (): boolean => ready;
/** The last check could not ask the database: not ready, but the schema may well be there. */
export const rankLayerCheckFailed = (): boolean => failed;
/**
 * The same answer from inside a transaction, for the room runtime's hooks on a replica that has not finished its own
 * check yet (a table seated by another replica must still get its bot seat and its outcome here). `to_regclass` never
 * errors, so asking costs the transaction nothing when the tables are missing.
 */
export async function rankLayerReadyIn(tx: TransactionSql): Promise<boolean> {
  if (ready) return true;
  const [row] = await db(tx)<Array<{ ok: boolean }>>`SELECT to_regclass('public.rated_admissions') IS NOT NULL AND to_regclass('public.rated_outcomes') IS NOT NULL
  AND to_regclass('public.room_searches') IS NOT NULL AND to_regclass('public.rank_head_starts') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.rating_changes') AND attname = 'place' AND NOT attisdropped)
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.football_grid_series') AND attname = 'rank_seats' AND NOT attisdropped) AS ok`;
  if (row?.ok === true) ready = true;
  return ready;
}
/** Tests only. */
export const setRankLayerKnownForTests = (value: boolean): void => { ready = value; };
/** A transaction (or the pool) as a tagged-template client. */
export const db = (q?: Q) => (q ?? sql) as typeof sql;

/**
 * Serialises everything that decides whose rank a seat moves: a settlement and the sign-up that claims a guest's rank
 * take this lock on the guest's user id (always before any rank row), so a claim never lands between a settlement's
 * read of the claim and its write.
 */
export const lockRankSubject = async (tx: TransactionSql, userId: string): Promise<void> => {
  await db(tx)`SELECT pg_advisory_xact_lock(hashtext(${`rank_subject:${userId}`}))`;
};

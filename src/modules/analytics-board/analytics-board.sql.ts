import type { Tx } from './analytics-board.db.js';

/** Shared building blocks. Days are Georgia (Asia/Tbilisi) calendar days; ranges are inclusive day ranges. */

export interface Ctx { internal: string[]; hasAnonCol?: boolean }

/**
 * Whether analytics.events already has the dedicated anon_distinct_id column (migration 20261210200000).
 * Falls back cleanly to props->>'$anon_distinct_id' during rolling deploys or minimal test schemas.
 */
export async function hasAnonDistinctIdColumn(tx: Tx): Promise<boolean> {
  const [row] = await tx<{ ok: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass('analytics.events')
         AND attname = 'anon_distinct_id'
         AND NOT attisdropped
    ) AS ok`;
  return Boolean(row?.ok);
}

/** SQL expression for $identify's anonymous browser id, using the indexed column when available. */
export function anonIdExpr(tx: Tx, alias: string, ctx: Ctx) {
  return ctx.hasAnonCol ? tx.unsafe(`${alias}.anon_distinct_id`) : tx.unsafe(`(${alias}.props->>'$anon_distinct_id')`);
}

export const TODAY = `(now() AT TIME ZONE 'Asia/Tbilisi')::date`;

/** A real person's identity: not a bot/seed, not staff or a partner account, not a team/test email. */
export function realIdentity(tx: Tx, a: string, ctx: Ctx) {
  return tx`${tx.unsafe(`NOT ${a}.is_ai AND NOT ${a}.is_seed
    AND ${a}.partner_slug IS NULL AND coalesce(${a}.role, 'user') NOT IN ('admin', 'partner_staff')
    AND coalesce(lower(${a}.email), '') NOT LIKE '%@quizball.io' AND coalesce(lower(${a}.email), '') NOT LIKE '%@quizball.com'
    AND NOT (coalesce(lower(${a}.email), '') = ANY(string_to_array(`)}${ctx.internal.join(',')}${tx.unsafe(`, ',')))`)}`;
}

/** A real person's account that still exists (not deleted). */
export function eligible(tx: Tx, a: string, ctx: Ctx) {
  return tx`${realIdentity(tx, a, ctx)} AND ${tx.unsafe(`NOT ${a}.is_deleted AND ${a}.deleted_at IS NULL`)}`;
}

/**
 * The account behind an analytics row: the browser's signed-in account, else the row's user_id, else a UUID-shaped
 * distinct_id (server events stored before user_id was filled carry the account only there).
 */
export function eventAccount(tx: Tx, link: string, e: string) {
  return tx`coalesce(${tx.unsafe(`${link}.user_id, ${e}.user_id, CASE WHEN ${e}.distinct_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ${e}.distinct_id::uuid END`)})`;
}

/** Start of a Georgia day as timestamptz. */
export function dayStart(tx: Tx, day: string) {
  return tx`((${day}::date)::timestamp AT TIME ZONE 'Asia/Tbilisi')`;
}

/**
 * One row per (day, person, access, mode) of someone starting a game.
 * person: u:<user id> for members (a guest who later signed up or logged in is that member), g:<guest id> for
 * guests, p:<partner player id> for Freecroco players. access is the access at play time: 3 Freecroco, 2 member,
 * 1 guest — a person's access over a period is the max, the way the PostHog tiles count it.
 * Source: audience.player_days (refreshed every 10 minutes) and partner_plays.
 */
export function plays(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT p.day, rp.person, CASE WHEN p.kind = 'registered' THEN 2 ELSE 1 END AS access, p.mode
      FROM audience.player_days p
      LEFT JOIN guest_journeys gj
        ON gj.guest_id = (CASE WHEN p.ident ~ '^g:[0-9a-f]{8}-[0-9a-f]{4}-' THEN substr(p.ident, 3)::uuid END)
      LEFT JOIN users lu ON lu.id = gj.linked_user_id AND NOT lu.is_guest AND ${eligible(tx, 'lu', ctx)}
      CROSS JOIN LATERAL (SELECT CASE WHEN lu.id IS NOT NULL THEN 'u:' || lu.id::text ELSE p.ident END AS person) rp
      LEFT JOIN users mu ON mu.id = (CASE WHEN rp.person LIKE 'u:%' THEN substr(rp.person, 3)::uuid END)
     WHERE p.day BETWEEN ${from}::date AND ${to}::date
       AND (rp.person NOT LIKE 'u:%' OR (mu.id IS NOT NULL AND NOT mu.is_guest AND ${eligible(tx, 'mu', ctx)}))
       AND (gj.linked_user_id IS NULL OR lu.id IS NOT NULL)
    UNION ALL
    SELECT (s.started_at AT TIME ZONE 'Asia/Tbilisi')::date, 'p:' || s.player_id::text, 3, 'freecroco:' || s.game_id
      FROM partner_plays s
     WHERE s.partner_slug = 'freecroco' AND s.environment = 'production'
       AND s.started_at >= ${dayStart(tx, from)} AND s.started_at < ${dayStart(tx, to)} + interval '1 day'
  `;
}

/** Quizball accounts created per Georgia day in [from, to]; an account deleted since still counts as that day's signup. */
export function signups(tx: Tx, ctx: Ctx, from: string, to: string) {
  return tx`
    SELECT (u.created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, u.id
      FROM users u
     WHERE NOT u.is_guest AND ${realIdentity(tx, 'u', ctx)}
       AND u.created_at >= ${dayStart(tx, from)} AND u.created_at < ${dayStart(tx, to)} + interval '1 day'
  `;
}

/** New Freecroco players per Georgia day in [from, to]: the day of their first opened (redeemed) launch. */
export function partnerNewPlayers(tx: Tx, from: string, to: string) {
  return tx`
    SELECT (min(s.redeemed_at) AT TIME ZONE 'Asia/Tbilisi')::date AS day, s.player_id AS id
      FROM partner_sessions s
     WHERE s.partner_slug = 'freecroco' AND s.environment = 'production' AND s.redeemed_at IS NOT NULL
     GROUP BY s.player_id
    HAVING min(s.redeemed_at) >= ${dayStart(tx, from)} AND min(s.redeemed_at) < ${dayStart(tx, to)} + interval '1 day'
  `;
}

/** Freecroco players who opened at least one launch since Freecroco went live on Quizball (2026-11-01). */
export function partnerPlayersTotal(tx: Tx) {
  return tx`
    SELECT count(DISTINCT s.player_id)::int FROM partner_sessions s
     WHERE s.partner_slug = 'freecroco' AND s.environment = 'production' AND s.redeemed_at >= ${dayStart(tx, '2026-11-01')}
  `;
}

/**
 * Registered members as the 5-minute snapshot counts them (registered-members.worker): every non-bot, non-seed,
 * non-deleted account that is not a guest, partner account or partner staff.
 */
export function registeredTotal(tx: Tx) {
  return tx`
    SELECT count(*)::int FROM users u
     WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND NOT u.is_deleted AND u.deleted_at IS NULL
       AND u.partner_slug IS NULL AND coalesce(u.role, 'user') <> 'partner_staff'
  `;
}

/** Guests who started a game and never became a member, as the snapshot counts them. */
export function unlinkedPlayedGuests(tx: Tx) {
  return tx`SELECT count(*)::int FROM guest_journeys WHERE first_play_at IS NOT NULL AND linked_at IS NULL`;
}

/**
 * Whether Table Derby's synced daily counts (partner_daily_stats, filled by src/modules/partner-stats) exist in
 * this database; a database the sync migration has not reached yet shows Table Derby as 0.
 */
export async function hasTableDerby(tx: Tx): Promise<boolean> {
  const [row] = await tx<{ ok: boolean }[]>`SELECT to_regclass('public.partner_daily_stats') IS NOT NULL AS ok`;
  return Boolean(row?.ok);
}

/**
 * Table Derby's counts per Georgia day in [from, to]. Only integers are synced (no player ids), and Table Derby
 * players are people of another product, so they are added to Quizball's counts, never matched against them.
 */
export function tableDerbyDays(tx: Tx, present: boolean, from: string, to: string) {
  return present
    ? tx`SELECT day, new_users, active_users, active_7d, active_30d, total_users FROM partner_daily_stats
          WHERE partner = 'table-derby' AND day BETWEEN ${from}::date AND ${to}::date`
    : tx`SELECT NULL::date AS day, 0 AS new_users, 0 AS active_users, 0 AS active_7d, 0 AS active_30d, 0 AS total_users WHERE false`;
}

/** Table Derby's latest synced all-time user count (0 before the first sync). */
export function tableDerbyTotal(tx: Tx, present: boolean) {
  return present
    ? tx`SELECT coalesce((SELECT total_users FROM partner_daily_stats WHERE partner = 'table-derby'
                          ORDER BY day DESC LIMIT 1), 0)::int`
    : tx`SELECT 0`;
}

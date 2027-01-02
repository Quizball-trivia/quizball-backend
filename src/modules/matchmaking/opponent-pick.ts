import { sql } from '../../db/index.js';
import { DEFAULT_RESOLVED_TUNING, type ResolvedBotTuning } from '../bots/tuning/tuning-config.service.js';
import { MAX_DAILY_CAP } from '../bots/tuning/tuning.schemas.js';
import { db, type Q } from '../rank/rank.db.js';
import { PLACEMENT_GAMES, START_MMR } from '../rank/rank.formula.js';
import { rankRepo } from '../rank/rank.repo.js';

/**
 * Who a player meets in a rated game, the same for every game.
 *
 * People first: whoever waited longest gets the person with the closest Elo among those waiting (`closestTo`). With
 * nobody waiting, a computer player: usually near the player's Elo, often stronger, now and then one of the very best
 * (`drawWish`), from another country than the last few opponents and never one of the last ten (`opponentCandidates`).
 */

/** Owner 2026-12-19: about 7 of 10 near you, 3 of 10 stronger, and only rarely one of the very best. */
const TOP_SHARE = 0.03;
const HIGHER_SHARE = 0.27;
export const NEAR_ELO = 75;
export const HIGHER_ELO = { from: 100, to: 300 } as const;
export const TOP_ELO = 1700;

export interface Wish { kind: 'near' | 'higher' | 'top'; lo: number; hi: number }

/** The Elo range wanted for one computer seat. `placed`: still in placement, nobody meets one of the very best. */
export function drawWish(elo: number, placed: boolean, roll = Math.random()): Wish {
  if (placed && roll < TOP_SHARE) return { kind: 'top', lo: Math.max(TOP_ELO, elo + HIGHER_ELO.to), hi: 10_000 };
  if (roll < TOP_SHARE + HIGHER_SHARE) return { kind: 'higher', lo: elo + HIGHER_ELO.from, hi: elo + HIGHER_ELO.to };
  return { kind: 'near', lo: elo - NEAR_ELO, hi: elo + NEAR_ELO };
}

/** The waiting person closest in Elo (ties: who waited longer, the list's order); null with nobody. */
export function closestTo<T extends { elo: number }>(elo: number, waiting: readonly T[]): T | null {
  return waiting.reduce<T | null>((best, w) => (best === null || Math.abs(w.elo - elo) < Math.abs(best.elo - elo) ? w : best), null);
}

/**
 * What Elo a roster bot's strength is worth before its first match in a game: its general skill (0..1) on a curve that
 * puts the middle of the roster at the start and only a handful at the very top, a little different in each game. The
 * bot always plays at this strength; its rating then moves with its results like anyone's.
 */
const SKILL_MEAN = 0.42;
export const botStrengthElo = (baseSkill: number, lean = 0): number => {
  const d = baseSkill - SKILL_MEAN;
  return Math.round(START_MMR + 1100 * d + 2000 * Math.max(0, d) ** 2 + lean);
};
/** The 0..1 strength of the games' computer players at an Elo: 0.5 at the start, 0.1 per 100 around it, flatter from 1300 up to GOAT (1900). */
export const skillAtElo = (elo: number): number => Math.min(0.97, Math.max(0.05, elo <= 1300 ? 0.5 + (elo - START_MMR) / 1000 : 0.8 + ((elo - 1300) / 600) * 0.17));
const strengthSql = (gameKey: string) => sql`
  round(${START_MMR} + 1100 * (p.base_skill - ${SKILL_MEAN}::float8) + 2000 * power(GREATEST(p.base_skill - ${SKILL_MEAN}::float8, 0), 2)
    + abs(hashtext(p.user_id::text || ${gameKey}::text) % 121) - 60)::float8`;

/** A table's computer players are not ones any of its people met in their last matches, nor from the same few countries. */
const RECENT_MATCHES = 10;
const RECENT_COUNTRIES = 5;
/** How far past the wanted range (in steps of this much Elo) weighs as much as the soft rules below. */
const STEP_ELO = 75;
/** (`recent` outweighs any distance: someone just met comes back only when nobody else is free.) */
const COST = { country: 2, recent: 1000, offDuty: 1, overCap: 1 } as const;

export interface Opponent { userId: string; country: string | null; /** Its Elo in this game now. */ elo: number; /** The Elo it plays at. */ strength: number; baseSkill: number; consistency: number; seed: number }

const isThrottled = (tuning: Pick<ResolvedBotTuning, 'activityScale' | 'maxDailyCap'>) => tuning.activityScale < 1 || tuning.maxDailyCap < MAX_DAILY_CAP;

export async function opponentCandidates(q: Q | undefined, input: {
  gameKey: string;
  seasonId: number;
  /** The people at the table. */
  humans: readonly string[];
  wish: Pick<Wish, 'lo' | 'hi'>;
  /** Bots already at this table, and their countries. */
  seated?: ReadonlyArray<Pick<Opponent, 'userId' | 'country'>>;
  tuning?: Pick<ResolvedBotTuning, 'activityScale' | 'maxDailyCap'>;
  limit?: number;
  /** Only players from these countries (a partner's players meet their own country's). */
  countries?: readonly string[];
}): Promise<Opponent[]> {
  const tuning = input.tuning ?? DEFAULT_RESOLVED_TUNING;
  // The operator's cap is hard only once the roster is actually throttled.
  const throttled = isThrottled(tuning);
  const seated = (input.seated ?? []).map((s) => s.userId);
  const seatedCountries = (input.seated ?? []).flatMap((s) => (s.country ? [s.country] : []));
  const pick = (window: number) => db(q)<Array<{ user_id: string; country: string | null; elo: number; strength: number; base_skill: number; consistency: number; seed: string }>>`
    WITH met AS MATERIALIZED (
      SELECT o.user_id, upper(u.country) AS country, row_number() OVER (PARTITION BY h.id ORDER BY a.created_at DESC, o.user_id) AS n
      FROM unnest(${input.humans as string[]}::uuid[]) AS h(id) CROSS JOIN LATERAL (
        SELECT seat_user_ids, created_at FROM rated_admissions
        WHERE seat_user_ids && ARRAY[h.id] AND created_at > now() - interval '14 days'
        ORDER BY created_at DESC LIMIT ${RECENT_MATCHES}
      ) a
      CROSS JOIN LATERAL unnest(a.seat_user_ids) AS o(user_id) JOIN users u ON u.id = o.user_id
      WHERE NOT (o.user_id = ANY(${input.humans as string[]}::uuid[]))
    ), roster AS MATERIALIZED (
      SELECT p.user_id, upper(u.country) AS country, COALESCE(g.mmr::float8, ${strengthSql(input.gameKey)}) AS elo, ${strengthSql(input.gameKey)} AS strength,
        p.schedule, p.daily_cap, p.matches_today, p.matches_day, random() AS luck
      FROM synthetic_player_profiles p
      JOIN users u ON u.id = p.user_id
      LEFT JOIN game_ratings g ON g.subject_id = p.user_id AND g.game_key = ${input.gameKey} AND g.season_id = ${input.seasonId}
      WHERE p.status = 'active' AND NOT p.selection_frozen AND u.is_ai AND u.ai_kind = 'persistent' AND NOT u.is_deleted AND u.nickname IS NOT NULL
        -- A name that would give the seat away (a test fixture's, a generated id) is never seated: a bot looks like a player.
        AND u.nickname ~ '^[[:alnum:] ._-]{3,18}$'
        AND u.nickname !~* '(bot|test|sweep|qa|capfail|fake|dummy|[0-9]{5,}|-[a-z0-9]{6,}$|^(edit|eq|sel|order|xfer|oq)[-_])'
        AND NOT EXISTS (SELECT 1 FROM synthetic_bot_reservations r WHERE r.bot_user_id = p.user_id)
        AND NOT EXISTS (SELECT 1 FROM room_seats s WHERE s.user_id = p.user_id AND s.active)
        AND NOT (p.user_id = ANY(${seated}::uuid[]))
        ${input.countries ? db(q)`AND upper(u.country) = ANY(${input.countries as string[]}::text[])` : db(q)``}
    ), near AS MATERIALIZED (
      -- The closest few hundred not just met: the duty hours below cost a time zone each.
      SELECT r.*, ceil(GREATEST(0, ${input.wish.lo}::float8 - r.elo, r.elo - ${input.wish.hi}::float8) / ${STEP_ELO}) AS miss
      FROM roster r
      -- (Probably capped for the day, when the cap is hard, last: checked below, but they must not crowd the window out.)
      ORDER BY ${throttled}::boolean AND r.matches_day >= current_date - 1 AND r.matches_today >= LEAST(floor(r.daily_cap * ${tuning.activityScale}::float8), ${tuning.maxDailyCap}::int),
        r.user_id IN (SELECT user_id FROM met), miss, luck
      LIMIT ${window}
    ), timed AS (
      SELECT n.*, now() AT TIME ZONE synthetic_bot_zone(n.schedule) AS local_now FROM near n
    ), judged AS (
      SELECT t.*, d.today,
        CASE WHEN d.start_h IS NULL OR d.start_h = d.end_h THEN true
          WHEN d.start_h < d.end_h THEN d.hour >= d.start_h AND d.hour < d.end_h
          ELSE d.hour >= d.start_h OR d.hour < d.end_h END AS on_duty
      FROM timed t CROSS JOIN LATERAL (
        SELECT CASE WHEN t.matches_day = (t.local_now - interval '7 hours')::date THEN t.matches_today ELSE 0 END AS today,
          extract(hour FROM t.local_now)::numeric AS hour,
          CASE WHEN jsonb_typeof(t.schedule->'startHour') = 'number' AND jsonb_typeof(t.schedule->'endHour') = 'number' THEN mod(mod((t.schedule->>'startHour')::numeric, 24) + 24, 24) END AS start_h,
          CASE WHEN jsonb_typeof(t.schedule->'startHour') = 'number' AND jsonb_typeof(t.schedule->'endHour') = 'number' THEN mod(mod((t.schedule->>'endHour')::numeric, 24) + 24, 24) END AS end_h
      ) d
      WHERE NOT ${throttled}::boolean OR d.today < LEAST(floor(t.daily_cap * ${tuning.activityScale}::float8), ${tuning.maxDailyCap}::int)
    ), ordered AS (
      SELECT j.user_id, j.country, j.elo, j.strength, row_number() OVER (ORDER BY
        j.miss
          + CASE WHEN j.country IN (SELECT country FROM met WHERE n <= ${RECENT_COUNTRIES}) OR j.country = ANY(${seatedCountries}::text[]) THEN ${COST.country} ELSE 0 END
          + CASE WHEN j.user_id IN (SELECT user_id FROM met) THEN ${COST.recent} ELSE 0 END
          + CASE WHEN j.on_duty THEN 0 ELSE ${COST.offDuty} END
          + CASE WHEN j.today >= j.daily_cap THEN ${COST.overCap} ELSE 0 END,
        -- One country at random, then anyone from it: a country with many players is not met more often.
        md5(COALESCE(j.country, '') || ${String(Math.random())}), j.luck) AS place
      FROM judged j
    )
    SELECT o.user_id, o.country, o.elo, o.strength, p.base_skill::float8 AS base_skill, p.consistency::float8 AS consistency, p.personality_seed::text AS seed
    FROM ordered o JOIN synthetic_player_profiles p ON p.user_id = o.user_id AND p.status = 'active' AND NOT p.selection_frozen
    ORDER BY o.place LIMIT ${input.limit ?? 8}
    FOR UPDATE OF p SKIP LOCKED`;
  let rows = await pick(400);
  // A hard cap can leave the closest few hundred all spent for the day: then everyone is looked at.
  if (rows.length === 0 && throttled) rows = await pick(100_000);
  return rows.map(opponentOf);
}

const opponentOf = (r: { user_id: string; country: string | null; elo: number; strength: number; base_skill: number; consistency: number; seed: string }): Opponent => ({
  userId: r.user_id, country: r.country, elo: Math.round(Number(r.elo)), strength: Math.round(Number(r.strength)),
  baseSkill: Number(r.base_skill), consistency: Number(r.consistency), seed: Number(BigInt(r.seed) & 0xffff_ffffn),
});

/** One computer player met a moment ago, at their Elo now, if they are free to play again (under the same daily cap as a new one). */
export async function opponentAgain(q: Q | undefined, input: {
  gameKey: string; seasonId: number; userId: string; tuning?: Pick<ResolvedBotTuning, 'activityScale' | 'maxDailyCap'>;
}): Promise<Opponent | null> {
  const tuning = input.tuning ?? DEFAULT_RESOLVED_TUNING;
  const throttled = isThrottled(tuning);
  const [row] = await db(q)<Array<{ user_id: string; country: string | null; elo: number; strength: number; base_skill: number; consistency: number; seed: string }>>`
    SELECT p.user_id, upper(u.country) AS country, COALESCE(g.mmr::float8, ${strengthSql(input.gameKey)}) AS elo, ${strengthSql(input.gameKey)} AS strength,
      p.base_skill::float8 AS base_skill, p.consistency::float8 AS consistency, p.personality_seed::text AS seed
    FROM synthetic_player_profiles p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN game_ratings g ON g.subject_id = p.user_id AND g.game_key = ${input.gameKey} AND g.season_id = ${input.seasonId}
    WHERE p.user_id = ${input.userId} AND p.status = 'active' AND NOT p.selection_frozen AND u.is_ai AND u.ai_kind = 'persistent' AND NOT u.is_deleted
      AND NOT EXISTS (SELECT 1 FROM synthetic_bot_reservations r WHERE r.bot_user_id = p.user_id)
      AND NOT EXISTS (SELECT 1 FROM room_seats s WHERE s.user_id = p.user_id AND s.active)
      AND (NOT ${throttled}::boolean
        OR CASE WHEN p.matches_day = (now() AT TIME ZONE synthetic_bot_zone(p.schedule) - interval '7 hours')::date THEN p.matches_today ELSE 0 END
          < LEAST(floor(p.daily_cap * ${tuning.activityScale}::float8), ${tuning.maxDailyCap}::int))`;
  return row ? opponentOf(row) : null;
}

/** A player's Elo in a game, for matchmaking (no match yet: the season's start); `placed` once placement is behind them. */
export async function standingOf(q: Q | undefined, userId: string, gameKey: string, seasonId: number): Promise<{ elo: number; placed: boolean }> {
  const rating = await rankRepo.rating(q, userId, gameKey, seasonId);
  return { elo: rating ? Math.round(Number(rating.mmr)) : await rankRepo.headStart(q, userId, gameKey, seasonId) ?? START_MMR, placed: (rating?.placement_played ?? 0) >= PLACEMENT_GAMES };
}

/**
 * Of people waiting (oldest first), the pair to seat now: whoever waited longest and the one closest to them in Elo.
 * With two there is nothing to choose; a failed read pairs in order (a match now beats a closer one later).
 */
export async function nextPair<T extends { userId: string }>(waiting: readonly T[], gameKey: string): Promise<[T, T] | null> {
  if (waiting.length < 2) return null;
  const [first, ...rest] = waiting;
  if (rest.length === 1) return [first, rest[0]];
  const elos = await elosOf(waiting.map((w) => w.userId), gameKey).catch(() => new Map<string, number>());
  const eloOf = (w: T) => elos.get(w.userId) ?? START_MMR;
  return [first, closestTo(eloOf(first), rest.map((w) => ({ w, elo: eloOf(w) })))!.w];
}

/**
 * The people to seat at one table: the first of those waiting (or `anchorOf`'s pick) and the ones closest to them in Elo.
 * No more waiting than seats: everyone. A failed read keeps the queue's order.
 */
export async function closestTable<T extends { userId: string }>(waiting: readonly T[], seats: number, gameKey: string, anchor: T = waiting[0]): Promise<T[]> {
  if (waiting.length <= seats) return [...waiting];
  const elos = await elosOf(waiting.map((w) => w.userId), gameKey).catch(() => null);
  const gap = (w: T) => (elos ? Math.abs((elos.get(w.userId) ?? START_MMR) - (elos.get(anchor.userId) ?? START_MMR)) : 0);
  return [anchor, ...waiting.filter((w) => w !== anchor).map((w) => ({ w, gap: gap(w) })).sort((a, b) => a.gap - b.gap).slice(0, seats - 1).map((x) => x.w)];
}

/** People's Elo in a game of the open season, a head start included (everyone else without a match yet is absent). */
export async function elosOf(userIds: readonly string[], gameKey: string, q?: Q): Promise<Map<string, number>> {
  const rows = await db(q)<Array<{ id: string; elo: number }>>`
    SELECT u.id, COALESCE(g.mmr, h.elo) AS elo FROM seasons s CROSS JOIN unnest(${userIds as string[]}::uuid[]) AS u(id)
    LEFT JOIN game_ratings g ON g.subject_id = u.id AND g.game_key = ${gameKey} AND g.season_id = s.id
    LEFT JOIN rank_head_starts h ON h.user_id = u.id AND h.game_key = ${gameKey} AND h.season_number = s.number
    WHERE s.status = 'open' AND COALESCE(g.mmr, h.elo) IS NOT NULL`;
  return new Map(rows.map((r) => [r.id, Number(r.elo)]));
}

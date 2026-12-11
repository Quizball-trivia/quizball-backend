/**
 * Season awards API (docs/season3/SEASON2-AWARDS-BUILD-PLAN.md v2). Reads the frozen, published result only; signed-in
 * members only; per-viewer answers (`private, no-store`). Behind the `season_recap` runtime switch (fail closed).
 *   GET  /users/me/season-recap              — the caller's latest published season: story (while open), rewards, team spot
 *   POST /users/me/season-recap/:season/seen — acknowledged once (the season's board trophies with it)
 *   GET  /users/:userId/season-honours       — a member's season awards (their Collection visibility applies)
 *   GET  /seasons/:season/team               — Team of the Season (members who hide their Collection show as private)
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { canView, profileSettings } from '../profile-items/profile-privacy.js';
import { usersService } from '../users/users.service.js';
import type { UserIdParam } from '../users/users.schemas.js';
import { AWARD_BY_KEY, type Story } from './season-awards.rules.js';

const SWITCH_TTL_MS = 30_000;
let recapSwitch: { on: boolean; at: number } | null = null;
let forced: boolean | null = null;
export const setSeasonRecapSwitchForTests = (on: boolean | null): void => {
  forced = on;
  recapSwitch = null;
};
export async function seasonRecapOn(): Promise<boolean> {
  if (forced !== null) return forced;
  const now = Date.now();
  if (recapSwitch && now - recapSwitch.at < SWITCH_TTL_MS) return recapSwitch.on;
  try {
    const [row] = await sql<Array<{ enabled: boolean }>>`SELECT enabled FROM runtime_switches WHERE key = 'season_recap'`;
    recapSwitch = { on: row?.enabled === true, at: now };
  } catch (err) {
    logger.warn({ err }, 'Season recap switch read failed; recap off');
    recapSwitch = { on: false, at: now };
  }
  return recapSwitch.on;
}

export const seasonParamSchema = z.object({ season: z.coerce.number().int().min(1).max(999) });
/** The board trophies the recap actually showed (only those are acknowledged with it). */
export const recapSeenBodySchema = z.object({ trophyIds: z.array(z.string().uuid()).max(50).default([]) }).strict();
type SeasonParam = z.infer<typeof seasonParamSchema>;

/* ── response shapes ──────────────────────────────────────────────────── */

const params = z.record(z.union([z.string(), z.number()]));
const playerSchema = z.object({
  userId: z.string().uuid().nullable(),
  nickname: z.string().nullable(),
  country: z.string().nullable(),
  avatar: z.record(z.unknown()).nullable(),
  /** The member hides their Collection from this viewer (or left): no name, no look. */
  private: z.boolean(),
});
const awardSchema = z.object({ award: z.string(), group: z.enum(['everyone', 'trophy', 'game', 'medal']), scope: z.string(), params });
const totsSpotSchema = z.object({ slot: z.string(), game: z.string(), gameRank: z.number().int(), params });
const storySchema = z.object({
  days: z.array(z.number().int()), plays: z.number().int(), games: z.number().int(),
  top: z.array(z.object({ game: z.string(), plays: z.number().int() })),
  streak: z.object({ len: z.number().int(), from: z.number().int(), to: z.number().int() }),
  bigDay: z.object({ day: z.number().int(), plays: z.number().int() }),
  topDaysPct: z.number(), topPlaysPct: z.number(),
  qm: z.object({ matches: z.number().int(), wins: z.number().int(), goals: z.number().int(), correct: z.number().int(), ms: z.number().nullable() }).nullable(),
  hours: z.number().nullable(), favHour: z.number().int().nullable(), favDow: z.number().int().nullable(),
  rival: z.object({ player: playerSchema, n: z.number().int(), w: z.number().int(), l: z.number().int() }).nullable(),
});
export const seasonRecapResponseSchema = z.object({
  enabled: z.boolean(),
  recap: z.object({
    season: z.number().int(),
    /** Not acknowledged yet: play it on this login. */
    shouldShow: z.boolean(),
    /** Inside the recap window: the story plays and can be watched again. */
    open: z.boolean(),
    opensAt: z.string().nullable(),
    closesAt: z.string().nullable(),
    seasonFrom: z.string(),
    seasonDays: z.number().int(),
    /** Every member who played the season, rounded down to the thousand (players never see an exact count). */
    playersRounded: z.number().int(),
    days: z.number().int(),
    plays: z.number().int(),
    tier: z.string().nullable(),
    rp: z.number().int().nullable(),
    story: storySchema.nullable(),
    awards: z.array(awardSchema),
    tots: totsSpotSchema.nullable(),
    boardTrophies: z.array(z.object({ id: z.string().uuid(), eventSlug: z.string(), place: z.number().int() })),
  }).nullable(),
});
export const seasonHonoursResponseSchema = z.object({
  enabled: z.boolean(),
  hidden: z.boolean(),
  seasons: z.array(z.object({ season: z.number().int(), from: z.string(), to: z.string(), awards: z.array(awardSchema), tots: totsSpotSchema.nullable() })),
});
export const seasonTeamResponseSchema = z.object({
  season: z.number().int(),
  spots: z.array(totsSpotSchema.extend({ player: playerSchema })),
});

/* ── reads ────────────────────────────────────────────────────────────── */

/**
 * Does `owner` keep their Collection from `viewer`? Their saved setting applies whatever the Season 3 profile switch
 * says (the season pages are new: they never fall back to "everyone can see").
 */
async function collectionHidden(viewerId: string, ownerId: string): Promise<boolean> {
  if (viewerId.toLowerCase() === ownerId.toLowerCase()) return false;
  const settings = await profileSettings(ownerId.toLowerCase());
  return !(await canView(viewerId, ownerId.toLowerCase(), settings.collectionVisibility));
}

interface PlayerRow { id: string; nickname: string | null; country: string | null; avatar_customization: Record<string, unknown> | null; visible: boolean }
async function players(viewerId: string, ids: string[]): Promise<Map<string, z.infer<typeof playerSchema>>> {
  const out = new Map<string, z.infer<typeof playerSchema>>();
  if (ids.length === 0) return out;
  const rows = await sql<PlayerRow[]>`
    SELECT u.id, u.nickname, u.country, u.avatar_customization,
           NOT (COALESCE(u.is_deleted, false) OR u.deleted_at IS NOT NULL OR COALESCE(u.is_banned, false) OR u.pending_deletion_at IS NOT NULL
                OR u.partner_slug IS NOT NULL OR coalesce(u.role, 'user') = 'partner_staff') AS visible
      FROM users u WHERE u.id = ANY(${ids}::uuid[])`;
  for (const r of rows) {
    const hidden = !r.visible || (await collectionHidden(viewerId, r.id));
    out.set(r.id, hidden
      ? { userId: null, nickname: null, country: null, avatar: null, private: true }
      : { userId: r.id, nickname: r.nickname, country: r.country, avatar: r.avatar_customization, private: false });
  }
  return out;
}
const privatePlayer = { userId: null, nickname: null, country: null, avatar: null, private: true };
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
const toAward = (a: { award_key: string; scope: string; params: Record<string, string | number> }) => ({
  award: a.award_key, group: AWARD_BY_KEY.get(a.award_key)?.group ?? 'medal', scope: a.scope, params: a.params,
});

async function awardsFor(season: number, userId: string) {
  const rows = await sql<Array<{ award_key: string; scope: string; params: Record<string, string | number> }>>`
    SELECT award_key, scope, params FROM season_awards WHERE season = ${season} AND user_id = ${userId} ORDER BY award_key, scope`;
  return rows.filter((r) => AWARD_BY_KEY.has(r.award_key)).map(toAward);
}
async function totsFor(season: number, userId: string) {
  const [t] = await sql<Array<{ slot: string; game_key: string; game_rank: number; params: Record<string, string | number> }>>`
    SELECT slot, game_key, game_rank, params FROM season_tots WHERE season = ${season} AND user_id = ${userId}`;
  return t ? { slot: t.slot, game: t.game_key, gameRank: t.game_rank, params: t.params } : null;
}

export async function recapFor(userId: string, now = new Date()): Promise<z.infer<typeof seasonRecapResponseSchema>> {
  if (!(await seasonRecapOn())) return { enabled: false, recap: null };
  const [row] = await sql<Array<{
    season: number; season_from: Date; totals: Record<string, number>; opens_at: Date | null; closes_at: Date | null;
    days: number; plays: number; tier: string | null; rp: number | null; story: Story | null; seen_at: Date | null;
  }>>`
    SELECT r.season, r.season_from, r.totals, r.opens_at, r.closes_at, s.days, s.plays, s.tier, s.rp, s.story, s.seen_at
      FROM season_award_runs r JOIN season_recaps s ON s.season = r.season AND s.user_id = ${userId}
     WHERE r.published_at IS NOT NULL ORDER BY r.season DESC LIMIT 1`;
  if (!row) return { enabled: true, recap: null };
  const open = !!row.opens_at && !!row.closes_at && now >= new Date(row.opens_at) && now < new Date(row.closes_at);
  let story: z.infer<typeof storySchema> | null = null;
  if (open && row.story) {
    const { rival, ...rest } = row.story;
    const who = rival ? (await players(userId, [rival.userId])).get(rival.userId) ?? privatePlayer : null;
    story = { ...rest, rival: rival && who ? { player: who, n: rival.n, w: rival.w, l: rival.l } : null };
  }
  const trophies = await sql<Array<{ id: string; event_slug: string; place: number }>>`
    SELECT id, event_slug, place FROM event_awards WHERE user_id = ${userId} AND event_slug LIKE ${`lb-s${row.season}-%`} ORDER BY place, event_slug`;
  return {
    enabled: true,
    recap: {
      season: row.season,
      shouldShow: row.seen_at === null,
      open,
      opensAt: iso(row.opens_at),
      closesAt: iso(row.closes_at),
      seasonFrom: new Date(row.season_from).toISOString(),
      seasonDays: Number(row.totals.seasonDays ?? 0),
      playersRounded: Math.floor(Number(row.totals.members ?? 0) / 1000) * 1000,
      days: row.days,
      plays: row.plays,
      tier: row.tier,
      rp: row.rp,
      story,
      awards: await awardsFor(row.season, userId),
      tots: await totsFor(row.season, userId),
      boardTrophies: trophies.map((t) => ({ id: t.id, eventSlug: t.event_slug, place: t.place })),
    },
  };
}

/** Acknowledges the caller's recap of that season and its board trophies (shown inside it). True when it changed. */
export async function markRecapSeen(userId: string, season: number, trophyIds: string[] = []): Promise<boolean> {
  return sql.begin(async (tx) => {
    const q = tx as unknown as typeof sql;
    // Only a published recap the caller has; its board trophies are acknowledged with it, never on their own.
    const [mine] = await q<Array<{ seen: boolean }>>`
      SELECT s.seen_at IS NOT NULL AS seen FROM season_recaps s JOIN season_award_runs r ON r.season = s.season AND r.published_at IS NOT NULL
       WHERE s.season = ${season} AND s.user_id = ${userId} FOR UPDATE OF s`;
    // Already acknowledged: nothing more (a trophy that arrived since keeps its own ceremony).
    if (!mine || mine.seen) return false;
    await q`UPDATE season_recaps SET seen_at = now() WHERE season = ${season} AND user_id = ${userId} AND seen_at IS NULL`;
    if (trophyIds.length) {
      await q`UPDATE event_awards SET seen_at = now() WHERE user_id = ${userId} AND seen_at IS NULL AND id = ANY(${trophyIds}::uuid[]) AND event_slug LIKE ${`lb-s${season}-%`}`;
    }
    return true;
  });
}

export async function honoursFor(viewerId: string, userId: string): Promise<z.infer<typeof seasonHonoursResponseSchema>> {
  if (!(await seasonRecapOn())) return { enabled: false, hidden: false, seasons: [] };
  const [target] = await sql<Array<{ banned: boolean }>>`SELECT COALESCE(is_banned, false) AS banned FROM users WHERE id = ${userId}`;
  if (target?.banned && viewerId.toLowerCase() !== userId.toLowerCase()) return { enabled: true, hidden: true, seasons: [] };
  if (await collectionHidden(viewerId, userId)) return { enabled: true, hidden: true, seasons: [] };
  const runs = await sql<Array<{ season: number; season_from: Date; season_to: Date }>>`
    SELECT r.season, r.season_from, r.season_to FROM season_award_runs r
     WHERE r.published_at IS NOT NULL AND EXISTS (SELECT 1 FROM season_awards a WHERE a.season = r.season AND a.user_id = ${userId})
     ORDER BY r.season DESC`;
  const seasons = [];
  for (const r of runs) {
    seasons.push({ season: r.season, from: new Date(r.season_from).toISOString(), to: new Date(r.season_to).toISOString(), awards: await awardsFor(r.season, userId), tots: await totsFor(r.season, userId) });
  }
  return { enabled: true, hidden: false, seasons };
}

export async function teamFor(viewerId: string, season: number): Promise<z.infer<typeof seasonTeamResponseSchema> | null> {
  const [run] = await sql<Array<{ season: number }>>`SELECT season FROM season_award_runs WHERE season = ${season} AND published_at IS NOT NULL`;
  if (!run) return null;
  const rows = await sql<Array<{ slot: string; user_id: string; game_key: string; game_rank: number; params: Record<string, string | number> }>>`
    SELECT slot, user_id, game_key, game_rank, params FROM season_tots WHERE season = ${season}`;
  const who = await players(viewerId, rows.map((r) => r.user_id));
  return {
    season,
    spots: rows.map((r) => ({ slot: r.slot, game: r.game_key, gameRank: r.game_rank, params: r.params, player: who.get(r.user_id) ?? privatePlayer })),
  };
}

/* ── controller ───────────────────────────────────────────────────────── */

const featureOff = () => new AppError('Season recap is off', 404, ErrorCode.FEATURE_DISABLED);

export const seasonAwardsController = {
  async myRecap(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await recapFor(req.user!.id));
  },
  async markSeen(req: Request, res: Response): Promise<void> {
    const { season } = req.validated.params as SeasonParam;
    const { trophyIds } = recapSeenBodySchema.parse(req.body ?? {});
    if (!(await seasonRecapOn())) throw featureOff();
    res.json({ acknowledged: await markRecapSeen(req.user!.id, season, trophyIds) });
  },
  async honours(req: Request, res: Response): Promise<void> {
    const { userId } = req.validated.params as UserIdParam;
    await usersService.assertPublicUserVisible(userId);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await honoursFor(req.user!.id, userId.toLowerCase()));
  },
  async team(req: Request, res: Response): Promise<void> {
    const { season } = req.validated.params as SeasonParam;
    if (!(await seasonRecapOn())) throw featureOff();
    const team = await teamFor(req.user!.id, season);
    if (!team) throw new AppError('No Team of the Season for this season', 404, ErrorCode.NOT_FOUND);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(team);
  },
};

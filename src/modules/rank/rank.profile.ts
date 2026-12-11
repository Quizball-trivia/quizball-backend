import { z } from 'zod';
import { AppError, ErrorCode } from '../../core/errors.js';
import { assertProfileEnabled, canView, profileSettings, type Visibility } from '../profile-items/profile-privacy.js';
import { usersRepo } from '../users/users.repo.js';
import { usersService } from '../users/users.service.js';
import { PLACEMENT_GAMES } from './rank.formula.js';
import { RANKED_GAMES } from './rank.games.js';
import { rankLayerReady } from './rank.db.js';
import { rankRepo } from './rank.repo.js';
import { gameStanding, rankService, type GameStanding } from './rank.service.js';

export const userGamesParams = z.object({ id: z.string().uuid() });
/** A finished season's number (the open season's, or none: the open season). */
export const userGamesQuery = z.object({ season: z.coerce.number().int().min(1).max(10_000).optional() });

export interface UserGamesResponse {
  /** The caller this answer was decided for (a client drops an answer that was read for a previous account). */
  viewerId: string;
  visibility: Visibility;
  visible: boolean;
  /** The season these standings are of; null when there is none to show. */
  season: number | null;
  games: GameStanding[];
}

/**
 * A player's per-game standings (GET /rank/users/:id/games), for their profile. Who may see them follows the profile's
 * Stats visibility and the Collection read's target rules (a hidden or inactive player is not found; a banned one shows
 * nothing to others). Without `seasonNumber` (or with the open one's): every game whose ranked queue is open now, played
 * or not; a finished season: the games the player has a rating in.
 */
export async function userGameStandings(viewerId: string, rawUserId: string, seasonNumber?: number): Promise<UserGamesResponse> {
  assertProfileEnabled();
  const userId = rawUserId.toLowerCase();
  const own = viewerId === userId;
  if (!own) await usersService.assertPublicUserVisible(userId);
  const user = await usersRepo.getById(userId);
  if (!user) throw new AppError('User not found', 404, ErrorCode.NOT_FOUND);
  const { statsVisibility: visibility } = await profileSettings(userId);
  if ((user.is_banned && !own) || !(await canView(viewerId, userId, visibility))) return { viewerId, visibility, visible: false, season: null, games: [] };
  const empty: UserGamesResponse = { viewerId, visibility, visible: true, season: null, games: [] };
  if (!(await rankLayerReady())) return empty;

  const open = await rankRepo.openSeason();
  const current = seasonNumber === undefined || seasonNumber === open?.number;
  const season = current ? open : await rankRepo.seasonByNumber(seasonNumber);
  let gameKeys = !season ? [] : current ? (await rankService.state()).games : Object.keys(RANKED_GAMES);
  if (!season || gameKeys.length === 0) return empty;

  const ratings = new Map((await rankRepo.ratingsOf(userId, season.id)).map((r) => [r.game_key, r]));
  // A finished season lists only what was played in it.
  if (season.status === 'closed') gameKeys = gameKeys.filter((key) => ratings.has(key));
  const placed = gameKeys.filter((key) => (ratings.get(key)?.placement_played ?? 0) >= PLACEMENT_GAMES);
  const positions = await rankRepo.positions(placed, season.id, userId);
  return {
    viewerId,
    visibility,
    visible: true,
    season: season.number,
    games: gameKeys.map((key) => gameStanding(key, season.number, ratings.get(key) ?? null, positions.get(key) ?? null)),
  };
}

import { declaredGames, declares, GATED_LOBBY_GAMES } from '../../realtime/client-games.js';
import type { Request, Response } from 'express';
import { lobbiesService } from './lobbies.service.js';
import { describeInviteRoom } from './invite-room-info.js';
import type { InviteRoomParam, ListPublicLobbiesQuery } from './lobbies.schemas.js';

/**
 * Lobbies controller.
 * Translates HTTP <-> Service calls. NO business logic.
 * Controllers read ONLY req.validated.* (never req.body directly).
 */
export const lobbiesController = {
  /**
   * GET /api/v1/lobbies/public
   * List public lobbies.
   */
  async listPublic(req: Request, res: Response): Promise<void> {
    const query = req.validated.query as ListPublicLobbiesQuery;

    // Rooms of a gated game are left out in the query (before the limit) unless the page declares it.
    const games = declaredGames(query.games?.split(','));
    const items = await lobbiesService.listPublicLobbies({
      limit: query.limit,
      joinableOnly: query.joinableOnly,
      hideRoomGames: GATED_LOBBY_GAMES.filter((game) => !declares({ games }, game)),
    });
    res.json({ items });
  },

  /**
   * GET /api/v1/lobbies/invite/:code
   * Who made the room and which game it plays.
   */
  async inviteRoom(req: Request, res: Response): Promise<void> {
    const { code } = req.validated.params as InviteRoomParam;
    res.set('Cache-Control', 'private, no-store').json(await describeInviteRoom(code.toUpperCase()));
  },
};

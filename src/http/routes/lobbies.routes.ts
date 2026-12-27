import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { guestHttpBudget } from '../middleware/guest-http-budget.js';
import { ipBucket } from './guest.routes.js';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.js';
import {
  inviteRoomParamSchema,
  lobbiesController,
  listPublicLobbiesQuerySchema,
} from '../../modules/lobbies/index.js';

const router = Router();

/**
 * GET /api/v1/lobbies/public
 * List public lobbies. Public by nature: the handler reads no caller and the
 * blanket auth 401'd every logged-out visitor of the friend-lobby browser
 * (189 errors on 2026-09-26 alone — the top API error after the identical
 * hall-of-fame fix in #745/#746). Optional auth still populates req.user.
 */
router.get(
  '/public',
  optionalAuthMiddleware,
  validate({ query: listPublicLobbiesQuerySchema }),
  lobbiesController.listPublic
);

/**
 * GET /api/v1/lobbies/invite/:code
 * What the invite page tells someone who has only the link: who invites them and to which game. Never ids or members.
 */
router.get(
  '/invite/:code',
  guestHttpBudget('invite-room', 600, ipBucket),
  validate({ params: inviteRoomParamSchema }),
  lobbiesController.inviteRoom
);

router.use(authMiddleware);

export const lobbiesRoutes = router;

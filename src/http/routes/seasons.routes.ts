import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { seasonAwardsController, seasonParamSchema } from '../../modules/season-awards/season-awards.api.js';

const router = Router();
router.use(authMiddleware);

/**
 * GET /api/v1/seasons/:season/team
 * Team of the Season (published seasons only); members who hide their Collection from the viewer show as private.
 */
router.get('/:season/team', validate({ params: seasonParamSchema }), seasonAwardsController.team);

export const seasonsRoutes = router;

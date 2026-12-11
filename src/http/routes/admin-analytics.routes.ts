import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';
import { analyticsBoardController } from '../../modules/analytics-board/index.js';
import { tileParamsSchema, tileQuerySchema, tilesBatchQuerySchema } from '../../modules/analytics-board/analytics-board.controller.js';
import { personsQuerySchema } from '../../modules/analytics-board/analytics-board.persons.js';
import { personEventsQuerySchema, personParamsSchema } from '../../modules/analytics-board/analytics-board.person.js';

const router = Router();

router.use(authMiddleware, requireRole('admin'));

/** CMS Analytics: PostHog-style dashboards answered from the database, and the Persons catalog. */
router.get('/tiles', analyticsBoardController.list);
router.get('/tiles/batch', validate({ query: tilesBatchQuerySchema }), analyticsBoardController.tilesBatch);
router.get('/tiles/:id', validate({ params: tileParamsSchema, query: tileQuerySchema }), analyticsBoardController.tile);
router.get('/persons', validate({ query: personsQuerySchema }), analyticsBoardController.persons);
router.get('/persons/:kind/:id', validate({ params: personParamsSchema }), analyticsBoardController.person);
router.get('/persons/:kind/:id/events', validate({ params: personParamsSchema, query: personEventsQuerySchema }), analyticsBoardController.personEvents);

export const adminAnalyticsRoutes = router;

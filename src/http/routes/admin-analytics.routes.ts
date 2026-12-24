import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requireRole } from '../middleware/require-role.js';
import { validate } from '../middleware/validate.js';
import { analyticsBoardController } from '../../modules/analytics-board/index.js';
import { tileParamsSchema, tileQuerySchema, tilesBatchQuerySchema } from '../../modules/analytics-board/analytics-board.controller.js';
import { personsQuerySchema } from '../../modules/analytics-board/analytics-board.persons.js';
import { personEventsQuerySchema, personParamsSchema } from '../../modules/analytics-board/analytics-board.person.js';
import { appHealthController } from '../../modules/app-telemetry/app-health.controller.js';
import {
  groupParamsSchema, groupQuerySchema, groupsQuerySchema, groupStateBodySchema, overviewQuerySchema, sessionParamsSchema, sessionsQuerySchema,
  versionsQuerySchema,
} from '../../modules/app-telemetry/app-health.schemas.js';

const router = Router();

router.use(authMiddleware, requireRole('admin'));

/** CMS Analytics: PostHog-style dashboards answered from the database, and the Persons catalog. */
router.get('/tiles', analyticsBoardController.list);
router.get('/tiles/batch', validate({ query: tilesBatchQuerySchema }), analyticsBoardController.tilesBatch);
router.get('/tiles/:id', validate({ params: tileParamsSchema, query: tileQuerySchema }), analyticsBoardController.tile);
router.get('/persons', validate({ query: personsQuerySchema }), analyticsBoardController.persons);
router.get('/persons/:kind/:id', validate({ params: personParamsSchema }), analyticsBoardController.person);
router.get('/persons/:kind/:id/events', validate({ params: personParamsSchema, query: personEventsQuerySchema }), analyticsBoardController.personEvents);

/** App health: what players do in the mobile app and what goes wrong there. */
router.get('/app-health/overview', validate({ query: overviewQuerySchema }), appHealthController.overview);
router.get('/app-health/versions', validate({ query: versionsQuerySchema }), appHealthController.versions);
router.get('/app-health/problems', validate({ query: groupsQuerySchema }), appHealthController.groups);
router.get('/app-health/problems/:fingerprint', validate({ params: groupParamsSchema, query: groupQuerySchema }), appHealthController.group);
router.put('/app-health/problems/:fingerprint/state', validate({ params: groupParamsSchema, body: groupStateBodySchema }), appHealthController.setGroupState);
router.get('/app-health/sessions', validate({ query: sessionsQuerySchema }), appHealthController.sessions);
router.get('/app-health/sessions/:id', validate({ params: sessionParamsSchema }), appHealthController.session);

export const adminAnalyticsRoutes = router;

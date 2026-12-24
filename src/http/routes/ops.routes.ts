import { Router } from 'express';
import { validate } from '../middleware/index.js';
import { appHealthController } from '../../modules/app-telemetry/app-health.controller.js';
import { opsController, requireOpsToken } from '../../modules/ops/ops.controller.js';
import { clueGuessQuerySchema, dailyReportEmailSchema } from '../../modules/ops/ops.schemas.js';

const router = Router();

/**
 * POST /api/v1/internal/ops/daily-report
 * Relays the scheduled morning ops/health report to Resend.
 * Auth: shared secret in the `x-ops-report-token` header (not user JWT) — this
 * is a machine-to-machine endpoint called by the scheduled report agent.
 */
router.post(
  '/daily-report',
  validate({ body: dailyReportEmailSchema }),
  opsController.sendDailyReport,
);

/**
 * GET /api/v1/internal/ops/clue-guesses
 * Recent free-text clue guess evaluations for the "correct answers marked
 * WRONG" root-cause session. Requires questionId, userId or matchId.
 * Auth: same `x-ops-report-token` shared secret as the report relay.
 */
router.get(
  '/clue-guesses',
  validate({ query: clueGuessQuerySchema }),
  opsController.listClueGuesses,
);

/**
 * GET /api/v1/internal/ops/app-health-alerts
 * What the monitor should send about the mobile app: a new crash at its third player, or too many sessions ending in
 * one. Each alert carries a key; a key already sent is not sent again.
 */
router.get('/app-health-alerts', requireOpsToken, appHealthController.alerts);

export const opsRoutes = router;

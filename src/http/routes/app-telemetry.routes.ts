import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { config } from '../../core/config.js';
import { AppError, ErrorCode, NotFoundError, RateLimitError } from '../../core/errors.js';
import { bucketIp } from '../../core/ip-bucket.js';
import { localCountry } from '../../core/local-country.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { selectAuthToken } from '../middleware/auth.js';
import { appTelemetryService } from '../../modules/app-telemetry/app-telemetry.service.js';
import { spendBudget } from '../../modules/app-telemetry/app-telemetry.budget.js';
import { fitsLimits, telemetrySchema, type Telemetry } from '../../modules/app-telemetry/app-telemetry.schemas.js';

/**
 * POST /api/v1/app/telemetry: steps and problems from the mobile app (docs/app-telemetry/CONTRACT.md in the workspace).
 * Mounted ahead of the /api/v1 per-IP limiter and the app-wide body parsers: it has its own of both, so a crowd behind
 * one mobile address can neither lose its telemetry to the game's limit nor use that limit up.
 */

/** A phone sends about once a minute, and up to 20 kept batches in a row when it is back online. */
export const MAX_PER_INSTALL_PER_MINUTE = 60;
/** Whole towns share one mobile address. */
export const MAX_PER_IP_PER_MINUTE = 1_800;
const BODY_LIMIT = '96kb';

const tooMany = (_req: Request, _res: Response, next: NextFunction) => next(new RateLimitError());
const perIp = rateLimit({
  windowMs: 60_000, max: MAX_PER_IP_PER_MINUTE, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => bucketIp(req.ip), handler: tooMany,
});
const perInstall = rateLimit({
  windowMs: 60_000, max: MAX_PER_INSTALL_PER_MINUTE, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => (req.validated.body as Telemetry).session.install, handler: tooMany,
});

/** Off is 404, never 204: the app then stays quiet until its next start instead of handing over what nobody keeps. */
function whenOn(_req: Request, _res: Response, next: NextFunction): void {
  next(config.APP_TELEMETRY_ENABLED === false ? new NotFoundError('Telemetry is off') : undefined);
}

/** The contract promises 400 (drop it), where the shared validator answers 422. */
function parse(req: Request, _res: Response, next: NextFunction): void {
  if (!fitsLimits(req.body)) {
    next(new AppError('Invalid telemetry batch', 400, ErrorCode.BAD_REQUEST));
    return;
  }
  const result = telemetrySchema.safeParse(req.body);
  if (!result.success) {
    const where = result.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.')}: ${issue.code}`);
    next(new AppError('Invalid telemetry batch', 400, ErrorCode.BAD_REQUEST, { where }));
    return;
  }
  req.validated = { body: result.data };
  next();
}

function edgeCountry(req: Request): string | null {
  const header = req.get('cf-ipcountry')?.toUpperCase();
  if (header && /^[A-Z]{2}$/.test(header) && header !== 'XX') return header;
  return localCountry(resolveTrustedClientIp(req));
}

const router = Router();

router.post('/', whenOn, perIp, express.json({ limit: BODY_LIMIT }), parse, perInstall, (req, res, next) => {
  const body = req.validated.body as Telemetry;
  // A chunked or compressed body has no usable content-length: count what will be held in memory.
  const bytes = Buffer.byteLength(JSON.stringify(req.body));
  if (!spendBudget(bucketIp(req.ip), bytes, body.problems.some((p) => p.fatal))) {
    next(new RateLimitError());
    return;
  }
  appTelemetryService.receive(body, { token: selectAuthToken(req.headers.authorization, null), country: edgeCountry(req), bytes })
    .then(() => res.status(204).end(), next);
});

export const appTelemetryRoutes = router;

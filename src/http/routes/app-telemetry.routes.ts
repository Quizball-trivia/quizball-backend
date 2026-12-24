import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { config } from '../../core/config.js';
import { AppError, ErrorCode, NotFoundError, RateLimitError } from '../../core/errors.js';
import { bucketIp } from '../../core/ip-bucket.js';
import { localCountry } from '../../core/local-country.js';
import { resolveTrustedClientIp } from '../client-ip.js';
import { selectAuthToken } from '../middleware/auth.js';
import { appTelemetryService } from '../../modules/app-telemetry/app-telemetry.service.js';
import { PROBLEM_COST, refundBudget, spendBudget } from '../../modules/app-telemetry/app-telemetry.budget.js';
import { fitsLimits, MAX_PROBLEMS, telemetrySchema, type Telemetry } from '../../modules/app-telemetry/app-telemetry.schemas.js';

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

const addressOf = (req: Request) => bucketIp(resolveTrustedClientIp(req) ?? req.ip);
const tooMany = (_req: Request, _res: Response, next: NextFunction) => next(new RateLimitError());
const perIp = rateLimit({
  windowMs: 60_000, max: MAX_PER_IP_PER_MINUTE, standardHeaders: true, legacyHeaders: false,
  keyGenerator: addressOf, handler: tooMany,
});
const perInstall = rateLimit({
  windowMs: 60_000, max: MAX_PER_INSTALL_PER_MINUTE, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => (req.validated.body as Telemetry).session.install, handler: tooMany,
});

/** Off is 404, never 204: the app then stays quiet until its next start instead of handing over what nobody keeps. */
function whenOn(_req: Request, _res: Response, next: NextFunction): void {
  next(config.APP_TELEMETRY_ENABLED === false ? new NotFoundError('Telemetry is off') : undefined);
}

// The size as sent and unpacked: a chunked or compressed body has no usable content-length.
const sizes = new WeakMap<object, number>();
const measure = (req: object, _res: unknown, body: Buffer) => { sizes.set(req, body.length); };
const sizeOf = (req: Request) => sizes.get(req) ?? 0;
const problemsOf = (req: Request): unknown[] => {
  const problems = (req.body as { problems?: unknown } | undefined)?.problems;
  return Array.isArray(problems) ? problems : [];
};
const spentAt = new WeakMap<object, number>();
const costOf = (req: Request) => sizeOf(req) + Math.min(problemsOf(req).length, MAX_PROBLEMS) * PROBLEM_COST;

/** Before the body is read any closer: that is the work an address must not be able to buy without end. */
function withinBudget(req: Request, _res: Response, next: NextFunction): void {
  const fatal = problemsOf(req).some((p) => (p as { fatal?: unknown } | null)?.fatal === true);
  const now = Date.now();
  spentAt.set(req, now);
  next(spendBudget(addressOf(req), costOf(req), fatal, now) ? undefined : new RateLimitError());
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

router.post('/', whenOn, perIp, express.json({ limit: BODY_LIMIT, verify: measure }), withinBudget, parse, perInstall, (req, res, next) => {
  const body = req.validated.body as Telemetry;
  appTelemetryService.receive(body, { token: selectAuthToken(req.headers.authorization, null), ip: addressOf(req), country: edgeCountry(req), bytes: sizeOf(req) })
    .then(() => res.status(204).end(), (error) => {
      if (error instanceof AppError && error.statusCode === 503) refundBudget(addressOf(req), costOf(req), spentAt.get(req)!);
      next(error);
    });
});

export const appTelemetryRoutes = router;

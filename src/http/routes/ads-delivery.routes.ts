import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { RateLimitError } from '../../core/errors.js';
import { adsClientAddress, adsController } from '../../modules/ads/index.js';

/**
 * GET /api/v1/ads/serve and POST /api/v1/ads/events: what the game shows and what it reports back.
 *
 * Mounted ahead of the /api/v1 per-IP limiter and the app-wide body parsers, like the analytics relay and the app
 * telemetry: every match asks `serve` and reports to `events`, and a whole town can sit behind one mobile address, so
 * under the game's own limit these would lose their counts and use up the budget gameplay needs. They carry their own
 * limits instead. Those are sized for crowds and are not the fraud control: that is the signed serve token and the
 * per-address, per-line caps inside the module.
 *
 * Neither touches the database on the way in: no sign-in, and the country comes from the edge header or the bundled
 * country table, never from an outbound lookup.
 */
const router = Router();

/** Whole towns share one mobile address: a match is one `serve` and a handful of reports. */
export const SERVE_PER_IP_PER_MINUTE = 1_200;
export const EVENTS_PER_IP_PER_MINUTE = 1_800;
const EVENTS_BODY_LIMIT = '16kb';

const servePerIp = rateLimit({
  windowMs: 60_000, max: SERVE_PER_IP_PER_MINUTE, standardHeaders: true, legacyHeaders: false,
  keyGenerator: adsClientAddress,
  handler: (_req: Request, _res: Response, next: NextFunction) => next(new RateLimitError()),
});
// Over the limit, too big, or not JSON: the same empty 204 as everyone else, and the report is dropped.
const eventsPerIp = rateLimit({
  windowMs: 60_000, max: EVENTS_PER_IP_PER_MINUTE, standardHeaders: false, legacyHeaders: false,
  keyGenerator: adsClientAddress,
  handler: (_req: Request, res: Response) => { res.status(204).end(); },
});
// sendBeacon posts text/plain.
const eventsBody = express.json({ limit: EVENTS_BODY_LIMIT, type: ['application/json', 'text/plain'] });
const parseQuietly = (req: Request, res: Response, next: NextFunction): void => eventsBody(req, res, (error?: unknown) => {
  if (error) res.status(204).end();
  else next();
});

router.get('/serve', servePerIp, adsController.serve);
router.post('/events', eventsPerIp, parseQuietly, adsController.events);

export const adsDeliveryRoutes = router;

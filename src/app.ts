import 'express-async-errors';
import { checkoutConfigured } from './modules/store/stripe-mode.js';
import express, { Express } from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { constants as zlibConstants } from 'node:zlib';
import cors from 'cors';
import { NATIVE_ORIGIN } from './http/native-origin.js';
import rateLimit from 'express-rate-limit';
import { pinoHttp, type Options } from 'pino-http';
import type { IncomingMessage } from 'node:http';
import cookieParser from 'cookie-parser';

import { observeGameplay, gameplayParsed } from './http/middleware/gameplay-timing.js';
import { config } from './core/config.js';
import { logger } from './core/logger.js';
import { AuthorizationError } from './core/errors.js';
import { isPreviewOrigin } from './core/preview-origin.js';
import { analyticsMiddleware } from './http/middleware/analytics.middleware.js';
import { createStoreWebhookRouter, stripe as storeStripe } from './modules/store/index.js';
import {
  requestIdMiddleware,
  errorHandler,
  notFoundHandler,
} from './http/middleware/index.js';
import { routes } from './http/routes/index.js';
import { analyticsRelayRoutes } from './http/routes/analytics-relay.routes.js';
import { appTelemetryRoutes } from './http/routes/app-telemetry.routes.js';
import { adsDeliveryRoutes } from './http/routes/ads-delivery.routes.js';
import { mountRouteBodyParsers } from './http/route-body-parsers.js';
import { loggedPath } from './http/logged-path.js';

export const COMPRESSION_OPTIONS: compression.CompressionOptions = {
  threshold: 1024,
  brotli: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } },
};

/**
 * Create and configure the Express application.
 */
export function createApp(observe?: import("express").RequestHandler): Express {
  const app = express();
  if (config.REAL_MONEY_ENABLED && !checkoutConfigured()) {
    logger.warn('Stripe checkout settings are incomplete or incompatible with this environment. New sales are disabled.');
  }

  // Trust exactly the ingress hop in front of the app. `true` trusts arbitrary
  // caller-supplied X-Forwarded-For chains and lets attackers rotate req.ip,
  // bypassing our per-IP rate limit. Supabase forwarding separately uses only
  // Railway's documented X-Real-IP header (see http/client-ip.ts).
  app.set('trust proxy', 1);

  // Security headers
  if (observe) app.use(observe);
  app.use(helmet());

  // Railway's edge served our JSON uncompressed to gzip/br-accepting clients
  // (measured against staging 2026-08-18), so without this the 10-30KB list
  // endpoints ship raw. Streaming responses opt out via their existing
  // Cache-Control: no-transform header.
  app.use(compression(COMPRESSION_OPTIONS));

  // CORS with multi-origin support
  const allowedOrigins = (config.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  // Any first-party subdomain is implicitly trusted: adding cms.quizball.io in
  // Vercel silently broke CMS login with a CORS 403 because the env allowlist
  // only knew the old domain (2026-09-09). The env var still covers
  // non-quizball origins (local dev, preview deploys).
  const FIRST_PARTY_ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)*quizball\.io$/;
  const nativeCors = cors({ origin: NATIVE_ORIGIN, credentials: false, maxAge: 7200 });
  const browserCors = cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (like mobile apps or curl)
        if (!origin || allowedOrigins.includes(origin) || FIRST_PARTY_ORIGIN.test(origin) || isPreviewOrigin(origin)) {
          callback(null, true);
        } else {
          callback(new AuthorizationError('CORS origin not allowed'));
        }
      },
      credentials: true,
      // Cache preflight verdicts client-side. Without this browsers fall back
      // to the spec default of 5 seconds, so nearly every authorized API call
      // pays an extra OPTIONS round trip. 7200s is Chromium's hard cap.
      maxAge: 7200,
    });
  app.use((req, res, next) => {
    if (req.headers.origin !== NATIVE_ORIGIN) return browserCors(req, res, next);
    if (req.headers.cookie) return next(new AuthorizationError('Native requests cannot use cookies'));
    return nativeCors(req, res, next);
  });

  // Cookie parsing (for httpOnly auth cookies)
  app.use(cookieParser());

  app.use(requestIdMiddleware);
  app.use(observeGameplay);

  // Request Logging (pino-http with our logger)
  const httpLoggerOptions: Options = {
    logger,
    // Don't log health checks to reduce noise
    autoLogging: {
      // Deploy readiness answers expected 503s while a new replica warms: not errors, not worth an access log.
      ignore: (req: IncomingMessage) => req.url === '/health' || req.url === '/health/ready',
    },
    // Cleaner log messages: "POST /api/v1/auth/login 200 (123ms)"
    customSuccessMessage: (req, res, responseTime) => {
      return `${req.method} ${loggedPath(req.url)} ${res.statusCode} (${Math.round(responseTime as number)}ms)`;
    },
    customErrorMessage: (req, res, err) => {
      return `${req.method} ${loggedPath(req.url)} ${res.statusCode} - ${err.message}`;
    },
    // Successful access logs are high-cardinality telemetry, not operational
    // events. At a few hundred RPS, logging every 2xx at info level exhausted
    // Railway's bounded log stream and hid the errors needed to diagnose a
    // stalled ranked match. Keep them available at debug locally, while 4xx
    // and 5xx responses remain visible in staging/prod.
    customLogLevel: (_req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'debug';
    },
    // Attach user info to every request log
    customProps: (req) => {
      const expressReq = req as unknown as import('express').Request;
      if (expressReq.user) {
        return { userId: expressReq.user.id, userRole: expressReq.user.role };
      }
      return {};
    },
    // Don't include req/res/responseTime objects in logs - already in message
    serializers: {
      req: () => undefined,
      res: () => undefined,
    },
    // Suppress responseTime attribute - we include it in the log message instead
    customAttributeKeys: {
      responseTime: undefined,
    },
  };
  app.use(pinoHttp(httpLoggerOptions));

  // Analytics tracking (PostHog)
  app.use(analyticsMiddleware);

  // Stripe webhook must be registered before /api/v1 rate limiter and body parsers.
  if (storeStripe && config.STRIPE_WEBHOOK_SECRET &&
      (config.NODE_ENV === 'local' || config.STRIPE_WEBHOOK_SECRET.startsWith('whsec_'))) {
    app.use(createStoreWebhookRouter(storeStripe));
  }

  // Web analytics relay: before the per-IP /api/v1 limiter (all its traffic comes from a few relay IPs; it limits per
  // visitor itself) and before the app-wide body parsers (its own 64 kB parser).
  app.use('/api/v1/e', analyticsRelayRoutes);

  // Mobile app telemetry: like the relay, its own limits and its own 96 kB parser.
  app.use('/api/v1/app/telemetry', appTelemetryRoutes);

  // QuizBall Ads serving and delivery reports: asked and sent by every match, so their own limits and 16 kB parser too.
  // Everything else under /api/v1/ads falls through to the routes below.
  app.use('/api/v1/ads', adsDeliveryRoutes);

  // Rate Limiting (disabled in development)
  if (process.env.NODE_ENV !== 'development') {
    // Load-test bypass: skip the limiter only when a NON-PROD env secret is set
    // and the request presents the matching header. Prod can never bypass — the
    // token is ignored when NODE_ENV==='prod', so a leaked header is inert there.
    const chaosBypassToken =
      config.NODE_ENV !== 'prod' ? config.CHAOS_BYPASS_TOKEN : undefined;
    const skipForChaos = (req: express.Request): boolean =>
      Boolean(chaosBypassToken) && req.get('x-chaos-bypass') === chaosBypassToken;
    if (chaosBypassToken) {
      logger.warn(
        'CHAOS_BYPASS_TOKEN is set — rate limiting can be bypassed via x-chaos-bypass header (non-prod only).'
      );
    }

    // General API Rate Limiting
    const apiLimiter = rateLimit({
      windowMs: 60 * 1000, // 1 minute
      max: 300, // 300 requests per window per IP
      standardHeaders: true,
      legacyHeaders: false,
      // Name suggestions and practice sets answer from memory and have a limit of their own: a school must not use up everyone's.
      skip: (req) => skipForChaos(req) || (req.method === 'GET' && (req.path === '/football-grid/suggest' || req.path.startsWith('/practice-sets/'))),
      message: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please try again later',
        details: null,
        request_id: null,
      },
    });
    app.use('/api/v1', apiLimiter);

    // Stricter Rate Limiting for auth routes. Georgian mobile carriers NAT many
    // users behind one public IP, so a creator stream drove a whole audience
    // into this shared bucket (2026-08-31: 26 x 429 in one minute, surfacing to
    // users as "verification failed"). Per-IP stays as abuse protection; the
    // ceiling is sized for a crowd arriving at once.
    const authLimiter = rateLimit({
      windowMs: 15 * 60 * 1000, // 15 minutes
      max: config.RATE_LIMIT_AUTH_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      skip: skipForChaos,
      message: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many auth requests, please try again later',
        details: null,
        request_id: null,
      },
    });
    app.use('/api/v1/auth', authLimiter);

    // Tight limiter for the public feedback endpoint to deter spam (it relays
    // to email). A handful of submissions per 10 min per IP is plenty.
    const feedbackLimiter = rateLimit({
      windowMs: 10 * 60 * 1000, // 10 minutes
      max: 5, // 5 submissions per window per IP
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => req.path === '/season3' || req.path.startsWith('/season3/') || skipForChaos(req),
      message: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many feedback submissions, please try again later',
        details: null,
        request_id: null,
      },
    });
    app.use('/api/v1/feedback', feedbackLimiter);
  }

  // Disable ETag caching in development (forces fresh responses)
  if (process.env.NODE_ENV === 'development') {
    app.set('etag', false);
  }

  // Body Parsing. Partner bodies are a few hundred bytes; parsed first so the app-wide limit never applies to them.
  app.use(['/partner', '/partner-admin'], express.json({ limit: '64kb' }), express.urlencoded({ extended: false, limit: '64kb' }));
  // A Conexiones move is a run id, a version and four tile ids.
  app.use('/api/v1/conexiones', express.json({ limit: '4kb' }), express.urlencoded({ extended: false, limit: '4kb' }));
  // Larger bodies and the raw body only on the routes that need them, each behind its own caller check.
  mountRouteBodyParsers(app);
  // The limit applies to the decoded size, so a small gzip body cannot inflate past it.
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '100kb' }));

  // Routes
  app.use(gameplayParsed);
  app.use(routes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

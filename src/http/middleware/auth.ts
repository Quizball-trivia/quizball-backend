import type { Request, Response, NextFunction } from 'express';
import { CLIENT_PLATFORM_HEADER, parseClientPlatform } from '../../core/client-platform.js';
import { AppError, AuthenticationError, AuthorizationError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { detectCountryFromRequest } from '../../core/geo.js';
import { getAuthProvider } from '../../modules/auth/index.js';
import { usersService } from '../../modules/users/index.js';
import { markGameplay } from '../../core/request-context.js';
import { isPartnerToken } from '../../modules/partners/partner-token.js';
import { isLocalEditor, isLocalEditorAllowedRoute } from '../../modules/harness/local-editor.js';
import {
  CAMPAIGN_ATTRIBUTION_HEADER,
  parseCampaignAttribution,
} from '../../core/campaign-attribution.js';
import {
  UTM_ATTRIBUTION_HEADER,
  parseUtmAttribution,
} from '../../core/utm-attribution.js';

/**
 * Extract bearer token from Authorization header.
 */
function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return null;
  }

  return parts[1];
}

function extractCookieToken(cookieToken: unknown): string | null {
  if (typeof cookieToken !== 'string') return null;
  return cookieToken.trim() || null;
}

export function selectAuthToken(authHeader: string | undefined, cookieToken: unknown): string | null {
  const bearerToken = extractBearerToken(authHeader);
  return bearerToken ?? extractCookieToken(cookieToken);
}

/**
 * Partner staff are CMS principals, not players: they may use the partner admin API and read their own account
 * (the CMS reads `role` from it), nothing else.
 */
export function isStaffAllowedRoute(method: string, originalUrl: string): boolean {
  const path = originalUrl.split('?')[0].replace(/\/+$/, '');
  return path.startsWith('/partner-admin/v1/') || (method === 'GET' && path === '/api/v1/users/me');
}

/**
 * Verify a Supabase JWT and attach req.user + req.identity.
 *
 * 1. Refuse partner tokens outright (they are never sent to Supabase; only /partner/v1 accepts them)
 * 2. Verify JWT → get AuthIdentity
 * 3. Resolve internal user via getOrCreateFromIdentity()
 */
export async function authenticateRequest(req: Request, token: string): Promise<void> {
  if (isPartnerToken(token)) {
    throw new AuthenticationError('Invalid or expired token');
  }

  const authProvider = getAuthProvider();
  const identity = await authProvider.verifyToken(token);

  logger.debug(
    { provider: identity.provider, subject: identity.subject },
    'Token verified'
  );

  markGameplay('verified');
  const attribution = parseCampaignAttribution(
    req.headers[CAMPAIGN_ATTRIBUTION_HEADER],
  );
  const utm = parseUtmAttribution(req.headers[UTM_ATTRIBUTION_HEADER]);
  const user = await usersService.getOrCreateFromIdentity(identity, undefined, {
    // The service already reads the account. Resolve geo only if it still needs a country.
    resolveCountry: () => detectCountryFromRequest(req, 'backfill'),
    accountCreation: {
      clientPlatform: parseClientPlatform(req.headers[CLIENT_PLATFORM_HEADER]),
      ...(typeof req.headers['x-guest-token'] === 'string' ? { guestToken: req.headers['x-guest-token'] } : {}),
      attribution,
      utm,
    },
  });

  markGameplay('identified');
  req.identity = identity;
  req.user = user;
}

/** The account a client is acting for. Sent by clients that can switch accounts under an open page; older clients send none. */
export const EXPECTED_USER_HEADER = 'x-expected-user';

/** Refuses a request made for one account but authenticated as another, before any handler runs. */
export function assertExpectedUser(req: Request): void {
  const expected = req.headers[EXPECTED_USER_HEADER];
  if (typeof expected !== 'string' || !expected || !req.user) return;
  if (expected.toLowerCase() !== req.user.id.toLowerCase()) {
    throw new AppError('Signed in as another account', 409, ErrorCode.ACCOUNT_MISMATCH);
  }
}

const authenticatedRequests = new WeakSet<Request>();

/**
 * Auth middleware.
 * Verifies JWT and attaches user + identity to request.
 *
 * Token extraction supports cookies and Authorization header:
 * - extractBearerToken(req.headers.authorization) — preferred when present
 * - extractCookieToken(req.cookies?.qb_access_token) — fallback for cookie sessions
 */
export async function authMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  // A large-body route authenticates before its body parser (route-body-parsers.ts), then its router does again.
  if (authenticatedRequests.has(req)) {
    next();
    return;
  }
  try {
    const token = selectAuthToken(req.headers.authorization, req.cookies?.qb_access_token);
    if (!token) {
      throw new AuthenticationError('Missing auth token');
    }

    await authenticateRequest(req, token);
    assertExpectedUser(req);

    if (req.user?.role === 'user' && (await isLocalEditor(req.user.id))) {
      req.user = { ...req.user, role: 'local_editor' };
    }

    if (req.user?.role === 'partner_staff' && !isStaffAllowedRoute(req.method, req.originalUrl)) {
      throw new AuthorizationError('Partner staff accounts cannot use this endpoint');
    }

    if (req.user?.role === 'local_editor' && !isLocalEditorAllowedRoute(req.method, req.originalUrl)) {
      throw new AuthorizationError('Local editor accounts can only use Local Desk');
    }

    authenticatedRequests.add(req);
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Mounted in front of every /api/v1 route: a partner player's token (header or cookie) is refused outright, including
 * on public and optional-auth routes that would otherwise just treat it as a guest. Partner players only use
 * /partner/v1.
 */
export function rejectPartnerCredentials(req: Request, _res: Response, next: NextFunction): void {
  const bearer = extractBearerToken(req.headers.authorization);
  const cookie = extractCookieToken(req.cookies?.qb_access_token);
  if ((bearer && isPartnerToken(bearer)) || (cookie && isPartnerToken(cookie))) {
    next(new AuthenticationError('Invalid or expired token'));
    return;
  }
  next();
}

/**
 * Attach req.user when a valid session is present, but never reject the
 * request. For public endpoints that behave differently for signed-in users —
 * campaign quiz ratings are account-bound when possible and guest-keyed
 * otherwise. An invalid or expired token is treated as a guest rather than an
 * error, so a stale cookie cannot lock a visitor out of a page that is meant
 * to work signed-out.
 */
export async function optionalAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = selectAuthToken(req.headers.authorization, req.cookies?.qb_access_token);
  if (!token) return next();

  let failed: unknown;
  await authMiddleware(req, res, (error?: unknown) => {
    failed = error;
  });

  if (failed) {
    logger.debug({ err: failed }, 'Ignoring invalid token on optional-auth route');
    req.identity = undefined;
    req.user = undefined;
  }
  next();
}

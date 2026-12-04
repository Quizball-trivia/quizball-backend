import type { NextFunction, Request, Response } from 'express';
import { AuthenticationError } from '../../src/core/errors.js';

export const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
export const GUEST_ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
export const MEMBER = { Authorization: 'Bearer member' };
export const GUEST_ACCOUNT = { Authorization: 'Bearer guest' };
/** A page acting for another account than the signed-in one. */
export const OTHER_ACCOUNT = { ...MEMBER, 'X-Expected-User': '33333333-3333-4333-8333-333333333333' };

/**
 * The auth middleware for route tests: token verification is faked ('Bearer member' is a member, 'Bearer guest' a
 * guest account, no token is 401), the real account-mismatch guard runs as in authMiddleware. `calls` counts sign-ins.
 * Use inside `vi.mock('…/auth.js', async (importOriginal) => ({ ...real, ...fakeAuth(real) }))`.
 */
export function fakeAuth(real: { assertExpectedUser(req: Request): void }) {
  const calls = { n: 0 };
  const signIn = (req: Request): void => {
    const token = req.headers.authorization;
    if (token === 'Bearer member') req.user = { id: MEMBER_ID, role: 'user', is_guest: false } as Request['user'];
    else if (token === 'Bearer guest') req.user = { id: GUEST_ACCOUNT_ID, role: 'user', is_guest: true } as Request['user'];
    else throw new AuthenticationError('Missing auth token');
    real.assertExpectedUser(req);
  };
  const authMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
    calls.n += 1;
    try {
      signIn(req);
      next();
    } catch (error) {
      next(error);
    }
  };
  const optionalAuthMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
    if (req.headers.authorization) {
      try {
        signIn(req);
      } catch {
        req.user = undefined;
      }
    }
    next();
  };
  return { authMiddleware, optionalAuthMiddleware, authCalls: calls };
}

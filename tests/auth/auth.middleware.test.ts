import type { Server } from 'node:http';
import { afterAll, describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express, { Express, Request, Response } from 'express';
import { closeServer, listenOnLoopback } from '../http/loopback-server.js';
import {
  requestIdMiddleware,
  errorHandler,
  authMiddleware,
} from '../../src/http/middleware/index.js';
import { selectAuthToken } from '../../src/http/middleware/auth.js';
import { AppError, AuthenticationError, ErrorCode } from '../../src/core/errors.js';

const verification = vi.hoisted(() => ({ unavailable: false }));
vi.mock('../../src/modules/auth/index.js', () => ({
  getAuthProvider: () => ({ verifyToken: async () => {
    if (verification.unavailable) throw new AppError('Authentication service temporarily unavailable', 503, ErrorCode.EXTERNAL_SERVICE_ERROR);
    throw new AuthenticationError('Invalid or expired token');
  } }),
}));

// Import setup to configure test environment
import '../setup.js';

describe('Auth Middleware', () => {
  let app: Express;
  let server: Server;
  beforeEach(() => { verification.unavailable = false; });

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);

    // Protected route that requires auth
    app.get('/protected', authMiddleware, (req: Request, res: Response) => {
      res.json({
        message: 'Access granted',
        user_id: req.user?.id,
        identity_provider: req.identity?.provider,
      });
    });

    // Error handler must be last
    app.use(errorHandler);
    server = await listenOnLoopback(app);
  });

  afterAll(() => closeServer(server));

  describe('Missing Authorization', () => {
    it('should return 401 when Authorization header is missing', async () => {
      const requestId = 'auth-test-missing';

      const response = await request(server)
        .get('/protected')
        .set('X-Request-ID', requestId);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        code: 'AUTHENTICATION_ERROR',
        message: 'Missing auth token',
        details: null,
        request_id: requestId,
      });
      expect(response.headers['x-request-id']).toBe(requestId);
    });
  });

  describe('Invalid Token', () => {
    it('should return error when token verification fails', async () => {
      const requestId = 'auth-test-invalid-token';

      const response = await request(server)
        .get('/protected')
        .set('X-Request-ID', requestId)
        .set('Authorization', 'Bearer invalid-jwt-token-here');

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('AUTHENTICATION_ERROR');
      expect(response.body.request_id).toBe(requestId);
    });
    it('returns retryable 503 rather than invalid credentials when verification is unavailable', async () => {
      verification.unavailable = true;
      const response = await request(server).get('/protected')
        .set('Authorization', 'Bearer qa-token').set('X-Request-ID', 'auth-service-outage');
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body).toMatchObject({ code: 'EXTERNAL_SERVICE_ERROR', request_id: 'auth-service-outage' });
    });
  });
});

describe('Auth token selection', () => {
  it('prefers an explicit bearer token over a stale cookie token', () => {
    expect(selectAuthToken('Bearer fresh-header-token', 'stale-cookie-token')).toBe('fresh-header-token');
  });

  it('falls back to the cookie token when no bearer token is present', () => {
    expect(selectAuthToken(undefined, ' cookie-token ')).toBe('cookie-token');
  });
});

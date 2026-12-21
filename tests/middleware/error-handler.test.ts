import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import express, { Express, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  requestIdMiddleware,
  errorHandler,
  validate,
} from '../../src/http/middleware/index.js';
import {
  AppError,
  ValidationError,
  RateLimitError,
  ErrorCode,
} from '../../src/core/errors.js';

// Import setup to configure test environment
import '../setup.js';

describe('Error Handler Middleware', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);

    // Test route that throws AppError
    app.get('/app-error', (_req: Request, _res: Response) => {
      throw new AppError('Test error', 500, ErrorCode.INTERNAL_ERROR);
    });

    // Test route that throws generic Error
    app.get('/generic-error', (_req: Request, _res: Response) => {
      throw new Error('Unexpected error');
    });

    app.get('/database-error', (_req: Request, _res: Response) => {
      throw Object.assign(new Error('write CONNECTION_CLOSED 127.0.0.1:5432'), {
        code: 'CONNECTION_CLOSED',
      });
    });

    app.get('/wrapped-database-error', (_req: Request, _res: Response) => {
      throw new AppError('Failed to insert match answer', 500, ErrorCode.INTERNAL_ERROR, {
        code: ErrorCode.DB_OVERLOADED,
        reason: 'queue_full',
      });
    });

    app.get('/read-only-error', (_req: Request, _res: Response) => {
      throw Object.assign(new Error('cannot INSERT INTO private_table'), { code: '25006' });
    });

    app.get('/database-auth-protocol-error', () => {
      throw Object.assign(new Error('(EAUTHPROTOCOL) protocol violation during authentication'), { code: '08P01' });
    });
    app.get('/database-query-protocol-error', () => {
      throw Object.assign(new Error('protocol violation while executing a query'), { code: '08P01' });
    });

    app.get('/rate-limit-error', (_req: Request, _res: Response) => {
      throw new RateLimitError('Authentication is busy', {
        source: 'application_auth_bulkhead',
      });
    });

    // Test route with Zod validation
    const testSchema = z.object({
      email: z.string().email(),
      password: z.string().min(8),
    });

    app.post(
      '/validate',
      validate({ body: testSchema }),
      (_req: Request, res: Response) => {
        res.json({ success: true });
      }
    );

    // Error handler must be last
    app.use(errorHandler);
  });

  describe('Error Response Contract', () => {
    it('should return correct shape for AppError', async () => {
      const requestId = 'test-request-123';

      const response = await request(app)
        .get('/app-error')
        .set('X-Request-ID', requestId);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Test error',
        details: null,
        request_id: requestId,
      });
      expect(response.headers['x-request-id']).toBe(requestId);
    });

    it('should return generic error for unexpected errors (no leak)', async () => {
      const requestId = 'generic-101';

      const response = await request(app)
        .get('/generic-error')
        .set('X-Request-ID', requestId);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        details: null,
        request_id: requestId,
      });
      // Should NOT leak the actual error message
      expect(response.body.message).not.toBe('Unexpected error');
    });

    it('returns retryable 503 for transient database connection errors', async () => {
      const response = await request(app)
        .get('/database-error')
        .set('X-Request-ID', 'db-closed-1');

      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body).toEqual({
        code: 'DB_OVERLOADED',
        message: 'Database temporarily unavailable',
        details: null,
        request_id: 'db-closed-1',
      });
      expect(response.text).not.toContain('127.0.0.1');
    });

    it('treats a pool authentication protocol failure as temporary without hiding other protocol defects', async () => {
      const retryable = await request(app).get('/database-auth-protocol-error');
      expect(retryable.status).toBe(503);
      expect(retryable.headers['retry-after']).toBe('1');
      expect(retryable.body.code).toBe('DB_OVERLOADED');
      expect(retryable.text).not.toContain('EAUTHPROTOCOL');
      expect((await request(app).get('/database-query-protocol-error')).status).toBe(500);
    });

    it('returns retryable 503 for wrapped database availability errors', async () => {
      const response = await request(app)
        .get('/wrapped-database-error')
        .set('X-Request-ID', 'db-wrapped-1');

      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body).toEqual({
        code: 'DB_OVERLOADED',
        message: 'Database temporarily unavailable',
        details: null,
        request_id: 'db-wrapped-1',
      });
    });

    it('marks application rate limits as retryable', async () => {
      const response = await request(app)
        .get('/rate-limit-error')
        .set('X-Request-ID', 'auth-busy-1');

      expect(response.status).toBe(429);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body).toEqual({
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Authentication is busy',
        details: { source: 'application_auth_bulkhead' },
        request_id: 'auth-busy-1',
      });
    });

    it.each(['/read-only-error'])
      ('returns safe retryable 503 for a read-only database failure (%s)', async (path) => {
        const response = await request(app).get(path).set('X-Request-ID', 'db-read-only');
        expect(response.status).toBe(503);
        expect(response.headers['retry-after']).toBe('1');
        expect(response.body).toEqual({
          code: 'DB_OVERLOADED',
          message: 'Database temporarily unavailable',
          details: null,
          request_id: 'db-read-only',
        });
        expect(response.text).not.toContain('private');
      });
  });

  describe('Validation Error Contract', () => {
    it('should return 422 for validation errors with field details', async () => {
      const requestId = 'validation-test-1';

      const response = await request(app)
        .post('/validate')
        .set('X-Request-ID', requestId)
        .send({ email: 'invalid', password: '123' });

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.message).toBe('Invalid request body');
      expect(response.body.request_id).toBe(requestId);
      expect(response.body.details).toBeDefined();
      expect(response.body.details.fieldErrors).toBeDefined();
      // Should have errors for both fields
      expect(response.body.details.fieldErrors.email).toBeDefined();
      expect(response.body.details.fieldErrors.password).toBeDefined();
    });
  });
});

import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import type { Express } from 'express';

// Import setup to configure test environment
import '../setup.js';

describe('Request ID Middleware', () => {
  let app: Express;

  beforeAll(() => {
    app = createApp();
  });

  it('should pass through a valid X-Request-ID header', async () => {
    const requestId = 'test-request-id-123';

    const response = await request(app)
      .get('/health')
      .set('X-Request-ID', requestId);

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBe(requestId);
  });

  it('should generate UUID when no request ID is provided', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBeDefined();
    // UUID v4 format check
    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  });

  it('should generate UUID when request ID has invalid characters', async () => {
    const invalidId = 'request@id#with$invalid%chars';

    const response = await request(app)
      .get('/health')
      .set('X-Request-ID', invalidId);

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).not.toBe(invalidId);
    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  });
});

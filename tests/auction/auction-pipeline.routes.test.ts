import 'express-async-errors';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import express, { type Express } from 'express';
import {
  requestIdMiddleware,
  errorHandler,
} from '../../src/http/middleware/index.js';
import '../setup.js';

vi.mock('../../src/modules/auction/auction-pipeline.service.js', () => ({
  auctionPipelineService: {
    getStats: vi.fn(),
    listWorkers: vi.fn(),
    listPrompts: vi.fn(),
    savePrompt: vi.fn(),
    resetPrompt: vi.fn(),
    requeueTasks: vi.fn(),
  },
}));

vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: 'admin' };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  }),
}));

vi.mock('../../src/http/middleware/require-role.js', () => ({
  requireRole: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => {
    next();
  }),
}));

import { adminAuctionPipelineRoutes } from '../../src/http/routes/admin-auction-pipeline.routes.js';
import { auctionPipelineService } from '../../src/modules/auction/auction-pipeline.service.js';

const ADMIN_USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('Admin Auction Pipeline Routes', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/v1/admin/auction-pipeline', adminAuctionPipelineRoutes);
    app.use(errorHandler);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('PUT /api/v1/admin/auction-pipeline/prompts/:key', () => {
    it('saves a valid prompt override', async () => {
      (auctionPipelineService.savePrompt as Mock).mockResolvedValue({
        key: 'judge_rules',
        text: 'Be strict.',
        mode: 'append',
        updated_at: '2026-07-28T00:00:00.000Z',
        updated_by: ADMIN_USER_ID,
      });

      const response = await request(app)
        .put('/api/v1/admin/auction-pipeline/prompts/judge_rules')
        .send({ text: 'Be strict.' });

      expect(response.status).toBe(200);
      expect(auctionPipelineService.savePrompt).toHaveBeenCalledWith(
        'judge_rules',
        'Be strict.',
        'append',
        ADMIN_USER_ID
      );
    });

    it('rejects an unknown prompt key', async () => {
      const response = await request(app)
        .put('/api/v1/admin/auction-pipeline/prompts/not_a_key')
        .send({ text: 'x' });

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(auctionPipelineService.savePrompt).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/v1/admin/auction-pipeline/prompts/:key', () => {
    it('resets an override', async () => {
      (auctionPipelineService.resetPrompt as Mock).mockResolvedValue({ reset: true });

      const response = await request(app).delete(
        '/api/v1/admin/auction-pipeline/prompts/generator_rules'
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ reset: true });
      expect(auctionPipelineService.resetPrompt).toHaveBeenCalledWith(
        'generator_rules',
        ADMIN_USER_ID
      );
    });
  });

  describe('POST /api/v1/admin/auction-pipeline/requeue', () => {
    it('requeues by explicit task ids', async () => {
      (auctionPipelineService.requeueTasks as Mock).mockResolvedValue({ requeued: 1 });
      const taskIds = ['33333333-3333-3333-3333-333333333333'];

      const response = await request(app)
        .post('/api/v1/admin/auction-pipeline/requeue')
        .send({ taskIds });

      expect(response.status).toBe(200);
      expect(auctionPipelineService.requeueTasks).toHaveBeenCalledWith({ taskIds }, ADMIN_USER_ID);
    });

    it('rejects an unqualified requeue', async () => {
      const response = await request(app)
        .post('/api/v1/admin/auction-pipeline/requeue')
        .send({});

      expect(response.status).toBe(422);
      expect(auctionPipelineService.requeueTasks).not.toHaveBeenCalled();
    });
  });
});

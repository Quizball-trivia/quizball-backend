import 'express-async-errors';
import { describe, it, expect, beforeAll, beforeEach, vi, Mock } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import postgres from 'postgres';
import {
  requestIdMiddleware,
  errorHandler,
} from '../../src/http/middleware/index.js';
import { questionsRoutes } from '../../src/http/routes/questions.routes.js';
import '../setup.js';

// Mock the questions repo
vi.mock('../../src/modules/questions/questions.repo.js', () => ({
  questionsRepo: {
    list: vi.fn(),
    getById: vi.fn(),
    getByIds: vi.fn(),
    create: vi.fn(),
    createWithPayload: vi.fn(),
    createPayload: vi.fn(),
    update: vi.fn(),
    updateWithPayload: vi.fn(),
    updatePayload: vi.fn(),
    updateStatus: vi.fn(),
    delete: vi.fn(),
    exists: vi.fn(),
    findByPrompts: vi.fn(),
    findDuplicateGroups: vi.fn(),
    isCampaignQuizManaged: vi.fn().mockResolvedValue(false),
    countCampaignQuizManagedByCategory: vi.fn().mockResolvedValue(0),
  },
}));

// Mock the categories repo for validation
vi.mock('../../src/modules/categories/categories.repo.js', () => ({
  categoriesRepo: {
    getById: vi.fn(),
    exists: vi.fn(),
    listByIds: vi.fn(),
  },
}));

// Mock the translation service used by bulk uploads and translation endpoints
vi.mock('../../src/modules/questions/translation.service.js', () => ({
  translationService: {
    isConfigured: vi.fn().mockReturnValue(true),
    translateInBackground: vi.fn().mockResolvedValue(undefined),
    getBackfillCounts: vi.fn().mockResolvedValue({ questions: 0, categories: 0 }),
    backfillAll: vi.fn().mockResolvedValue({
      translated: 0,
      skipped: 0,
      failed: 0,
      categories: 0,
    }),
  },
}));

// Mock the auth middleware
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: 'test-user-id', role: 'admin' };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  }),
}));

// Mock the requireRole middleware (passes through since we set admin role above)
vi.mock('../../src/http/middleware/require-role.js', () => ({
  requireRole: vi.fn(() => (_req: any, _res: any, next: any) => {
    // In tests, we assume the user has admin role
    next();
  }),
}));

import { questionsRepo } from '../../src/modules/questions/questions.repo.js';
import { categoriesRepo } from '../../src/modules/categories/categories.repo.js';
import { translationService } from '../../src/modules/questions/translation.service.js';
import { authMiddleware } from '../../src/http/middleware/auth.js';

function authenticateAs(role: 'admin' | 'player'): void {
  (authMiddleware as Mock).mockImplementation((req, _res, next) => {
    req.user = { id: 'test-user-id', role };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  });
}

const mockMcqPayload = {
  type: 'mcq_single' as const,
  options: [
    { id: '11111111-1111-1111-1111-111111111111', text: { en: '2', ka: '2' }, is_correct: false },
    { id: '22222222-2222-2222-2222-222222222222', text: { en: '3', ka: '3' }, is_correct: false },
    { id: '33333333-3333-3333-3333-333333333333', text: { en: '4', ka: '4' }, is_correct: true },
    { id: '44444444-4444-4444-4444-444444444444', text: { en: '5', ka: '5' }, is_correct: false },
  ],
};

const mockQuestion = {
  id: '123e4567-e89b-12d3-a456-426614174000',
  category_id: '123e4567-e89b-12d3-a456-426614174001',
  type: 'mcq_single',
  difficulty: 'medium',
  status: 'draft',
  visibility: 'public',
  prompt: { en: 'What is 2+2?', ka: 'რა არის 2+2?' },
  explanation: { en: 'Basic math' },
  payload: mockMcqPayload,
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
};

const mockCategory = {
  id: mockQuestion.category_id,
  name: { en: 'General Knowledge' },
};

describe('Questions API', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/v1/questions', questionsRoutes);
    app.use(errorHandler);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    authenticateAs('admin');
    (translationService.isConfigured as Mock).mockReturnValue(true);
    (translationService.translateInBackground as Mock).mockResolvedValue(undefined);
  });

  describe('GET /api/v1/questions', () => {
    it('restricts player callers to published questions and ignores CMS-only filters', async () => {
      authenticateAs('player');
      (questionsRepo.list as Mock).mockResolvedValue({
        questions: [{ ...mockQuestion, status: 'published' }],
        total: 1,
      });

      const response = await request(app)
        .get('/api/v1/questions')
        .query({ status: 'draft', search: 'goal', mcq_image: 'with' });

      expect(response.status).toBe(200);
      expect(questionsRepo.list).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'published',
          search: undefined,
          mcqImage: undefined,
        }),
        1,
        20
      );
    });
  });

  describe('GET /api/v1/questions/:id', () => {
    it('does not reveal draft questions to player callers', async () => {
      authenticateAs('player');
      (questionsRepo.getById as Mock).mockResolvedValue(mockQuestion);

      const response = await request(app).get(`/api/v1/questions/${mockQuestion.id}`);

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    });

    it('allows player callers to retrieve published questions for solo gameplay', async () => {
      authenticateAs('player');
      (questionsRepo.getById as Mock).mockResolvedValue({
        ...mockQuestion,
        status: 'published',
      });

      const response = await request(app).get(`/api/v1/questions/${mockQuestion.id}`);

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('published');
    });

    it('hides published wl_private questions from player callers', async () => {
      authenticateAs('player');
      (questionsRepo.getById as Mock).mockResolvedValue({
        ...mockQuestion,
        status: 'published',
        visibility: 'wl_private',
      });

      const response = await request(app).get(`/api/v1/questions/${mockQuestion.id}`);

      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /api/v1/questions', () => {
    it('should create question with payload', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (questionsRepo.createWithPayload as Mock).mockResolvedValue(mockQuestion);

      const response = await request(app)
        .post('/api/v1/questions')
        .send({
          category_id: mockQuestion.category_id,
          type: 'mcq_single',
          difficulty: 'medium',
          prompt: { en: 'Test question' },
          payload: mockMcqPayload,
        });

      expect(response.status).toBe(201);
      expect(response.body.type).toBe('mcq_single');
    });

    it('should return 400 for invalid category_id', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(null);

      const response = await request(app)
        .post('/api/v1/questions')
        .send({
          category_id: '123e4567-e89b-12d3-a456-426614174999',
          type: 'mcq_single',
          difficulty: 'easy',
          prompt: { en: 'Test' },
          payload: mockMcqPayload,
        });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('BAD_REQUEST');
    });
  });

  describe('PUT /api/v1/questions/:id', () => {
    it('blocks edits to questions owned by the Quiz Pages CMS', async () => {
      (questionsRepo.isCampaignQuizManaged as Mock).mockResolvedValueOnce(true);

      const response = await request(app)
        .put(`/api/v1/questions/${mockQuestion.id}`)
        .send({ difficulty: 'hard' });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Edit it from Quiz Pages');
      expect(questionsRepo.update).not.toHaveBeenCalled();
    });

    // Invented clubs and names only.
    const text = (en: string, ka: string) => ({ en, ka });
    const live = (over: object = {}) => ({
      ...mockQuestion, type: 'mcq_single', status: 'published', prompt: text('Who scored for Lunara?', 'ვინ გაიტანა ლუნარაში?'), explanation: text('Vortak won the cup.', 'ვორტაკმა თაsი მოიგო, გoლი გაიტანა.'),
      payload: { type: 'mcq_single', options: [['Vortak', 'ვორტაკი'], ['Morlak', 'მორლაკი'], ['Dorvan', 'დორვანი'], ['Pellak', 'პელაკი']].map(([en, ka], i) => ({ id: `${i}`, text: text(en!, ka!), is_correct: i === 0 })) }, ...over,
    });
    const put = (stored: object, change: object) => {
      (questionsRepo.getById as Mock).mockResolvedValue(stored);
      (questionsRepo.update as Mock).mockResolvedValue(stored);
      return request(app).put(`/api/v1/questions/${mockQuestion.id}`).send(change);
    };

    it('an explanation with a broken word can be cleared', async () => {
      expect((await put(live({ status: 'draft' }), { status: 'published' })).body.message).toContain('"თაsი"');
      expect((await put(live({ status: 'draft' }), { status: 'published', explanation: null })).status).toBe(200);
    });

    it('an old broken word of a live question does not stop a correction, a new one does', async () => {
      expect((await put(live(), { prompt: text('Who scored for Lunara?', 'ვინ გაიტანა გოლი ლუნარაში?') })).status).toBe(200);
      expect((await put(live(), { explanation: text('Vortak won the cup.', 'ვორტაკმა თასი მოიგო, გoლი გაიტანა.') })).status).toBe(200);
      const worse = await put(live(), { prompt: text('Who scored for Lunara?', 'ვინ გაიტანა ლუнარაში?') });
      expect(worse.status).toBe(400);
      expect(worse.body.message).toContain('"ლუнარაში"');
      expect(worse.body.message).not.toContain('თაsი');
    });

    it('an old broken word may move to another text, but not spread to one more', async () => {
      const cup = text('Who won the cup for Lunara?', 'ვინ მოიგო თაsი ლუნარაში?');
      expect((await put(live(), { prompt: cup })).body.message).toContain('prompt.ka');
      expect((await put(live(), { prompt: cup, explanation: null })).status).toBe(200);
      // Twice in the same text is more than once.
      expect((await put(live(), { explanation: text('Vortak won the cup.', 'ვორტაკმა თაsი მოიგო. თაsი!') })).body.message).toContain('explanation.ka');
    });

    it('an old broken word in a payload stored as a string stops no correction either', async () => {
      const stored = live({ explanation: null });
      stored.payload.options[1]!.text.ka = 'მორლაkი';
      expect((await put({ ...stored, payload: JSON.stringify(stored.payload) }, { prompt: text('Who scored for Lunara?', 'ვინ გაიტანა გოლი ლუნარაში?') })).status).toBe(200);
    });
  });

  describe('DELETE /api/v1/questions/:id', () => {
    it('should delete question and cascade payload', async () => {
      (questionsRepo.getById as Mock).mockResolvedValue(mockQuestion);
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (questionsRepo.delete as Mock).mockResolvedValue(true);

      const response = await request(app).delete(
        `/api/v1/questions/${mockQuestion.id}`
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        action: 'deleted',
        entity_type: 'question',
        entity_id: mockQuestion.id,
        message: 'Question deleted',
      });
    });

    it('should archive question when delete is blocked by history references', async () => {
      const foreignKeyError = Object.create(postgres.PostgresError.prototype) as postgres.PostgresError;
      foreignKeyError.code = '23503';
      foreignKeyError.message = 'violates foreign key constraint';

      (questionsRepo.getById as Mock).mockResolvedValue(mockQuestion);
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (questionsRepo.delete as Mock).mockRejectedValue(foreignKeyError);
      (questionsRepo.updateStatus as Mock).mockResolvedValue({
        ...mockQuestion,
        status: 'archived',
      });

      const response = await request(app).delete(
        `/api/v1/questions/${mockQuestion.id}`
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        action: 'archived',
        entity_type: 'question',
        entity_id: mockQuestion.id,
        message: 'Question was used in game history and has been archived instead of deleted',
      });
      expect(questionsRepo.updateStatus).toHaveBeenCalledWith(mockQuestion.id, 'archived');
    });
  });

  describe('PATCH /api/v1/questions/:id/status', () => {
    it('should update only status field', async () => {
      (questionsRepo.getById as Mock)
        .mockResolvedValueOnce(mockQuestion)
        .mockResolvedValueOnce({
          ...mockQuestion,
          status: 'published',
        });
      (questionsRepo.updateStatus as Mock).mockResolvedValue(undefined);

      const response = await request(app)
        .patch(`/api/v1/questions/${mockQuestion.id}/status`)
        .send({ status: 'published' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('published');
      expect(questionsRepo.updateStatus).toHaveBeenCalledWith(
        mockQuestion.id,
        'published',
        // As it was read: nothing goes live that was changed meanwhile.
        expect.objectContaining({ id: mockQuestion.id })
      );
    });
  });

  describe('POST /api/v1/questions/bulk', () => {
    const bulkQuestions = [
      {
        type: 'mcq_single' as const,
        difficulty: 'easy' as const,
        prompt: { en: 'Question 1' },
        payload: mockMcqPayload,
      },
      {
        type: 'mcq_single' as const,
        difficulty: 'medium' as const,
        prompt: { en: 'Question 2' },
        payload: mockMcqPayload,
      },
    ];

    it('should handle partial failures', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (questionsRepo.createWithPayload as Mock)
        .mockResolvedValueOnce({
          ...mockQuestion,
          id: '11111111-1111-1111-1111-111111111111',
        })
        .mockRejectedValueOnce(new Error('Database error'));

      const response = await request(app)
        .post('/api/v1/questions/bulk')
        .send({
          category_id: mockQuestion.category_id,
          questions: bulkQuestions,
        });

      expect(response.status).toBe(207);
      expect(response.body.total).toBe(2);
      expect(response.body.successful).toBe(1);
      expect(response.body.failed).toBe(1);
      expect(response.body.created).toHaveLength(1);
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors[0].index).toBe(1);
      expect(response.body.errors[0].error).toBe('Database error');
    });

    it('should validate payload matches type', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);

      const response = await request(app)
        .post('/api/v1/questions/bulk')
        .send({
          category_id: mockQuestion.category_id,
          questions: [
            {
              type: 'input_text',
              difficulty: 'easy',
              prompt: { en: 'Test' },
              payload: mockMcqPayload, // Wrong type!
            },
          ],
        });

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /api/v1/questions/duplicates', () => {
    const mockCategory = {
      id: '99999999-9999-9999-9999-999999999999',
      name: { en: 'Geography' },
    };

    it('should filter by type', async () => {
      // Mock returns both same-category and cross-category groups
      const mixedGroups = [
        {
          normalized_prompt: 'same category question',
          question_ids: [
            '11111111-1111-1111-1111-111111111111',
            '22222222-2222-2222-2222-222222222222',
          ],
          category_ids: [
            '99999999-9999-9999-9999-999999999999',
            '99999999-9999-9999-9999-999999999999',
          ], // Same category
          count: 2,
        },
        {
          normalized_prompt: 'cross category question',
          question_ids: [
            '33333333-3333-3333-3333-333333333333',
            '44444444-4444-4444-4444-444444444444',
          ],
          category_ids: [
            '99999999-9999-9999-9999-999999999999',
            '88888888-8888-8888-8888-888888888888',
          ], // Different categories
          count: 2,
        },
      ];

      (questionsRepo.findDuplicateGroups as Mock).mockResolvedValue(mixedGroups);
      (questionsRepo.getByIds as Mock).mockResolvedValue(
        new Map([
          [
            '11111111-1111-1111-1111-111111111111',
            {
              ...mockQuestion,
              id: '11111111-1111-1111-1111-111111111111',
              category_id: '99999999-9999-9999-9999-999999999999',
            },
          ],
          [
            '22222222-2222-2222-2222-222222222222',
            {
              ...mockQuestion,
              id: '22222222-2222-2222-2222-222222222222',
              category_id: '99999999-9999-9999-9999-999999999999',
            },
          ],
          [
            '33333333-3333-3333-3333-333333333333',
            {
              ...mockQuestion,
              id: '33333333-3333-3333-3333-333333333333',
              category_id: '99999999-9999-9999-9999-999999999999',
            },
          ],
          [
            '44444444-4444-4444-4444-444444444444',
            {
              ...mockQuestion,
              id: '44444444-4444-4444-4444-444444444444',
              category_id: '88888888-8888-8888-8888-888888888888',
            },
          ],
        ])
      );
      (categoriesRepo.listByIds as Mock).mockResolvedValue([mockCategory]);

      const response = await request(app)
        .get('/api/v1/questions/duplicates')
        .query({ type: 'same_category' });

      expect(response.status).toBe(200);
      expect(questionsRepo.findDuplicateGroups).toHaveBeenCalled();

      // Assert only same_category groups in response
      expect(response.body.groups.every((g: any) => g.type === 'same_category')).toBe(true);
      expect(response.body.groups.some((g: any) => g.type === 'cross_category')).toBe(false);
    });
  });

  describe('POST /api/v1/questions/check-duplicates', () => {
    it('should handle multiple duplicates for same prompt', async () => {
      const mockExistingQuestions = [
        {
          id: '11111111-1111-1111-1111-111111111111',
          prompt: { en: 'What is Paris?' },
          category_id: '99999999-9999-9999-9999-999999999999',
          category_name: { en: 'Geography' },
          created_at: '2024-01-01T00:00:00.000Z',
        },
        {
          id: '22222222-2222-2222-2222-222222222222',
          prompt: { en: 'What is Paris?' },
          category_id: '88888888-8888-8888-8888-888888888888',
          category_name: { en: 'History' },
          created_at: '2024-01-02T00:00:00.000Z',
        },
      ];

      (questionsRepo.findByPrompts as Mock).mockResolvedValue(mockExistingQuestions);

      const response = await request(app)
        .post('/api/v1/questions/check-duplicates')
        .send({ locale: 'en', prompts: [{ en: 'What is Paris?' }] });

      expect(response.status).toBe(200);
      expect(response.body.duplicates).toHaveLength(1);
      expect(response.body.duplicates[0].existingQuestions).toHaveLength(2);
    });
  });
});

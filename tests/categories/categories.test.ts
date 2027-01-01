import 'express-async-errors';
import { describe, it, expect, beforeAll, beforeEach, vi, Mock } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import postgres from 'postgres';
import {
  requestIdMiddleware,
  errorHandler,
} from '../../src/http/middleware/index.js';
import { categoriesRoutes } from '../../src/http/routes/categories.routes.js';
import '../setup.js';

// Mock the categories repo
vi.mock('../../src/modules/categories/categories.repo.js', () => ({
  categoriesRepo: {
    list: vi.fn(),
    getById: vi.fn(),
    getBySlug: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    hasChildren: vi.fn(),
    hasQuestions: vi.fn(),
    exists: vi.fn(),
    getChildren: vi.fn(),
    countryTopic: vi.fn().mockResolvedValue(null),
  },
}));

// Mock the questions repo
vi.mock('../../src/modules/questions/questions.repo.js', () => ({
  questionsRepo: {
    getByCategoryId: vi.fn(),
    deleteByCategoryId: vi.fn(),
    archiveByCategoryId: vi.fn(),
    countCampaignQuizManagedByCategory: vi.fn().mockResolvedValue(0),
  },
}));

// Mock the featured categories repo
vi.mock('../../src/modules/featured-categories/featured-categories.repo.js', () => ({
  featuredCategoriesRepo: {
    getByCategoryId: vi.fn(),
  },
}));

// Mock the auth middleware to allow testing protected routes
vi.mock('../../src/http/middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.user = { id: 'test-user-id', role: 'admin' };
    req.identity = { provider: 'test', subject: 'test-sub' };
    next();
  }),
  // Public lists read the session when there is one; these tests call them signed out.
  optionalAuthMiddleware: vi.fn((_req, _res, next) => next()),
}));

// Mock the requireRole middleware (passes through since we set admin role above)
vi.mock('../../src/http/middleware/require-role.js', () => ({
  requireRole: vi.fn(() => (req: any, _res: any, next: any) => {
    // In tests, we assume the user has admin role
    next();
  }),
}));

import { categoriesRepo } from '../../src/modules/categories/categories.repo.js';
import { questionsRepo } from '../../src/modules/questions/questions.repo.js';
import { featuredCategoriesRepo } from '../../src/modules/featured-categories/featured-categories.repo.js';

const mockCategory = {
  id: '123e4567-e89b-12d3-a456-426614174000',
  slug: 'test-category',
  parent_id: null,
  name: { en: 'Test Category', ka: 'ტესტ კატეგორია' },
  description: { en: 'Test description' },
  icon: 'test-icon',
  image_url: 'https://example.com/image.png',
  is_active: true,
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
};

describe('Categories API', () => {
  let app: Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/v1/categories', categoriesRoutes);
    app.use(errorHandler);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('GET /api/v1/categories', () => {
    it('should support custom page and limit', async () => {
      (categoriesRepo.list as Mock).mockResolvedValue({ categories: [mockCategory], total: 100 });

      const response = await request(app)
        .get('/api/v1/categories')
        .query({ page: 2, limit: 10 });

      expect(response.status).toBe(200);
      expect(categoriesRepo.list).toHaveBeenCalledWith(
        {
          parentId: undefined,
          isActive: undefined,
          minQuestions: undefined,
          excludeCampaignManaged: false,
          // Signed out, no country: a player with no market.
          viewer: { all: false, market: null },
        },
        2,
        10,
        undefined
      );
      expect(response.body.page).toBe(2);
      expect(response.body.limit).toBe(10);
      expect(response.body.total_pages).toBe(10);
    });
  });

  describe('POST /api/v1/categories', () => {
    it('should create category with valid data', async () => {
      (categoriesRepo.getBySlug as Mock).mockResolvedValue(null);
      (categoriesRepo.create as Mock).mockResolvedValue(mockCategory);

      const response = await request(app)
        .post('/api/v1/categories')
        .send({
          slug: 'new-category',
          name: { en: 'New Category' },
        });

      expect(response.status).toBe(201);
      expect(response.body.slug).toBe('test-category');
    });

    it('should return 409 for duplicate slug', async () => {
      (categoriesRepo.getBySlug as Mock).mockResolvedValue(mockCategory);

      const response = await request(app)
        .post('/api/v1/categories')
        .send({
          slug: 'test-category',
          name: { en: 'Test' },
        });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('CONFLICT');
    });
  });

  describe('PUT /api/v1/categories/:id', () => {
    it('should update category', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.getBySlug as Mock).mockResolvedValue(null);
      (categoriesRepo.update as Mock).mockResolvedValue({
        ...mockCategory,
        slug: 'updated-slug',
      });

      const response = await request(app)
        .put(`/api/v1/categories/${mockCategory.id}`)
        .send({ slug: 'updated-slug' });

      expect(response.status).toBe(200);
      expect(response.body.slug).toBe('updated-slug');
    });

    it('says it when the database keeps the category of a Kick Off topic', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.update as Mock).mockRejectedValueOnce(Object.assign(new Error('Who sees it cannot be changed'), { constraint_name: 'country_topic' }));

      const response = await request(app)
        .put(`/api/v1/categories/${mockCategory.id}`)
        .send({ is_active: !mockCategory.is_active });

      expect(response.status).toBe(409);
      expect(response.body.message).toBe('Who sees it cannot be changed');
    });

    it.each(['begun', 'listed'])('does not delete the questions of a Kick Off topic on the way to a refusal (%s)', async (state) => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.countryTopic as Mock).mockResolvedValueOnce(state);
      (questionsRepo.deleteByCategoryId as Mock).mockClear();

      const response = await request(app).delete(`/api/v1/categories/${mockCategory.id}?cascade=true`);

      expect(response.status).toBe(409);
      expect(questionsRepo.deleteByCategoryId).not.toHaveBeenCalled();
    });

    it('should return 400 when setting self as parent', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);

      const response = await request(app)
        .put(`/api/v1/categories/${mockCategory.id}`)
        .send({ parent_id: mockCategory.id });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('BAD_REQUEST');
    });
  });

  describe('DELETE /api/v1/categories/:id', () => {
    it('should delete category', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.hasChildren as Mock).mockResolvedValue(false);
      (categoriesRepo.hasQuestions as Mock).mockResolvedValue(false);
      (categoriesRepo.delete as Mock).mockResolvedValue(true);

      const response = await request(app).delete(
        `/api/v1/categories/${mockCategory.id}`
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        action: 'deleted',
        entity_type: 'category',
        entity_id: mockCategory.id,
        message: 'Category deleted',
      });
    });

    it('should return 409 when category has questions', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.hasChildren as Mock).mockResolvedValue(false);
      (categoriesRepo.hasQuestions as Mock).mockResolvedValue(true);

      const response = await request(app).delete(
        `/api/v1/categories/${mockCategory.id}`
      );

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('CONFLICT');
    });

    it('should delete questions and category when cascade=true', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.hasChildren as Mock).mockResolvedValue(false);
      (questionsRepo.deleteByCategoryId as Mock).mockResolvedValue(3);
      (categoriesRepo.delete as Mock).mockResolvedValue(true);

      const response = await request(app)
        .delete(`/api/v1/categories/${mockCategory.id}?cascade=true`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        action: 'deleted',
        entity_type: 'category',
        entity_id: mockCategory.id,
        message: 'Category deleted',
      });
      expect(questionsRepo.deleteByCategoryId).toHaveBeenCalledWith(mockCategory.id);
      expect(categoriesRepo.delete).toHaveBeenCalledWith(mockCategory.id);
    });

    it('should still block deletion with children even with cascade=true', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.hasChildren as Mock).mockResolvedValue(true);

      const response = await request(app)
        .delete(`/api/v1/categories/${mockCategory.id}?cascade=true`);

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('CONFLICT');
      expect(response.body.message).toContain('child categories');
    });

    it('should archive category when delete is blocked by history references', async () => {
      const foreignKeyError = new postgres.PostgresError({
        message: 'update or delete on table "categories" violates foreign key constraint',
        code: '23503',
      });

      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.hasChildren as Mock).mockResolvedValue(false);
      (categoriesRepo.hasQuestions as Mock).mockResolvedValue(false);
      (categoriesRepo.delete as Mock).mockRejectedValue(foreignKeyError);
      (categoriesRepo.update as Mock).mockResolvedValue({
        ...mockCategory,
        is_active: false,
      });

      const response = await request(app).delete(
        `/api/v1/categories/${mockCategory.id}`
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        action: 'archived',
        entity_type: 'category',
        entity_id: mockCategory.id,
        message: 'Category was used in history and has been archived instead of deleted',
      });
      expect(categoriesRepo.update).toHaveBeenCalledWith(mockCategory.id, { isActive: false });
    });
  });

  describe('GET /api/v1/categories/:id/dependencies', () => {
    it('should return featured: true when category is featured', async () => {
      (categoriesRepo.getById as Mock).mockResolvedValue(mockCategory);
      (categoriesRepo.getChildren as Mock).mockResolvedValue([]);
      (questionsRepo.getByCategoryId as Mock).mockResolvedValue([]);
      (featuredCategoriesRepo.getByCategoryId as Mock).mockResolvedValue({
        id: 'fc-1',
        category_id: mockCategory.id,
        sort_order: 0,
        created_at: '2024-01-01T00:00:00.000Z',
      });

      const response = await request(app).get(
        `/api/v1/categories/${mockCategory.id}/dependencies`
      );

      expect(response.status).toBe(200);
      expect(response.body.featured).toBe(true);
    });
  });
});

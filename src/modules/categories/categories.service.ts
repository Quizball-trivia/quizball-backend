import { countryTopicHolds } from './country-topic.js';
import type { MarketViewer } from '../markets/markets.viewer.js';
import type { Category, I18nField } from '../../db/types.js';
import {
  categoriesRepo,
  type CreateCategoryData,
  type UpdateCategoryData,
  type ListCategoriesFilter,
  type ListCategoriesResult,
} from './categories.repo.js';
import { questionsRepo } from '../questions/questions.repo.js';
import { featuredCategoriesRepo } from '../featured-categories/featured-categories.repo.js';
import { NotFoundError, ConflictError, BadRequestError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { getLocalizedString } from '../../lib/localization.js';
import { logAudit } from '../activity/audit.js';
import { invalidateCategoryCache } from '../lobbies/lobbies.service.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import postgres from 'postgres';
import { marketsService } from '../markets/index.js';
import type { DeleteCategoryResult } from './categories.schemas.js';

export interface CategoryDependencies {
  children: { id: string; name: I18nField; slug: string }[];
  questions: { id: string; prompt: I18nField; type: string; difficulty: string }[];
  featured: boolean;
}

/**
 * The market fields a category would end up with must make sense together:
 * the market has to be one the game knows, and a category can only be
 * market-only when it has a market.
 */
async function assertMarketScope(market: string | null, marketOnly: boolean): Promise<void> {
  if (marketOnly && !market) {
    throw new BadRequestError('A category that is only for one market needs that market');
  }
  if (market) {
    const known = await marketsService.list();
    if (!known.some((definition) => definition.code === market)) {
      throw new BadRequestError('Unknown market');
    }
  }
}

/**
 * Categories service.
 * Contains ALL business logic for category operations.
 * NO Express types (req/res). NO direct SQL calls.
 */
export const categoriesService = {
  /**
   * List categories with pagination and optional filters.
   */
  async list(
    filter?: ListCategoriesFilter,
    page = 1,
    limit = 50,
    locale?: string
  ): Promise<ListCategoriesResult> {
    return categoriesRepo.list(filter, page, limit, locale);
  },

  /**
   * Get category by ID.
   * Throws NotFoundError if category doesn't exist.
   */
  /** `viewer`: a player is not told of one of another country alone, nor of one of their own that is switched off, where that country's questions stand. */
  async getById(id: string, viewer?: MarketViewer): Promise<Category> {
    const category = await categoriesRepo.getById(id);

    if (!category || (viewer && !viewer.all && category.market_only && !(category.is_active && viewer.market === category.market))) {
      throw new NotFoundError('Category not found');
    }

    return category;
  },

  /**
   * Create a new category.
   * Validates slug uniqueness and parent existence.
   */
  async create(data: CreateCategoryData & { createdBy?: string }): Promise<Category> {
    // Check slug uniqueness
    const existingSlug = await categoriesRepo.getBySlug(data.slug);
    if (existingSlug) {
      throw new ConflictError('Category with this slug already exists');
    }

    // Validate parent exists if provided
    if (data.parentId) {
      const parentExists = await categoriesRepo.exists(data.parentId);
      if (!parentExists) {
        throw new BadRequestError('Parent category not found');
      }
    }

    await assertMarketScope(data.market ?? null, data.marketOnly ?? false);

    const category = await categoriesRepo.create(data);

    logger.info({ categoryId: category.id, slug: data.slug }, 'Created new category');

    if (data.createdBy) {
      logAudit({
        userId: data.createdBy,
        action: 'create',
        entityType: 'category',
        entityId: category.id,
        metadata: {
          name: getLocalizedString(category.name),
          slug: data.slug,
        },
      });
    }

    return category;
  },

  /**
   * Update a category.
   * Validates slug uniqueness, parent existence, and prevents self-referencing.
   */
  async update(id: string, data: UpdateCategoryData, userId?: string): Promise<Category> {
    // Check category exists
    const existing = await categoriesRepo.getById(id);
    if (!existing) {
      throw new NotFoundError('Category not found');
    }

    // Check slug uniqueness if being changed
    if (data.slug && data.slug !== existing.slug) {
      const existingSlug = await categoriesRepo.getBySlug(data.slug);
      if (existingSlug) {
        throw new ConflictError('Category with this slug already exists');
      }
    }

    // Debug: log what we received
    logger.debug({ categoryId: id, updateData: data }, 'Updating category');

    // Prevent self-referencing parent
    if (data.parentId === id) {
      throw new BadRequestError('Category cannot be its own parent');
    }

    // Validate parent exists if provided
    if (data.parentId) {
      const parentExists = await categoriesRepo.exists(data.parentId);
      if (!parentExists) {
        throw new BadRequestError('Parent category not found');
      }
    }

    const marketChanged = data.market !== undefined || data.marketOnly !== undefined;
    if (marketChanged) {
      await assertMarketScope(
        data.market !== undefined ? data.market : existing.market,
        data.marketOnly !== undefined ? data.marketOnly : existing.market_only
      );
    }

    const category = await countryTopicHolds(() => categoriesRepo.update(id, data));

    if (!category) {
      throw new NotFoundError('Category not found');
    }

    // The match pools cache each category's market fields.
    if (marketChanged) invalidateCategoryCache();
    if (marketChanged || data.isActive !== undefined) zoneCategoryCatalog.changed();

    logger.info({ categoryId: id, newParentId: category.parent_id }, 'Updated category');

    if (userId) {
      const changedFields: string[] = [];
      if (data.slug && data.slug !== existing.slug) changedFields.push('slug');
      if (data.name) changedFields.push('name');
      if (data.description) changedFields.push('description');
      if (data.icon) changedFields.push('icon');
      if (data.imageUrl) changedFields.push('image_url');
      if (data.parentId !== undefined) changedFields.push('parent_id');
      if (data.isActive !== undefined && data.isActive !== existing.is_active) changedFields.push('is_active');
      if (data.market !== undefined && data.market !== existing.market) changedFields.push('market');
      if (data.marketOnly !== undefined && data.marketOnly !== existing.market_only) changedFields.push('market_only');

      logAudit({
        userId,
        action: 'update',
        entityType: 'category',
        entityId: id,
        metadata: {
          changed_fields: changedFields,
          name: getLocalizedString(category.name),
        },
      });
    }

    return category;
  },

  /**
   * Get dependencies for a category.
   * Returns children, questions, and featured status.
   */
  async getDependencies(id: string): Promise<CategoryDependencies> {
    const category = await categoriesRepo.getById(id);
    if (!category) {
      throw new NotFoundError('Category not found');
    }

    const [children, questions, featuredEntry] = await Promise.all([
      categoriesRepo.getChildren(id),
      questionsRepo.getByCategoryId(id),
      featuredCategoriesRepo.getByCategoryId(id),
    ]);

    return {
      children: children.map((c) => ({
        id: c.id,
        name: c.name as I18nField,
        slug: c.slug,
      })),
      questions: questions.map((q) => ({
        id: q.id,
        prompt: q.prompt as I18nField,
        type: q.type,
        difficulty: q.difficulty,
      })),
      featured: featuredEntry !== null,
    };
  },

  /**
   * Delete a category.
   * Prevents deletion if category has children or questions (unless cascade is true).
   */
  async delete(id: string, options?: { cascade?: boolean; userId?: string }): Promise<DeleteCategoryResult> {
    // Check category exists
    const existing = await categoriesRepo.getById(id);
    if (!existing) {
      throw new NotFoundError('Category not found');
    }

    logger.info(
      {
        categoryId: id,
        userId: options?.userId ?? null,
        cascade: options?.cascade ?? false,
        categorySlug: existing.slug,
        categoryName: getLocalizedString(existing.name),
        isActive: existing.is_active,
      },
      'Attempting to delete category'
    );

    // Check for children - always blocked, even with cascade
    const hasChildren = await categoriesRepo.hasChildren(id);
    if (hasChildren) {
      logger.warn(
        { categoryId: id, cascade: options?.cascade ?? false },
        'Category delete blocked because category has children'
      );
      throw new ConflictError('Cannot delete category with child categories');
    }

    const topic = await categoriesRepo.countryTopic(id);
    if (topic === 'begun') throw new ConflictError('This category is a Kick Off topic for one country and cannot be deleted. Switch it off instead.');
    // Its questions go in a step of their own: a yes to the topic between that and the category would keep the category and lose them.
    if (topic === 'listed' && options?.cascade) throw new ConflictError('This category is on the list of Kick Off topics for one country. Take it off that list before you delete it with its questions.');

    // Handle cascade delete of questions
    let deletedQuestionCount = 0;
    let archivedQuestionCount = 0;
    if (options?.cascade) {
      const managedQuestionCount = await questionsRepo.countCampaignQuizManagedByCategory(id);
      if (managedQuestionCount > 0) {
        throw new ConflictError(
          'This category contains Quiz Page questions. Remove or replace them from Quiz Pages before deleting the category.'
        );
      }
      try {
        deletedQuestionCount = await questionsRepo.deleteByCategoryId(id);
      } catch (error) {
        if (error instanceof postgres.PostgresError && error.code === '23503') {
          logger.warn(
            {
              deleteTarget: 'category-questions',
              dbCode: error.code,
              constraint: error.constraint_name ?? null,
              table: error.table_name ?? null,
              detail: error.detail ?? null,
              schema: error.schema_name ?? null,
              categoryId: id,
            },
            'Category cascade delete blocked by foreign key reference, archiving questions instead'
          );
          archivedQuestionCount = await questionsRepo.archiveByCategoryId(id);
          logger.info(
            { categoryId: id, archivedQuestions: archivedQuestionCount },
            'Archived category questions because cascade delete was blocked by historical references'
          );
        } else {
          throw error;
        }
      }
      if (deletedQuestionCount > 0) {
        logger.info({ categoryId: id, questionsDeleted: deletedQuestionCount }, 'Cascade deleted questions');
      }
    } else {
      // Check for questions only when not cascading
      const hasQuestions = await categoriesRepo.hasQuestions(id);
      if (hasQuestions) {
        logger.warn(
          { categoryId: id, cascade: false },
          'Category delete blocked because category still has questions'
        );
        throw new ConflictError('Cannot delete category with questions');
      }
    }

    try {
      await countryTopicHolds(() => categoriesRepo.delete(id));
      invalidateCategoryCache();

      logger.info({ categoryId: id, cascade: options?.cascade ?? false }, 'Deleted category');

      if (options?.userId) {
        logAudit({
          userId: options.userId,
          action: 'delete',
          entityType: 'category',
          entityId: id,
          metadata: {
            name: getLocalizedString(existing.name),
            cascade: options.cascade ?? false,
            deleted_questions: deletedQuestionCount,
            archived_questions: archivedQuestionCount,
          },
        });
      }

      return {
        action: 'deleted',
        entity_type: 'category',
        entity_id: id,
        message: 'Category deleted',
        ...(archivedQuestionCount > 0 ? { archived_questions: archivedQuestionCount } : {}),
      };
    } catch (error) {
      if (error instanceof postgres.PostgresError && error.code === '23503') {
        logger.warn(
          {
            deleteTarget: 'category',
            dbCode: error.code,
            constraint: error.constraint_name ?? null,
            table: error.table_name ?? null,
            detail: error.detail ?? null,
            schema: error.schema_name ?? null,
          },
          'Category delete blocked by foreign key reference'
        );

        const archivedCategory = await categoriesRepo.update(id, { isActive: false });
        zoneCategoryCatalog.changed();
        if (!archivedCategory) {
          throw new NotFoundError('Category not found');
        }

        invalidateCategoryCache();

        logger.info(
          {
            categoryId: id,
            archivedQuestions: archivedQuestionCount,
            previousIsActive: existing.is_active,
            newIsActive: false,
          },
          'Archived category because delete was blocked by historical references'
        );

        if (options?.userId) {
          logAudit({
            userId: options.userId,
            action: 'update',
            entityType: 'category',
            entityId: id,
            metadata: {
              changed_fields: ['is_active'],
              name: getLocalizedString(existing.name),
              old_is_active: existing.is_active,
              new_is_active: false,
              archived_questions: archivedQuestionCount,
              reason: 'delete_blocked_by_history',
            },
          });
        }

        return {
          action: 'archived',
          entity_type: 'category',
          entity_id: id,
          message: options?.cascade
            ? 'Category was used in history and has been archived instead of deleted. Its questions were archived where needed.'
            : 'Category was used in history and has been archived instead of deleted',
          ...(archivedQuestionCount > 0 ? { archived_questions: archivedQuestionCount } : {}),
        };
      }

      throw error;
    }
  },
};

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  paginationQuerySchema,
  paginatedResponseSchema,
} from '../../src/http/schemas/shared.js';
import '../setup.js';

describe('Shared Schemas', () => {
  describe('paginationQuerySchema', () => {
    it('should use default values when not provided', () => {
      const result = paginationQuerySchema.parse({});

      expect(result.page).toBe(1);
      expect(result.limit).toBe(50);
    });

    it('should coerce string values to numbers', () => {
      const result = paginationQuerySchema.parse({
        page: '3',
        limit: '25',
      });

      expect(result.page).toBe(3);
      expect(result.limit).toBe(25);
    });

    it('should reject page less than 1', () => {
      const result = paginationQuerySchema.safeParse({
        page: 0,
      });

      expect(result.success).toBe(false);
    });

    it('should reject limit greater than 100', () => {
      const result = paginationQuerySchema.safeParse({
        limit: 101,
      });

      expect(result.success).toBe(false);
    });
  });

  describe('paginatedResponseSchema', () => {
    const itemSchema = z.object({
      id: z.string(),
      name: z.string(),
    });

    const responseSchema = paginatedResponseSchema(itemSchema);

    it('should reject negative page', () => {
      const result = responseSchema.safeParse({
        data: [],
        page: -1,
        limit: 20,
        total: 0,
        total_pages: 0,
      });

      expect(result.success).toBe(false);
    });
  });
});

import { describe, it, expect } from 'vitest';
import { i18nFieldSchema } from '../../src/http/schemas/shared.js';

describe('i18nFieldSchema validation', () => {
  describe('Valid inputs', () => {
    it('should accept single translation', () => {
      const result = i18nFieldSchema.safeParse({ en: 'Hello' });
      expect(result.success).toBe(true);
    });
  });

  describe('Invalid inputs - empty object', () => {
    it('should reject empty object', () => {
      const result = i18nFieldSchema.safeParse({});
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.errors[0].message).toContain('At least one translation');
      }
    });
  });

  describe('Invalid inputs - empty strings', () => {
    it('should reject empty translation value', () => {
      const result = i18nFieldSchema.safeParse({ en: '' });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.errors[0].message).toContain('Translation cannot be empty');
      }
    });
  });

  describe('Invalid inputs - invalid language codes', () => {
    it('should reject language code with wrong length', () => {
      const result = i18nFieldSchema.safeParse({ english: 'Hello' });
      expect(result.success).toBe(false);
      if (!result.success) {
        // Zod validates length first, then regex
        expect(result.error.errors[0].message).toContain('exactly 2 character');
      }
    });
  });
});

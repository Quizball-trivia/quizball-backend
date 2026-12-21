import { describe, it, expect } from 'vitest';
import {
  socialLoginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  resetPasswordHeadersSchema,
  registerSchema,
  loginSchema,
} from '../../src/modules/auth/auth.schemas.js';
import '../setup.js';

describe('Auth Schemas', () => {
  describe('socialLoginSchema - Open Redirect Prevention', () => {
    it('should accept valid redirect URL to localhost:3000', () => {
      const result = socialLoginSchema.safeParse({
        provider: 'google',
        redirect_to: 'http://localhost:3000/callback',
      });

      expect(result.success).toBe(true);
    });

    it('should reject redirect URL to unauthorized domain', () => {
      const result = socialLoginSchema.safeParse({
        provider: 'google',
        redirect_to: 'https://evil.com/phishing',
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toBe(
          'Redirect URL must be to an allowed domain'
        );
      }
    });

    it('should reject redirect URL to similar-looking domain', () => {
      const result = socialLoginSchema.safeParse({
        provider: 'google',
        redirect_to: 'https://quizball.app.evil.com/callback',
      });

      expect(result.success).toBe(false);
    });
  });

  describe('forgotPasswordSchema - Open Redirect Prevention', () => {
    it('should accept valid email without redirect_to', () => {
      const result = forgotPasswordSchema.safeParse({
        email: 'user@example.com',
      });

      expect(result.success).toBe(true);
    });

    it('should accept valid email with allowed redirect_to', () => {
      const result = forgotPasswordSchema.safeParse({
        email: 'user@example.com',
        redirect_to: 'http://localhost:3000/reset-password',
      });

      expect(result.success).toBe(true);
    });

    it('should reject unauthorized redirect_to domain', () => {
      const result = forgotPasswordSchema.safeParse({
        email: 'user@example.com',
        redirect_to: 'https://evil.com/steal-token',
      });

      expect(result.success).toBe(false);
    });
  });

  describe('resetPasswordSchema', () => {
    it('should accept valid password (8+ characters)', () => {
      const result = resetPasswordSchema.safeParse({
        new_password: 'securepassword123',
      });

      expect(result.success).toBe(true);
    });

    it('should reject password shorter than 8 characters', () => {
      const result = resetPasswordSchema.safeParse({
        new_password: 'short',
      });

      expect(result.success).toBe(false);
    });
  });

  describe('resetPasswordHeadersSchema', () => {
    it('should accept valid Bearer token', () => {
      const result = resetPasswordHeadersSchema.safeParse({
        authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test',
      });

      expect(result.success).toBe(true);
    });

    it('should reject authorization without Bearer prefix', () => {
      const result = resetPasswordHeadersSchema.safeParse({
        authorization: 'Basic dXNlcjpwYXNz',
      });

      expect(result.success).toBe(false);
    });

    it('should reject Bearer without token', () => {
      const result = resetPasswordHeadersSchema.safeParse({
        authorization: 'Bearer ',
      });

      expect(result.success).toBe(false);
    });
  });

  describe('registerSchema', () => {
    it('should accept valid email and password', () => {
      const result = registerSchema.safeParse({
        email: 'user@example.com',
        password: 'securepassword123',
      });

      expect(result.success).toBe(true);
    });

    it('should reject short password', () => {
      const result = registerSchema.safeParse({
        email: 'user@example.com',
        password: 'short',
      });

      expect(result.success).toBe(false);
    });
  });

  describe('loginSchema', () => {
    it('should accept valid email and password', () => {
      const result = loginSchema.safeParse({
        email: 'user@example.com',
        password: 'anypassword',
      });

      expect(result.success).toBe(true);
    });
  });
});

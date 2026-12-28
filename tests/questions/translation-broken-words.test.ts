import '../setup.js';
import { beforeEach, expect, test, vi } from 'vitest';

// Invented clubs and names only.
const h = vi.hoisted(() => ({ questions: vi.fn(), categories: vi.fn(), written: [] as unknown[][], warned: vi.fn() }));
vi.mock('../../src/db/index.js', () => {
  const sql: any = async (_t: unknown, ...values: unknown[]) => { h.written.push(values); return []; };
  sql.json = (v: unknown) => v;
  sql.unsafe = async (_t: string, values: unknown[]) => { h.written.push(values); return []; };
  sql.begin = (run: (tx: unknown) => unknown) => run(sql);
  return { sql };
});
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: h.warned } }));
vi.mock('../../src/modules/questions/translation.provider.js', () => ({ getTranslationProvider: () => ({ isConfigured: () => true, translateQuestions: h.questions, translateCategories: h.categories }) }));
vi.mock('../../src/modules/questions/questions.repo.js', () => ({ questionsRepo: { getByIds: async (ids: string[]) => new Map(ids.map((id) => [id, { id, prompt: { en: 'Who won the cup?' }, explanation: null, payload: null }])) } }));
vi.mock('../../src/modules/categories/categories.repo.js', () => ({ categoriesRepo: { listByIds: async (ids: string[]) => ids.map((id) => ({ id, name: { en: 'Moon cups' } })) } }));
const { translationService } = await import('../../src/modules/questions/translation.service.js');

beforeEach(() => { h.written.length = 0; h.warned.mockReset(); });

test('a refused translation counts as failed and is named; the others are stored', async () => {
  h.questions.mockResolvedValue([{ id: 'a', prompt: 'ვინ მოიგო თaსი?' }, { id: 'b', prompt: 'ვინ მოიგო თასი?' }]);
  expect(await translationService.translateQuestions(['a', 'b'])).toEqual({ translated: 1, skipped: 0, failed: 1 });
  expect(h.warned).toHaveBeenCalledWith({ questionId: 'a', refused: ['თaსი'] }, expect.any(String));
  expect(JSON.stringify(h.written)).toContain('თასი');
  expect(JSON.stringify(h.written)).not.toContain('თaსი');
});

test('a category name with a broken word is not stored, not counted, and named', async () => {
  h.categories.mockResolvedValue([{ id: 'c', name: 'მთვარის თaსები' }, { id: 'd', name: 'მთვარის თასები' }]);
  expect(await translationService.translateCategories(['c', 'd'])).toBe(1);
  expect(h.written).toHaveLength(1);
  expect(h.warned).toHaveBeenCalledWith({ categoryId: 'c', refused: ['თaსები'] }, expect.any(String));
});

test('a category the translator gave no name for does not stop the others', async () => {
  h.categories.mockResolvedValue([null, { id: 'c', name: null }, { id: 'd', name: ' ' }, { id: 'e', name: 'მთვარის თასები' }]);
  expect(await translationService.translateCategories(['c', 'd', 'e'])).toBe(1);
  expect(JSON.stringify(h.written)).toContain('მთვარის თასები');
});

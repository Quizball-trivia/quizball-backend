import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
const { labelFrom, sayRun, shareRange } = await import('../../src/modules/harness/harness.labels.js');

describe('the label a question deserves', () => {
  it('follows the share of right answers once it is clear', () => {
    expect([labelFrom('hard', 90, 100), labelFrom('hard', 55, 100), labelFrom('medium', 20, 100), labelFrom('easy', 10, 100)]).toEqual(['easy', 'medium', 'hard', 'hard']);
  });
  it('stays while too few answered, or while chance could explain it', () => {
    expect(labelFrom('hard', 29, 29)).toBe('hard');
    // 47 of 100 on a hard question: just over the line, which 100 answers cannot tell from chance.
    expect(labelFrom('hard', 47, 100)).toBe('hard');
    expect(labelFrom('hard', 470, 1000)).toBe('hard');
    expect(labelFrom('hard', 4700, 10_000)).toBe('medium');
  });
  it('does not flip back on the next answers', () => {
    const to = labelFrom('medium', 72, 100);
    expect(to).toBe('easy');
    expect(labelFrom(to, 72, 112)).toBe('easy');
  });
  it('keeps the true share inside its range', () => {
    const [low, high] = shareRange(50, 100);
    expect([low < 0.5 && low > 0.43, high > 0.5 && high < 0.57]).toEqual([true, true]);
    expect(shareRange(0, 30)[0]).toBeCloseTo(0, 5);
  });
});

describe('what HQ says of a run', () => {
  const run = { looked: 1200, changed: 3, easier: 1, harder: 2 };
  it('in plain words', () => {
    expect(sayRun(run)).toBe('3 labels corrected: 1 easier, 2 harder. Looked at 1,200 questions with enough answers.');
    expect(sayRun({ looked: 1, changed: 0, easier: 0, harder: 0 })).toBe('1 question with enough answers, every label fits.');
    expect(sayRun({ ...run, changed: 0, easier: 100, harder: 90, tooMany: true })).toContain('190 labels of 1,200 questions');
  });
});

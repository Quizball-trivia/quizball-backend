import { describe, expect, it } from 'vitest';
import '../setup.js';

const { engTaskPrompt, engTaskView } = await import('../../src/modules/harness/harness.engineering.js');
const { ideaActionSchema, askActionSchema, setEngTaskBodySchema } = await import('../../src/modules/harness/harness.schemas.js');

describe('engineering tasks', () => {
  const brief = `Goal\n${'A new mode. '.repeat(6)}`;

  it('writes the prompt an engineer gives to Claude Code: where the work is, the idea as it was written, the brief', () => {
    const p = engTaskPrompt({ number: 4, title: 'A penalty shoot-out mode', brief: `  ${brief}  ` }, { ideaId: 'i8', number: 8, text: ' ეს არის იდეა ', by: 'Tato' });
    expect(p).toContain('engineering task #4 from QuizBall HQ: A penalty shoot-out mode');
    expect(p).toContain('web/, Next.js');
    expect(p).toContain('has not seen the code');
    expect(p).toContain('## What the team asked, in their own words (idea #8, from Tato)\nეს არის იდეა');
    expect(p.endsWith(`## Brief\n${brief.trim()}`)).toBe(true);
    // No idea behind it, or an idea with no words: that part is left out.
    expect(engTaskPrompt({ number: 5, title: 'T', brief })).not.toContain('their own words');
    expect(engTaskPrompt({ number: 5, title: 'T', brief }, { ideaId: 'i', number: 1, text: '  ', by: null })).not.toContain('their own words');
    expect(engTaskPrompt({ number: 5, title: 'T', brief }, { ideaId: 'i', number: 1, text: 'x', by: null })).toContain('(idea #1)');
  });

  it('shows a task as HQ lists it', () => {
    const v = engTaskView({
      id: 't1', number: 4, title: 'A mode', what: 'Why', prompt: 'P', idea_id: 'i8', idea_number: 8, created_by: 'Nika', status: 'doing', status_by: 'Tazi',
      created_at: '2026-11-30T08:00:00Z', updated_at: new Date('2026-11-30T09:00:00Z'),
    });
    expect(v).toEqual({ id: 't1', number: 4, title: 'A mode', what: 'Why', prompt: 'P', ideaNumber: 8, createdBy: 'Nika', status: 'doing', statusBy: 'Tazi', createdAt: '2026-11-30T08:00:00.000Z', updatedAt: '2026-11-30T09:00:00.000Z' });
  });

  it('lets an idea carry a task for the engineers, which Ask HQ may not', () => {
    const task = { type: 'engineering', title: ' A penalty mode ', what: 'Two players take turns.', prompt: brief };
    expect(ideaActionSchema.parse(task)).toMatchObject({ title: 'A penalty mode' });
    expect(askActionSchema.safeParse(task).success).toBe(false);
    expect(ideaActionSchema.safeParse({ ...task, prompt: 'too short' }).success).toBe(false);
    expect(ideaActionSchema.safeParse({ ...task, prompt: 'x'.repeat(6001) }).success).toBe(false);
    expect(setEngTaskBodySchema.safeParse({ status: 'doing' }).success).toBe(true);
    expect(setEngTaskBodySchema.safeParse({ status: 'merged' }).success).toBe(false);
  });
});

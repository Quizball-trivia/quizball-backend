import { describe, expect, it } from 'vitest';
import '../setup.js';

const { ideaActionSchema, askActionSchema, setEngTaskBodySchema } = await import('../../src/modules/harness/harness.schemas.js');

describe('engineering tasks', () => {
  const brief = `Goal\n${'A new mode. '.repeat(6)}`;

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

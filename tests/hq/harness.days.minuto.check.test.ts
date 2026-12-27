import { describe, expect, it } from 'vitest';
import '../setup.js';
import { inventedGoal } from './minuto-hq.fixtures.js';

const { goalMistakes } = await import('../../src/modules/harness/harness.days.minuto.check.js');
const { goalSchema } = await import('../../src/modules/minuto/minuto.goal.js');

describe('a What Minute? goal against the list of goals', () => {
  const goal = goalSchema.parse(inventedGoal(1, 'easy', { minute: { base: 90, added: 2 } }));

  it('names what differs, in the official way of writing a minute', () => {
    expect(goalMistakes(goal, goal)).toEqual([]);
    expect(goalMistakes(goal, { ...goal, minute: { base: 90, added: 3 } })).toEqual([expect.stringMatching(/the day has 90\+2' as the minute, but the list of goals says 90\+3'$/)]);
    // The same number on the clock, and still another minute.
    expect(goalMistakes(goal, { ...goal, minute: { base: 92, added: 0 } })).toHaveLength(1);
    expect(goalMistakes(goal, { ...goal, penalty: !goal.penalty, date: '2001-01-01' })).toHaveLength(2);
  });

  it('says nothing about names in other languages, the picture or how hard the goal is', () => {
    expect(goalMistakes(goal, { ...goal, tier: 'hard', image: null, scorer: { ...goal.scorer, name: { ...goal.scorer.name, tr: 'Another spelling' } } })).toEqual([]);
  });
});

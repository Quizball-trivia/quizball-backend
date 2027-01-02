import { describe, expect, it } from 'vitest';
import '../setup.js';
import { choreographyContentSchema } from '../../src/modules/guess-the-goal/guess-the-goal.schemas.js';
import { drawnSchema } from '../../src/modules/harness/harness.goal-boards.rules.js';

const text = (en: string) => ({ en, ka: en });
const players = [{ id: 'vexo', team: 'attack', at: [34, 80] }, { id: 'gk', team: 'keeper', at: [34, 104] }];
const steps = (carry: object = {}, shot: object = {}) => [{ kind: 'carry', player: 'vexo', to: [34, 90], duration: 2, ...carry }, { kind: 'shot', player: 'vexo', to: [34, 105], duration: 1.5, ...shot }];
const takes = (s: unknown) => choreographyContentSchema.safeParse({
  slug: 'vexo-orvel-2041', difficulty: 'easy', title: text('Vexo'), options: ['a', 'b', 'c', 'd'].map((id) => ({ id, text: text(`Goal ${id}`), is_correct: id === 'a' })),
  players, steps: s, scorer: 'Vexo', match_label: 'Tarnwick vs Orvel', year: 2041,
}).success;

describe('how the ball is struck', () => {
  it('belongs to the shot, is one of six, and may be unknown', () => {
    expect(takes(steps())).toBe(true);
    for (const strike of ['foot', 'volley', 'header', 'bicycle', 'freekick', 'chip']) expect(takes(steps({}, { strike })), strike).toBe(true);
    expect(takes(steps({}, { strike: 'scorpion' }))).toBe(false);
    expect(takes(steps({ strike: 'volley' }))).toBe(false);
  });
  it('comes through from the one who draws', () => {
    expect(drawnSchema.parse({ players, steps: steps({}, { strike: 'header' }), start: 0, goal: 2, pace: 1.6 }).steps.at(-1)).toMatchObject({ strike: 'header' });
  });
});

import { describe, expect, it } from 'vitest';
import '../setup.js';

const { ideaTitle, editedIdeaActions } = await import('../../src/modules/harness/harness.ideas.js');
const { acceptIdeaBodySchema, ideaActionSchema, askActionSchema } = await import('../../src/modules/harness/harness.schemas.js');

const CAT = '11111111-1111-4111-8111-111111111111';

describe('ideas', () => {
  it('names a person\'s idea from its first line, cut at a word', () => {
    expect(ideaTitle('A week of Maradona\nwith a pack and an emote')).toBe('A week of Maradona');
    const long = ideaTitle(`${'word '.repeat(40)}end`);
    expect([...long].length).toBeLessThanOrEqual(118);
    expect(long.endsWith('…')).toBe(true);
    expect(long).not.toMatch(/ …$/);
    // Georgian counts by character, not by byte.
    expect(ideaTitle('დინამოს კვირა')).toBe('დინამოს კვირა');
  });

  it('lets a person change the steps before accepting: values change, a step can be left out, kinds and categories stay', () => {
    const OTHER = '22222222-2222-4222-8222-222222222222';
    const category = { type: 'category', name: 'Dinamo Tbilisi', why: 'The biggest Georgian club', target: 30 };
    const order = { type: 'order', categoryId: CAT, difficulty: 'easy', count: 10, topic: 'The 1981 final' };
    const event = { type: 'event', title: 'El Clasico', happensOn: '2026-12-14', categoryIds: [CAT, OTHER], perCategory: 10 };
    const steps = [category, order, event, { type: 'nonsense' }];
    // A new name and size, fewer questions, the event left out. The unreadable step is dropped whatever is sent.
    const done = editedIdeaActions(steps, [{ ...category, name: ' FC Dinamo Tbilisi ', target: 50 }, { ...order, count: 5, difficulty: 'hard' }, null, { type: 'priority', categoryId: CAT, priority: 'boost' }]);
    expect(done).toEqual([
      { type: 'category', name: 'FC Dinamo Tbilisi', why: 'The biggest Georgian club', target: 50 },
      { type: 'order', categoryId: CAT, difficulty: 'hard', count: 5, topic: 'The 1981 final' },
    ]);
    // The same categories in another order are the same categories.
    expect(editedIdeaActions([event], [{ ...event, categoryIds: [OTHER, CAT], perCategory: 5 }])[0]).toMatchObject({ perCategory: 5 });
    expect(() => editedIdeaActions(steps, [category, order])).toThrow(/not the one you were editing/);
    expect(() => editedIdeaActions([order], [{ ...order, count: 500 }])).toThrow(/Step 1 cannot be saved: count/);
    expect(() => editedIdeaActions([order], [{ type: 'priority', categoryId: CAT, priority: 'hold' }])).toThrow(/another kind of step/);
    expect(() => editedIdeaActions([order], [{ ...order, categoryId: OTHER }])).toThrow(/category cannot be changed/);
    expect(() => editedIdeaActions([event], [{ ...event, categoryIds: [CAT] }])).toThrow(/category cannot be changed/);
    expect(() => editedIdeaActions([event], [{ ...event, happensOn: '2026-02-30' }])).toThrow(/Step 1: 2026-02-30 is not a real date/);
    expect(() => editedIdeaActions([order], [{ ...order, deadline: '2026-13-01' }])).toThrow(/not a real date/);
    expect(editedIdeaActions([order], [{ ...order, deadline: '2026-12-31' }])[0]).toMatchObject({ deadline: '2026-12-31' });
    expect(() => editedIdeaActions([category, order], [null, null])).toThrow(/Refuse the idea instead/);
    expect(() => editedIdeaActions(null, [])).toThrow(/Refuse the idea instead/);
    // The request: a list, or nothing at all.
    expect(acceptIdeaBodySchema.parse({})).toEqual({});
    expect(acceptIdeaBodySchema.parse({ actions: [null, order] }).actions).toHaveLength(2);
    expect(acceptIdeaBodySchema.safeParse({ actions: 'all' }).success).toBe(false);
  });

  it('lets an idea start a new category, which Ask HQ may not', () => {
    const category = { type: 'category', name: 'Dinamo Tbilisi', why: 'The biggest Georgian club' };
    expect(ideaActionSchema.parse(category)).toMatchObject({ target: 30 });
    expect(askActionSchema.safeParse(category).success).toBe(false);
    // Everything Ask HQ may propose, an idea may too.
    expect(ideaActionSchema.safeParse({ type: 'order', categoryId: CAT, difficulty: 'easy', count: 10, topic: 'The 1981 final' }).success).toBe(true);
    expect(ideaActionSchema.safeParse({ type: 'delete', categoryId: CAT }).success).toBe(false);
  });
});

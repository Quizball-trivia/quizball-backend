import { describe, expect, it } from 'vitest';
import '../setup.js';
import { optionClashes, readsAs, sameAnswersMessage } from '../../src/modules/questions/same-options.js';
import { assertPublishableContent } from '../../src/modules/questions/questions.service.js';
import { CASES } from './same-options.cases.js';

describe('two answers that read the same', () => {
  it.each(CASES)('%s: %s / %s: %s', (lang, a, b, same) => {
    expect(readsAs(a, lang) === readsAs(b, lang)).toBe(same);
  });
  it('names the language and the words, once, and only for texts that are there', () => {
    const o = (en: string, de?: string) => ({ en, ...(de === undefined ? {} : { de }) });
    expect(optionClashes([o('The Crabs', 'Die Krabben'), o('The Lobsters', 'Die Krabben'), o('The Shrimps', 'die Krabben')])).toEqual(['de: Die Krabben (The Crabs / The Lobsters / The Shrimps)']);
    expect(optionClashes([o('The Crabs', ''), o('The Lobsters', ' '), o('The Shrimps')])).toEqual([]);
    expect(optionClashes([])).toEqual([]);
    expect(optionClashes([o('Crab', '\u200b'), o('Lobster', '\u200b')])).toHaveLength(1);
    // A missing language is shown in English.
    expect(optionClashes([o('Crab', 'Hummer'), o('Hummer')])).toEqual(['de: Hummer (Crab / Hummer)']);
  });
  it('tells the person who saves which language and which answers', () => {
    expect(sameAnswersMessage('Two answers read the same: de: Die Krabben (The Crabs / The Lobsters); fr: Les Crabes (The Crabs / The Lobsters)'))
      .toBe('Two answers read the same. German: Die Krabben (The Crabs / The Lobsters); French: Les Crabes (The Crabs / The Lobsters). Change one of them, then save again.');
    expect(sameAnswersMessage('duplicate key')).toBeNull();
  });
  it('a live question that has the fault can be corrected one language at a time, but gets no new one', () => {
    const payload = (de: string, fr: string) => ({ type: 'mcq_single', options: [
      { text: { en: 'The Crabs', ka: 'კიბორჩხალები', de: 'Die Krabben', fr: 'Les Crabes' }, is_correct: true }, { text: { en: 'The Lobsters', ka: 'ლობსტერები', de, fr }, is_correct: false },
    ] });
    const save = (now: unknown, live?: unknown) => () => assertPublishableContent({ type: 'mcq_single', prompt: { en: 'Who won?', ka: 'ვინ მოიგო?' }, payload: now, live });
    const both = payload('Krabben', 'Les crabes');
    expect(save(both)).toThrow('Two answers read the same. German: Die Krabben (The Crabs / The Lobsters). Change one of them');
    expect(save(payload('Die Hummer', 'Les crabes'), both)).not.toThrow();
    expect(save(both, payload('Die Hummer', 'Les crabes'))).toThrow('German');
    expect(save(payload('Die Hummer', 'Les Homards'))).not.toThrow();
    // The language had a fault already, but this one is new.
    expect(save(both, payload('Die Krabben', 'Les Homards'))).toThrow('French');
    const four = (...de: string[]) => ({ type: 'mcq_single', options: de.map((x, i) => ({ text: { en: `Club ${i}`, ka: `კლუბი ${i}`, de: x }, is_correct: i === 0 })) });
    expect(save(four('Krabbe', 'Krabbe', 'Hummer', 'Hummer'), four('Krabbe', 'Krabbe', 'Hummer', 'Muschel'))).toThrow('German: Hummer (Club 2 / Club 3)');
    // What this gate refused before the rule, it still refuses.
    for (const [a, b] of [['4-4-2', '4 4 2'], ['A. Mond', 'A Mond']]) expect(save(four(a!, b!, 'Hummer', 'Muschel'))).toThrow(`German: ${a}`);
    expect(save(four('4-4-2', '4 4 2', 'Hummer', 'Muschel'), four('4-4-2', '4 4 2', 'Hummer', 'Auster'))).not.toThrow();
    expect(save(four('4-4-2', '4 4 2', 'Hummer', 'Muschel'), four('4-4-2', '4 4 2', 'Hummer', 'Hummer'))).not.toThrow();
    expect(save(four('\u200b', '\u200c', 'Hummer', 'Muschel'))).toThrow('German');
    expect(save(four('—', 'Krabbe', 'Hummer', 'Muschel'))).toThrow('An answer without a letter or a figure (de: —)');
    // The same words now, where only an article told them apart before.
    expect(save(four('Krabben', 'Krabben', 'Hummer', 'Muschel'), four('Die Krabben', 'Krabben', 'Hummer', 'Muschel'))).toThrow('German: Krabben / Krabben');
    expect(save(four('Krabben', 'Krabben', 'Hummer', 'Muschel'))).toThrow(/^(?!.*German.*German)/s);
    expect(save(four('4-4-2', 'Hummer', '3-4-3', '3 4 3'), four('4-4-2', '4 4 2', '3-4-3', 'Hummer'))).toThrow('German: 3-4-3 / 3 4 3');
    // One more of the same is worse, one less is better.
    const [two, three] = [four('Krabbe', 'Krabbe', 'Hummer', 'Muschel'), four('Krabbe', 'Krabbe', 'Krabbe', 'Muschel')];
    expect(save(three, two)).toThrow('Club 0 / Club 1 / Club 2');
    expect(save(two, three)).not.toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import '../setup.js';

const { roundClues, roundItem } = await import('../../src/modules/harness/harness.game-shelves.js');
const { storedRound } = await import('../../src/modules/harness/harness.days.js');
const { chipKey } = await import('../../src/modules/harness/harness.days.languages.js');
const { orderClues } = await import('../../src/modules/pistas/pistas.content.js');
const { ROOM_LOCALES } = await import('../../src/modules/room/room.types.js');

const found = ['Fact 1', 'Fact 2', 'Fact 3', 'Fact 4', 'Fact 5', 'Fact 6', 'Fact 7'];
const round = (draft: object | null, checked: object | null = null) => ({
  id: 'r1', status: 'planned', difficulty: 'easy', subject: 'Vexor Pell', hint: 'Vexor Pell of Moon Town', note: null, draft, checked, used_on: null, created_at: new Date('2030-01-01T00:00:00Z'),
});

describe('the clues of a Who Am I? round', () => {
  it('come in the order players open them', () => {
    expect(roundClues({ confed: 'UEFA', position: 'GK', born: 1994, foot: 'left', facts: found }))
      .toEqual(['Fact 1', 'Goalkeeper', 'Fact 2', 'From a UEFA country', 'Fact 3', 'Plays with the left foot', 'Fact 4', 'Fact 5', 'Fact 6', 'Fact 7']);
    expect(roundClues({ confed: 'CAF', position: 'FW', born: 1968, foot: 'right', facts: found }).slice(0, 6))
      .toEqual(['Fact 1', 'Forward', 'Fact 2', 'Born in the 1960s', 'Fact 3', 'From a CAF country']);
    expect(roundClues({ confed: 'CAF', position: 'DF', born: null, foot: 'right', facts: found })).toContain('Plays with the right foot');
  });

  it('are the ones and the order of a day in the game', () => {
    const inAll = (text: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, text]));
    const chips = new Map([['confed', 'UEFA', 'From a UEFA country'], ['position', 'MF', 'Midfielder'], ['decade', '1980', 'Born in the 1980s'], ['foot', 'left', 'Plays with the left foot']]
      .map(([kind, icon, text]) => [chipKey(kind!, icon!), inAll(text!)])) as never;
    for (const born of [1980, 1994]) {
      const draft = { confed: 'UEFA', position: 'MF', born, foot: 'left', facts: found, accepted: ['Vexor Pell'] };
      const stored = storedRound(draft as never, { display: inAll('Vexor Pell'), facts: found.map(inAll), accepted: [] } as never, chips, 'easy');
      if (!stored.ok) throw new Error(stored.why);
      expect(roundClues(draft)).toEqual(orderClues(stored.round.clues).map((c) => c.text.en));
    }
  });

  it('take the place of the planner’s words, which name the footballer', () => {
    expect(roundItem(round(null)).lines.map((l) => l.text)).toEqual(['Vexor Pell of Moon Town']);
    const lines = roundItem(round({ confed: 'UEFA', position: 'MF', born: 1980, facts: found })).lines.map((l) => l.text);
    expect(lines).toEqual(['1. Fact 1', '2. Midfielder', '3. Fact 2', '4. Born in the 1980s', '5. Fact 3', '6. From a UEFA country', '7. Fact 4', '8. Fact 5', '9. Fact 6', '10. Fact 7']);
  });

  it('leave the rounds of the other games as they are', () => {
    expect(roundItem(round({ facts: found.map((text) => ({ text })) })).lines.map((l) => l.text)).toEqual(['Vexor Pell of Moon Town', ...found]);
  });

  it('are shown as far as they can be read', () => {
    expect(roundClues({ confed: 'UEFA', position: 'constructor', born: { toString: null }, foot: 7, facts: [null, {}, 'Fact 1'] })).toEqual(['Fact 1', 'constructor', 'From a UEFA country']);
  });
});

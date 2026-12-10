import { describe, expect, it } from 'vitest';
import { parsePlayerClueFile } from '../../src/modules/auction/player-clue-cards.parser.js';
import { normalizeText } from '../../src/modules/auction/player-clue-cards.aliases.js';

describe('player-clue-cards.parser', () => {
  it('parses old format without difficulty', () => {
    const text = `Player 1 Clue 1: I started my career at Sporting CP. Clue 2: I won the Ballon d'Or multiple times. Clue 3: I play for Al-Nassr. Answer: Cristiano Ronaldo`;
    const { rows, errors } = parsePlayerClueFile(text, 'medium');

    expect(errors).toHaveLength(0);
    expect(rows).toHaveLength(1);
    expect(rows[0].answerName).toBe('Cristiano Ronaldo');
    expect(rows[0].clue1).toBe('I started my career at Sporting CP.');
    expect(rows[0].clue2).toBe("I won the Ballon d'Or multiple times.");
    expect(rows[0].clue3).toBe('I play for Al-Nassr.');
    expect(rows[0].difficulty).toBe('medium');
    expect(rows[0].difficultySource).toBe('default');
    expect(rows[0].warnings).toContain('difficulty_defaulted');
  });

  it('handles multiple entries in one text file', () => {
    const text = `Player 1 Clue 1: I am from Portugal. Clue 2: I won the Ballon d'Or. Clue 3: I play for Al-Nassr. Answer: Cristiano Ronaldo
Player 2 Clue 1: I am from Argentina. Clue 2: I won the World Cup. Clue 3: I play for Inter Miami. Answer: Lionel Messi
Player 3 Difficulty: hard Clue 1: I am from Croatia. Clue 2: I won the Champions League. Clue 3: I play for Real Madrid. Answer: Luka Modrić`;
    const { rows, errors } = parsePlayerClueFile(text, 'medium');

    expect(errors).toHaveLength(0);
    expect(rows).toHaveLength(3);
    expect(rows[0].answerName).toBe('Cristiano Ronaldo');
    expect(rows[1].answerName).toBe('Lionel Messi');
    expect(rows[2].answerName).toBe('Luka Modrić');
    expect(rows[2].difficulty).toBe('hard');
    expect(rows[0].rowIndex).toBe(1);
    expect(rows[1].rowIndex).toBe(2);
    expect(rows[2].rowIndex).toBe(3);
  });

  it('rejects a clue that leaks the full answer name', () => {
    const text = `Player 1 Clue 1: I am Lionel Messi from Argentina. Clue 2: I won the World Cup. Clue 3: I play for Inter Miami. Answer: Lionel Messi`;
    const { rows } = parsePlayerClueFile(text);

    expect(rows[0].validationErrors).toContainEqual(expect.stringContaining('contains the answer name'));
  });

  it('does NOT flag common football terms or a surname-only overlap', () => {
    // Clues full of record/World Cup/final etc. are normal content, not errors.
    const text = `Player 1 Clue 1: I hold the all-time scoring record in the World Cup final. Clue 2: I am the first and only to do this. Clue 3: I am a legendary striker. Answer: Some Player`;
    const { rows } = parsePlayerClueFile(text);

    expect(rows[0].validationErrors).toHaveLength(0);
    expect(rows[0].factRiskFlags).toHaveLength(0);
  });

  it('handles multiline format where clues are on separate lines', () => {
    const text = `Player 1
Clue 1: I am from Portugal.
Clue 2: I won the Ballon d'Or five times.
Clue 3: I play for Al-Nassr.
Answer: Cristiano Ronaldo`;
    const { rows, errors } = parsePlayerClueFile(text, 'medium');

    expect(errors).toHaveLength(0);
    expect(rows).toHaveLength(1);
    expect(rows[0].answerName).toBe('Cristiano Ronaldo');
    expect(rows[0].clue1).toBe('I am from Portugal.');
  });
});

describe('player-clue-cards.aliases', () => {
  it('normalizes accented text', () => {
    expect(normalizeText('Kylian Mbappé')).toBe('kylian mbappe');
    expect(normalizeText('Luka Modrić')).toBe('luka modric');
    expect(normalizeText('Andrés Iniesta')).toBe('andres iniesta');
  });
});

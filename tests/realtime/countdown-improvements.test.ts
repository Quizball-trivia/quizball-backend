import { describe, expect, it } from 'vitest';
import type { MatchQuestionEvaluation } from '../../src/modules/matches/matches.service.js';
import { __possessionInternals } from '../../src/realtime/possession-match-flow.js';
import { fuzzyMatchesAnswer } from '../../src/realtime/possession-answer-matching.js';
import { getQuestionDurationMs } from '../../src/realtime/possession-state.js';
import {
  calculateCountdownScore,
  calculatePutInOrderScore,
  calculateCluesScore,
} from '../../src/realtime/scoring.js';

const { normalizeAnswer, countdownMatch } = __possessionInternals;

// ── Helpers ──

function makeEvaluation(
  groups: Array<{ id: string; display: Record<string, string>; acceptedAnswers: string[] }>
): Extract<MatchQuestionEvaluation, { kind: 'countdown' }> {
  return {
    kind: 'countdown',
    answerGroups: groups.map((g) => ({
      id: g.id,
      display: g.display,
      acceptedAnswers: g.acceptedAnswers,
    })),
  };
}

const FOOTBALL_EVALUATION = makeEvaluation([
  { id: 'g1', display: { en: 'Ronaldo' }, acceptedAnswers: ['Ronaldo', 'Cristiano Ronaldo'] },
  { id: 'g2', display: { en: 'Messi' }, acceptedAnswers: ['Messi', 'Lionel Messi'] },
  { id: 'g3', display: { en: 'Neymar' }, acceptedAnswers: ['Neymar', 'Neymar Jr'] },
  { id: 'g4', display: { en: 'Mbappé' }, acceptedAnswers: ['Mbappé', 'Mbappe', 'Kylian Mbappe'] },
  { id: 'g5', display: { en: 'Ronaldinho' }, acceptedAnswers: ['Ronaldinho'] },
]);

// ── Timer constant tests ──

describe('timer constants', () => {
  it('clues duration scales with clue count at 10s per clue', () => {
    // Default (no clue count) uses CLUES_MAX_CLUES (5) × 10s = 50s as upper bound
    expect(getQuestionDurationMs('clues')).toBe(50000);
    expect(getQuestionDurationMs('clues', 3)).toBe(30000);
    expect(getQuestionDurationMs('clues', 5)).toBe(50000);
    // Clue counts above the max are clamped to CLUES_MAX_CLUES
    expect(getQuestionDurationMs('clues', 8)).toBe(50000);
  });
});

// ── normalizeAnswer tests ──

describe('normalizeAnswer', () => {
  it('strips punctuation but keeps letters and numbers', () => {
    expect(normalizeAnswer("O'Brien-Smith")).toBe('o brien smith');
  });
});

// ── Prefix matching tests ──

describe('countdownMatch — prefix matching', () => {
  it('accepts a unique 3-character prefix', () => {
    // "ney" matches only Neymar (g3)
    const result = countdownMatch(FOOTBALL_EVALUATION, 'ney', new Set());
    expect(result).not.toBeNull();
    expect(result!.id).toBe('g3');
  });

  it('rejects an ambiguous prefix that matches multiple groups', () => {
    // "ron" matches Ronaldo (g1) and Ronaldinho (g5) — ambiguous
    const result = countdownMatch(FOOTBALL_EVALUATION, 'ron', new Set());
    expect(result).toBeNull();
  });

  it('keeps an ambiguous prefix rejected even after one matching group is already found', () => {
    // "ron" still describes Ronaldo (found) and Ronaldinho (unfound), so the
    // player must type enough letters to identify Ronaldinho specifically.
    const result = countdownMatch(FOOTBALL_EVALUATION, 'ron', new Set(['g1']));
    expect(result).toBeNull();
  });

  it('accepts an ambiguous family after the typed prefix differentiates the remaining answer', () => {
    const result = countdownMatch(FOOTBALL_EVALUATION, 'ronaldi', new Set(['g1']));
    expect(result).not.toBeNull();
    expect(result!.id).toBe('g5');
  });

  it('rejects a prefix shorter than 3 characters', () => {
    // "me" is only 2 chars — below MIN_PREFIX_LENGTH
    const result = countdownMatch(FOOTBALL_EVALUATION, 'me', new Set());
    expect(result).toBeNull();
  });
});

// ── Exact/fuzzy match tests (existing behavior preserved) ──

describe('countdownMatch — exact and fuzzy matching', () => {
  it('accepts an exact match', () => {
    const result = countdownMatch(FOOTBALL_EVALUATION, 'Messi', new Set());
    expect(result).not.toBeNull();
    expect(result!.id).toBe('g2');
  });

  it('accepts fuzzy match with small Levenshtein distance', () => {
    // "Messy" is distance 1 from "Messi"
    const result = countdownMatch(FOOTBALL_EVALUATION, 'Messy', new Set());
    expect(result).not.toBeNull();
    expect(result!.id).toBe('g2');
  });

  it('rejects duplicated short aliases instead of consuming several answers with the same text', () => {
    const evalWithDuplicateAliases = makeEvaluation([
      { id: 'm1', display: { en: 'Marco Silva' }, acceptedAnswers: ['Marco Silva', 'mar'] },
      { id: 'm2', display: { en: 'Marcelo Bielsa' }, acceptedAnswers: ['Marcelo Bielsa', 'mar'] },
      { id: 'm3', display: { en: 'Mario Gomez' }, acceptedAnswers: ['Mario Gomez', 'mar'] },
    ]);

    expect(countdownMatch(evalWithDuplicateAliases, 'mar', new Set())).toBeNull();
    expect(countdownMatch(evalWithDuplicateAliases, 'mar', new Set(['m1', 'm2']))).toBeNull();
  });

  it('rejects an interior substring (not a whole-word) match', () => {
    // "aldo" sits inside "Ronaldo" but isn't a complete token, so it should
    // no longer match — only whole-word, prefix, suffix, or fuzzy-distance
    // matches are accepted.
    const result = countdownMatch(FOOTBALL_EVALUATION, 'aldo', new Set());
    expect(result).toBeNull();
  });

  it('accepts common club abbreviations in either direction', () => {
    const evalWithManchesterClubs = makeEvaluation([
      { id: 'mu', display: { en: 'Manchester United' }, acceptedAnswers: ['Man United', 'Man Utd'] },
      { id: 'mc', display: { en: 'Manchester City' }, acceptedAnswers: ['Man City'] },
    ]);

    expect(countdownMatch(evalWithManchesterClubs, 'Manchester United', new Set())?.id).toBe('mu');
    expect(countdownMatch(evalWithManchesterClubs, 'Manchester Utd', new Set())?.id).toBe('mu');
    expect(countdownMatch(evalWithManchesterClubs, 'Man United', new Set())?.id).toBe('mu');
    expect(countdownMatch(evalWithManchesterClubs, 'Manchester', new Set())).toBeNull();
  });

  it('skips already-found groups', () => {
    const result = countdownMatch(FOOTBALL_EVALUATION, 'Messi', new Set(['g2']));
    expect(result).toBeNull();
  });

  it('exact match takes priority over prefix match', () => {
    // Create evaluation where "Mes" is an exact accepted answer for g6
    // but "Messi" (g2) also has a prefix starting with "mes"
    const evalWithShortAnswer = makeEvaluation([
      { id: 'g2', display: { en: 'Messi' }, acceptedAnswers: ['Messi'] },
      { id: 'g6', display: { en: 'Mes' }, acceptedAnswers: ['Mes'] },
    ]);
    const result = countdownMatch(evalWithShortAnswer, 'Mes', new Set());
    // Exact/fuzzy match runs first, should match g6 exactly
    expect(result).not.toBeNull();
    expect(result!.id).toBe('g6');
  });
});

// ── Scoring formula tests ──

describe('calculateCountdownScore', () => {
  it('computes proportional score capped at 100', () => {
    expect(calculateCountdownScore(3, 5)).toBe(60);
    expect(calculateCountdownScore(5, 5)).toBe(100);
    expect(calculateCountdownScore(0, 5)).toBe(0);
    expect(calculateCountdownScore(1, 10)).toBe(10);
    expect(calculateCountdownScore(7, 10)).toBe(70);
  });

  it('rounds non-even divisions to clean 5-point buckets', () => {
    expect(calculateCountdownScore(1, 3)).toBe(35);
    expect(calculateCountdownScore(2, 3)).toBe(65);
    expect(calculateCountdownScore(2, 15)).toBe(15);
    expect(calculateCountdownScore(4, 15)).toBe(25);
  });

  it('returns 0 when totalGroups is 0', () => {
    expect(calculateCountdownScore(0, 0)).toBe(0);
    expect(calculateCountdownScore(5, 0)).toBe(0);
  });
});

describe('fuzzyMatchesAnswer', () => {
  it('does not fuzzy-match short inputs that are not whole words', () => {
    expect(fuzzyMatchesAnswer('joe', ['Jose Mourinho'])).toBe(false);
    expect(fuzzyMatchesAnswer('ake', ['Nathaniel'])).toBe(false);
  });
});

describe('calculatePutInOrderScore', () => {
  it('awards proportional points for matched positions', () => {
    expect(calculatePutInOrderScore(0, 5)).toBe(0);
    expect(calculatePutInOrderScore(3, 5)).toBe(60);
    expect(calculatePutInOrderScore(5, 5)).toBe(100);
    expect(calculatePutInOrderScore(1, 4)).toBe(25);
    expect(calculatePutInOrderScore(3, 4)).toBe(75);
    expect(calculatePutInOrderScore(4, 4)).toBe(100);
  });

  it('caps scores to the available item count', () => {
    expect(calculatePutInOrderScore(7, 5)).toBe(100);
    expect(calculatePutInOrderScore(1, 0)).toBe(0);
  });
});

describe('calculateCluesScore', () => {
  it('caps who-am-I scoring at 100 and steps down by clue', () => {
    expect(calculateCluesScore(true, 0)).toBe(100);
    expect(calculateCluesScore(true, 1)).toBe(80);
    expect(calculateCluesScore(true, 2)).toBe(60);
    expect(calculateCluesScore(true, 3)).toBe(40);
    expect(calculateCluesScore(true, 4)).toBe(20);
  });

  it('returns zero for wrong answers and never drops correct answers below 20', () => {
    expect(calculateCluesScore(false, 0)).toBe(0);
    expect(calculateCluesScore(true, 10)).toBe(20);
  });

});

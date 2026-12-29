import { describe, expect, it } from 'vitest';
import {
  buildNeeds,
  buildPlayerPreview,
  localDeskReviewBodySchema,
  mapReviewToMark,
} from '../../src/modules/harness/harness.local-desk.pure.js';
import type { HomeQuestion } from '../../src/modules/harness/harness.home-checks.rules.js';
import type { HomeStockLine } from '../../src/modules/harness/harness.home-stock.js';

// Invented-universe fixtures only (public repo).
describe('harness.local-desk.pure', () => {
  it('builds EN and KA player previews across Money Drop, Career Path, Missing XI, and Countdown', () => {
    const mcq: HomeQuestion = {
      id: 'q1',
      difficulty: 'easy',
      prompt: { en: 'Which side won the 2020 Lune Cup?', ka: 'რომელმა გუნდმა მოიგო 2020 წლის Lune Cup?' },
      payload: {
        type: 'mcq_single',
        options: [
          { text: { en: 'FC Tarnwick', ka: 'FC Tarnwick' }, is_correct: true },
          { text: { en: 'Ostra Vale', ka: 'Ostra Vale' }, is_correct: false },
        ],
      },
    };
    expect(buildPlayerPreview(mcq, 'en')).toMatchObject({
      prompt: 'Which side won the 2020 Lune Cup?',
      options: ['FC Tarnwick', 'Ostra Vale'],
      expected: 'FC Tarnwick',
    });
    expect(buildPlayerPreview(mcq, 'ka').prompt).toBe('რომელმა გუნდმა მოიგო 2020 წლის Lune Cup?');

    const career: HomeQuestion = {
      id: 'q2',
      difficulty: 'medium',
      prompt: null,
      payload: {
        type: 'career_path',
        clubs: [{ en: 'Dinamo Kura', ka: 'დინამო კურა' }, { en: 'Vlemsia', ka: 'ვლემსია' }],
        display_answer: { en: 'Arlan Moss', ka: 'არლან მოსი' },
      },
    };
    expect(buildPlayerPreview(career, 'ka')).toMatchObject({
      steps: ['დინამო კურა', 'ვლემსია'],
      expected: 'არლან მოსი',
    });

    const xi: HomeQuestion = {
      id: 'q3',
      difficulty: 'medium',
      prompt: null,
      payload: {
        type: 'missing_xi',
        team: { en: 'FC Alazani', ka: 'FC Alazani' },
        opponent: { en: 'Quib United', ka: 'Quib United' },
        match_label: { en: 'Autumn Final', ka: 'შემოდგომის ფინალი' },
        slots: [{ id: 's1', name: { en: 'Teo Varga', ka: 'თეო ვარგა' } }],
      },
    };
    expect(buildPlayerPreview(xi, 'en')).toMatchObject({
      heading: 'FC Alazani v Quib United',
      subheading: 'Autumn Final',
      slots: ['Teo Varga'],
    });
  });

  it('ranks 0-stock first-wave countries first and marks Missing XI honestly as unavailable from HQ', () => {
    const line = (over: Partial<HomeStockLine>): HomeStockLine => ({
      game: 'countdown',
      name: 'Countdown',
      market: 'ge',
      share: 'place',
      places: 1,
      on: false,
      days: 0,
      daysIfOpenPass: 0,
      ready: 0,
      open: 0,
      failed: 0,
      light: 'grey',
      missing: { items: 30, soft: 20 },
      ...over,
    });
    const needs = buildNeeds(
      [
        line({ game: 'careerPath', name: 'Career Path', market: 'es', daysIfOpenPass: 12 }),
        line({ game: 'missingXi', name: 'Missing XI', market: 'ge', daysIfOpenPass: 14 }),
        line({ game: 'countdown', name: 'Countdown', market: 'ge', daysIfOpenPass: 0 }),
        line({ game: 'moneyDrop', name: 'Money Drop', market: 'ge', daysIfOpenPass: 30 }),
      ],
      new Map([['ge', 'Georgia'], ['es', 'Spain']]),
      30
    );

    expect(needs.map((n) => n.id)).toEqual(['need-ge-countdown', 'need-ge-missingXi', 'need-es-careerPath']);
    expect(needs[0]!.makerAvailable).toBe(true);
    expect(needs[1]!.makerAvailable).toBe(false);
    expect(needs[1]!.makerNote).toMatch(/no HQ trigger yet/i);
  });

  it('validates review payloads and maps fact_wrong to hardStop', () => {
    expect(localDeskReviewBodySchema.safeParse({ game: 'moneyDrop', market: 'ge', action: 'not_good' }).success).toBe(false);
    expect(localDeskReviewBodySchema.safeParse({ game: 'moneyDrop', market: 'ge', action: 'change', note: '' }).success).toBe(false);

    const wrong = mapReviewToMark({ game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' });
    expect(wrong).toMatchObject({ mark: 'bad', reasons: ['wrong'], hardStop: true });

    const change = mapReviewToMark({ game: 'moneyDrop', market: 'ge', action: 'change', note: 'Tighten the Georgian wording' });
    expect(change).toMatchObject({ mark: 'bad', hardStop: false, note: 'change: Tighten the Georgian wording' });
  });
});

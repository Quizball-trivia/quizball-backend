import { describe, expect, it } from 'vitest';
import '../setup.js';

const { GRID_DAILY, gridAhead, gridDaysToFill, gridMinScore, gridRoundMessage, mostDifferent, variedEnough } = await import('../../src/modules/harness/harness.days.grid.js');
const { DRAWN_GAMES, isDrawnGame } = await import('../../src/modules/harness/harness.days.drawn.js');
const { EDITABLE_POLICIES } = await import('../../src/modules/harness/harness.schemas.js');

describe('Daily Tic Tac Toe days', () => {
  it('fills the days ahead that have no row, and a day asked for again once its board was dropped', () => {
    const stored = new Set(['2026-12-10', '2026-12-11']);
    expect(gridDaysToFill('2026-12-10', 3, stored, [], '9999-12-31')).toEqual(['2026-12-12', '2026-12-13']);
    // A dropped day beyond the days ahead still gets a board; one already stored, past or after the end does not.
    expect(gridDaysToFill('2026-12-10', 1, stored, ['2026-12-20', '2026-12-11', '2026-12-01'], '9999-12-31')).toEqual(['2026-12-20']);
    expect(gridDaysToFill('2026-12-10', 5, new Set(), ['2026-12-30'], '2026-12-11')).toEqual(['2026-12-10', '2026-12-11']);
  });

  it('reads its settings and falls back to the defaults on anything that is not a sensible number', () => {
    expect(gridAhead(14)).toBe(14);
    expect(gridAhead(400)).toBe(90);
    expect(gridAhead('14')).toBe(GRID_DAILY.ahead);
    expect(gridAhead(undefined)).toBe(GRID_DAILY.ahead);
    expect(gridMinScore(0.7)).toBe(0.7);
    for (const bad of [0, 1, -1, '0.7', null, undefined]) expect(gridMinScore(bad)).toBe(GRID_DAILY.minScore);
  });

  describe('boards that do not repeat each other', () => {
    const six = (...own: string[]) => [...own, ...Array.from({ length: 6 - own.length }, () => `Zorq ${n += 1}`)];
    let n = 0;
    const on = (i: number) => `2027-03-${String(i).padStart(2, '0')}`;

    it('at most three clues shared with either of the two before and the two after', () => {
      // Nine days of others around, so that a third of them is no limit here.
      const shown = [...[1, 2, 3, 4, 5, 6, 7].map((i) => ({ day: on(i), clues: six() })), { day: on(8), clues: six('A', 'B', 'C', 'D') }, { day: on(9), clues: six() }];
      expect(variedEnough(on(10), six('A', 'B', 'C', 'D'), shown)).toBe(false);
      expect(variedEnough(on(10), six('A', 'B', 'C'), shown)).toBe(true);
      // Two boards on, it is far enough.
      expect(variedEnough(on(11), six('A', 'B', 'C', 'D'), [...shown, { day: on(10), clues: six() }])).toBe(true);
      // A gap is filled: the boards after it count as well.
      expect(variedEnough(on(7), six('A', 'B', 'C', 'D'), shown.filter((s) => s.day !== on(7)))).toBe(false);
    });

    it('no clue on more than a third of the days in any thirty', () => {
      const every = (k: number, days: number) => Array.from({ length: days }, (_, i) => ({ day: on(i + 1), clues: i % k === 0 ? six('A') : six() }));
      expect(variedEnough(on(13), six('A'), every(3, 12))).toBe(true);
      expect(variedEnough(on(12), six('A'), [...every(3, 11), { day: on(13), clues: six('A') }])).toBe(false);
      // Older than thirty days counts no more.
      const old = Array.from({ length: 10 }, (_, i) => ({ day: `2027-01-${String(i + 1).padStart(2, '0')}`, clues: six('A') }));
      expect(variedEnough(on(1), six('A'), old)).toBe(true);
    });

    it('takes the board whose clues were seen least, the first of equals, and none that repeats', () => {
      const shown = [{ day: on(1), clues: six('A', 'B') }, { day: on(2), clues: six() }, { day: on(3), clues: six() }, { day: on(4), clues: six() }];
      const [a, b, c] = [{ id: 'a', clues: six('A', 'B') }, { id: 'b', clues: six('A') }, { id: 'c', clues: six('B') }];
      expect(mostDifferent(on(5), [a, b, c], shown)?.id).toBe('b');
      expect(mostDifferent(on(2), [{ id: 'same', clues: shown[0]!.clues }], shown.filter((s) => s.day !== on(2)))).toBeUndefined();
    });
  });

  it('says in the log what a round did', () => {
    expect(gridRoundMessage([], 0, false, 'schedule')).toBeNull();
    expect(gridRoundMessage(['2026-12-12'], 0, false, 'schedule')).toBe('Daily Tic Tac Toe: HQ drew 1 day (2026-12-12), asked by schedule');
    expect(gridRoundMessage(['2026-12-12', '2026-12-13'], 2, false, 'Nika')).toBe('Daily Tic Tac Toe: HQ drew 2 days (2026-12-12 to 2026-12-13); 2 days have no board: the pool has too few boards that score high enough, asked by Nika');
    expect(gridRoundMessage([], 0, true, 'schedule')).toContain('held back');
  });

  it('is a game HQ draws, with settings an owner can change', () => {
    expect(isDrawnGame('grid-daily')).toBe(true);
    expect(DRAWN_GAMES['grid-daily'].table).toBe('grid_daily_days');
    expect(EDITABLE_POLICIES['days.grid-daily.ahead'].safeParse(30).success).toBe(true);
    expect(EDITABLE_POLICIES['days.grid-daily.store'].safeParse(false).success).toBe(true);
    expect(EDITABLE_POLICIES['days.grid-daily.min-score'].safeParse(0.6).success).toBe(true);
    expect(EDITABLE_POLICIES['days.grid-daily.min-score'].safeParse(1).success).toBe(false);
  });
});

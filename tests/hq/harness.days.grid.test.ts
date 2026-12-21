import { describe, expect, it } from 'vitest';
import '../setup.js';

const { GRID_DAILY, gridAhead, gridDaysToFill, gridMinScore, gridRoundMessage } = await import('../../src/modules/harness/harness.days.grid.js');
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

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

    it('a third is counted from six boards on; before that the three shared clues decide', () => {
      const few = [{ day: on(1), clues: six('A', 'B', 'C') }, { day: on(2), clues: six('A', 'B') }];
      expect(variedEnough(on(4), six('A', 'B', 'C'), few)).toBe(true);
      expect(variedEnough(on(4), six('A', 'B', 'C', few[1]!.clues[5]!), few)).toBe(true);
      const five = [1, 2, 3, 4, 5].map((i) => ({ day: on(i), clues: i <= 2 ? six('A') : six() }));
      expect(variedEnough(on(5), six('A'), five.slice(0, 4))).toBe(true);
      expect(variedEnough(on(6), six('A'), five)).toBe(false);
    });

    it('no clue stands on more than two days running, whichever of the days is filled last', () => {
      const a = (...days: number[]) => days.map((i) => ({ day: on(i), clues: six('A') }));
      expect(variedEnough(on(3), six('A'), a(1, 2))).toBe(false);
      expect(variedEnough(on(2), six('A'), a(1, 3))).toBe(false);
      expect(variedEnough(on(1), six('A'), a(2, 3))).toBe(false);
      expect(variedEnough(on(3), six('A'), a(2))).toBe(true);
      // A day of the world's in between ends the run.
      expect(variedEnough(on(4), six('A'), a(1, 2))).toBe(true);
      expect(variedEnough(on(3), six('B'), a(1, 2))).toBe(true);
    });

    it('days count, not boards: a country whose every board has one of two clues gets two days of three', () => {
      const left = Array.from({ length: 30 }, (_, i) => ({ clues: six(i % 2 ? 'A' : 'B') }));
      const shown: Array<{ day: string; clues: string[] }> = [];
      for (let i = 1; i <= 30; i += 1) {
        const board = left.find((b) => variedEnough(on(i), b.clues, shown));
        if (board) { left.splice(left.indexOf(board), 1); shown.push({ day: on(i), clues: board.clues }); }
      }
      expect(shown.length).toBe(20);
      for (const clue of ['A', 'B']) expect(shown.filter((s) => s.clues.includes(clue)).length).toBe(10);
    });

    it('a country with fifty good boards gets its first month full', () => {
      // Nine clues of its own, each on at most fifteen of the fifty, and thirty others, each on at most ten.
      const own = Array.from({ length: 9 }, (_, i) => `Own ${i}`), others = Array.from({ length: 30 }, (_, i) => `Other ${i}`);
      const boards = Array.from({ length: 50 }, (_, i) => ({ id: i, clues: [own[i % 9]!, own[(i + 1 + (Math.floor(i / 9) % 8)) % 9]!, ...[0, 7, 13, 22].map((k) => others[(i * 11 + k + Math.floor(i / 30)) % 30]!)] }));
      for (const clue of [...own, ...others]) expect(boards.filter((b) => b.clues.includes(clue)).length).toBeLessThanOrEqual(own.includes(clue) ? 15 : 10);
      expect(boards.every((b) => new Set(b.clues).size === 6)).toBe(true);
      const shown: Array<{ day: string; clues: string[] }> = [];
      const left = [...boards];
      for (let i = 1; i <= 30; i += 1) {
        const board = mostDifferent(on(i), left, shown);
        if (!board) continue;
        left.splice(left.indexOf(board), 1);
        shown.push({ day: on(i), clues: board.clues });
      }
      expect(shown.map((s) => s.day)).toEqual(Array.from({ length: 30 }, (_, i) => on(i + 1)));
      for (const clue of [...own, ...others]) expect(shown.filter((s) => s.clues.includes(clue)).length).toBeLessThanOrEqual(10);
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

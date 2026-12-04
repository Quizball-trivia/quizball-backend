import { describe, expect, it } from 'vitest';
import { computeStandings, monthWindow, placesFor, type Activation, type CompetitionMode, type FanDayRow } from '../../src/modules/top-fan/top-fan.rules.js';
import { OLD_GUARD_LEVEL, xpToReachLevel } from '../../src/modules/top-fan/old-guard.js';
import { getProgressionFromTotalXp } from '../../src/modules/progression/progression.logic.js';

const row = (userId: string, game: string, day: string, p: Partial<FanDayRow> = {}): FanDayRow => ({
  userId, game, day, all: 0, live: 0, liveGood: 0, gtg: 0, gtgGood: 0, play: 0, ...p,
});
const play = (userId: string, game: string, day: string, n: number) => row(userId, game, day, { all: n, play: n });
const days = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `2026-10-${String(from + i).padStart(2, '0')}`);
const field = (game: string, n: number) => Array.from({ length: n }, (_, i) => play(`f${i}`, game, '2026-10-01', 1));
const W = { first: '2026-10-01' };
const on = (eligibleFrom: string, mode: CompetitionMode): Activation => ({ eligibleFrom, mode });
const FIRST = new Map<string, Activation>([
  ['g', on('2026-09-01', 'replayable')], ['d', on('2026-09-01', 'once_a_day')], ['tenable', on('2026-09-01', 'both')],
  ['guess_the_goal', on('2026-01-01', 'once_a_day')], ['draft', on('2026-10-01', 'both')],
]);

describe('Top Fan rule (pure)', () => {
  it('month window: freeze the 2nd 06:00 UTC, worn the following month', () => {
    const w = monthWindow('2026-12')!;
    expect(w.first).toBe('2026-12-01');
    expect(w.last).toBe('2026-12-31');
    expect(w.cutoff.toISOString()).toBe('2027-01-02T06:00:00.000Z');
    expect(w.validFrom.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(w.validUntil.toISOString()).toBe('2027-02-02T06:00:00.000Z');
    expect(monthWindow('2026-13')).toBeNull();
    expect(monthWindow('2026-1')).toBeNull();
  });

  it('places: top 1 % rounded up, at least 2', () => {
    expect(placesFor(199)).toBe(2);
    expect(placesFor(200)).toBe(2);
    expect(placesFor(201)).toBe(3);
    expect(placesFor(3817)).toBe(39);
  });

  it('a replayable fan day needs 3 finishes; a live puzzle 1; Guess the Goal all 5', () => {
    const rows = [
      ...field('g', 200),
      ...days(10).map((d) => play('two', 'g', d, 2)),
      ...days(10).map((d) => play('three', 'g', d, 3)),
      ...field('d', 200).map((r) => ({ ...r, game: 'd', live: 1, play: 0 })),
      ...days(10).map((d) => row('daily', 'd', d, { all: 1, live: 1 })),
    ];
    const [d, g] = computeStandings(rows, FIRST, W);
    expect(g!.qualifiers.map((q) => q.userId)).toEqual(['three']);
    expect(d!.qualifiers.map((q) => q.userId)).toEqual(['daily']);
    const gtg = computeStandings([
      ...Array.from({ length: 200 }, (_, i) => row(`f${i}`, 'guess_the_goal', '2026-10-01', { all: 1, gtg: 1 })),
      ...days(10).map((d) => row('five', 'guess_the_goal', d, { all: 5, gtg: 5 })),
      ...days(10).map((d) => row('four', 'guess_the_goal', d, { all: 4, gtg: 4 })),
    ], FIRST, W)[0]!;
    expect(gtg.qualifiers.map((q) => q.userId)).toEqual(['five']);
  });

  it('a game with both rules: either one makes the day', () => {
    const rows = [
      ...field('ranked:tenable', 200),
      ...days(5).map((d) => row('mix', 'tenable_daily', d, { all: 1, live: 1 })),
      ...days(5, 6).map((d) => play('mix', 'ranked:tenable', d, 3)),
    ];
    const [t] = computeStandings(rows, FIRST, W);
    expect(t!.game).toBe('tenable');
    expect(t!.qualifiers.map((q) => [q.userId, q.fanDays])).toEqual([['mix', 10]]);
  });

  it('a day with 100+ finishes is held for review; stake games never count', () => {
    const rows = [...field('g', 200), ...days(10).map((d, i) => play('grinder', 'g', d, i === 0 ? 120 : 3)), ...field('free_kicks', 300)];
    const out = computeStandings(rows, new Map([...FIRST, ['free_kicks', on('2026-01-01', 'replayable')]]), W);
    expect(out.map((g) => g.game)).toEqual(['g']);
    expect(out[0]!.status).toBe('no_qualifier');
    expect(out[0]!.heldDays).toBe(1);
  });

  it('a game counts from its recorded activation: none = not activated, after the 1st = partial month', () => {
    const rows = [...field('g', 250), ...days(12).map((d) => play('fan', 'g', d, 3))];
    expect(computeStandings(rows, new Map(), W)[0]).toMatchObject({ status: 'not_activated', qualifiers: [] });
    expect(computeStandings(rows, new Map([['g', on('2026-10-02', 'replayable')]]), W)[0]).toMatchObject({ status: 'partial_month', qualifiers: [] });
    expect(computeStandings(rows, new Map([['g', on('2026-10-01', 'replayable')]]), W)[0]).toMatchObject({ status: 'awarded', eligibleFrom: '2026-10-01' });
  });

  it('Draft, 200 players: two tied on fan days and capped finishes share the last place (solved dailies do not split them)', () => {
    const daily = (u: string, d: string, good: boolean) => row(u, 'draft', d, { all: 1, live: 1, liveGood: good ? 1 : 0 });
    const mixed = (u: string, good: boolean) => [...days(5).map((d) => daily(u, d, good)), ...days(7, 6).map((d) => play(u, 'draft', d, 3))];
    const rows = [
      ...field('draft', 197),
      ...days(20).map((d) => play('top', 'draft', d, 3)),
      ...mixed('solver', true),
      ...mixed('plain', false),
    ];
    const [g] = computeStandings(rows, FIRST, W);
    expect(g).toMatchObject({ game: 'draft', players: 200, places: 2, mode: 'both' });
    expect(g!.qualifiers.map((q) => [q.userId, q.position, q.fanDays, q.finishes])).toEqual([['top', 1, 20, 60], ['plain', 2, 12, 26], ['solver', 2, 12, 26]]);
  });

  it('the recorded mode, not the month\'s finishes, picks the tie-break: Draft with zero free-play finishes', () => {
    // Only daily finishes this month. 'grinder' finished a second daily on one day and solved none; 'solver' solved all.
    const daily = (u: string, d: string, n: number, good: boolean) => row(u, 'draft', d, { all: n, live: n, liveGood: good ? n : 0 });
    const rows = [
      ...Array.from({ length: 197 }, (_, i) => daily(`f${i}`, '2026-10-01', 1, false)),
      ...days(20).map((d) => daily('top', d, 1, true)),
      ...days(12, 2).map((d) => daily('solver', d, 1, true)),
      ...days(12, 2).map((d, i) => daily('grinder', d, i === 0 ? 2 : 1, false)),
    ];
    const [both] = computeStandings(rows, FIRST, W);
    expect(both).toMatchObject({ mode: 'both', status: 'awarded', players: 200, places: 2 });
    expect(both!.qualifiers.map((q) => [q.userId, q.position, q.fanDays, q.finishes])).toEqual([['top', 1, 20, 20], ['grinder', 2, 12, 13]]);
    const [once] = computeStandings(rows, new Map([['draft', on('2026-10-01', 'once_a_day')]]), W);
    expect(once!.qualifiers.map((q) => [q.userId, q.position, q.goodDays])).toEqual([['top', 1, 20], ['solver', 2, 12]]);
    // A replayable game: one daily finish is not a fan day.
    const [rep] = computeStandings(rows, new Map([['draft', on('2026-10-01', 'replayable')]]), W);
    expect(rep).toMatchObject({ mode: 'replayable', status: 'no_qualifier' });
  });

  it('Old Guard threshold is legacy level 20 by the legacy formula', () => {
    expect(getProgressionFromTotalXp(xpToReachLevel(OLD_GUARD_LEVEL)).level).toBe(20);
    expect(getProgressionFromTotalXp(xpToReachLevel(OLD_GUARD_LEVEL) - 1).level).toBe(19);
  });
});

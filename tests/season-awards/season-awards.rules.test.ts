import { describe, expect, it } from 'vitest';
import {
  CUP_GAMES, REGULAR_MIN_DAYS, TOTS_SLOTS, assign, computeSeason, digestOf, longestStreak, parseTitleScope, titleScope, topPct,
  type MemberActivity, type QuizMatchStats, type RankedFinal, type SeasonInput, type Score,
} from '../../src/modules/season-awards/season-awards.rules.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const days = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);
const member = (n: number, d: number, extra: Partial<MemberActivity> = {}): MemberActivity => ({
  userId: id(n), createdAt: '2026-05-01T00:00:00.000Z', country: 'GE', days: days(d), plays: d * 3, games: { quiz_match: d * 3 },
  bigDay: { day: 0, plays: 3 }, ...extra,
});
const qm = (n: number, extra: Partial<QuizMatchStats> = {}): QuizMatchStats => ({
  userId: id(n), matches: 10, wins: 5, rankedVsHumans: 5, rankedWinsVsHumans: 2, rankedMatches: 10, rankedWins: 5, goals: 10, correct: 50,
  avgMs: 5000, bestGoals: 3, bestGoalsAt: '2026-08-01T00:00:00Z', night: 0, early: 0, hours: 2, favHour: 20, favDow: 2, ...extra,
});
const rk = (n: number, rp: number, grade = 11, tier = 'GOAT'): RankedFinal => ({ userId: id(n), rp, tier, grade });

function input(over: Partial<SeasonInput> = {}): SeasonInput {
  return { season: 2, from: '2026-07-20T21:27:36.000Z', to: '2026-12-15T20:00:00.000Z', seasonDays: 143, members: [], ranked: [], quizMatch: [], scores: {}, rooms: {}, rivals: [], excluded: [], ...over };
}
const awardsOf = (r: ReturnType<typeof computeSeason>, award: string) => r.awards.filter((a) => a.award === award);

describe('season awards rules', () => {
  it('longest streak and top %', () => {
    expect(longestStreak([0, 1, 2, 5, 6, 7, 8, 20])).toEqual({ len: 4, from: 5, to: 8 });
    expect(longestStreak([])).toEqual({ len: 0, from: 0, to: 0 });
    expect(topPct([10, 9, 9, 5, 1], 9)).toBe(20);
    expect(topPct([10, 9, 9, 5, 1], 10)).toBe(0);
  });

  it('assigns at minimum total rank, never twice, leaving impossible rows empty', () => {
    const I = Infinity;
    expect(assign([[0, 1, I], [0, I, I], [I, 0, 1]])).toEqual([1, 0, 2]);
    expect(assign([[I, I], [0, 1]])).toEqual([-1, 0]);
  });

  it('everyone gets the badge; 5+ days the frame; 20+ the regular frame and a story', () => {
    const r = computeSeason(input({ members: [member(1, 2), member(2, 5), member(3, REGULAR_MIN_DAYS)] }));
    expect(awardsOf(r, 'member').map((a) => a.userId)).toEqual([id(1), id(2), id(3)]);
    expect(awardsOf(r, 'frame').map((a) => a.userId)).toEqual([id(2), id(3)]);
    expect(awardsOf(r, 'regular').map((a) => a.userId)).toEqual([id(3)]);
    expect(r.recaps.find((x) => x.userId === id(1))!.story).toBeNull();
    expect(r.recaps.find((x) => x.userId === id(3))!.story!.streak.len).toBe(REGULAR_MIN_DAYS);
    expect(r.totals).toEqual({ members: 3, frame: 2, regular: 1, placed: 0 });
  });

  it('podium by final RP; excluded accounts win nothing individual but keep the everyone rewards', () => {
    const r = computeSeason(input({
      members: [member(1, 30), member(2, 30), member(3, 30), member(4, 30)],
      ranked: [rk(1, 900), rk(2, 800), rk(3, 700), rk(4, 1000)],
      excluded: [id(4)],
    }));
    expect(['champion', 'silver', 'bronze'].map((k) => awardsOf(r, k)[0]!.userId)).toEqual([id(1), id(2), id(3)]);
    expect(r.awards.filter((a) => a.userId === id(4)).map((a) => a.award).sort()).toEqual(['frame', 'member', 'regular']);
  });

  it('Old Guard is the oldest regular whose account was made after 1 July 2026, Georgia time', () => {
    const r = computeSeason(input({ members: [
      member(1, 30), member(2, 30, { createdAt: '2026-07-01T19:59:59.000Z' }), member(3, 30, { createdAt: '2026-07-03T00:00:00.000Z' }),
      member(4, REGULAR_MIN_DAYS, { createdAt: '2026-07-01T20:00:01.000Z' }), member(5, REGULAR_MIN_DAYS - 1, { createdAt: '2026-07-01T20:00:00.000Z' }),
    ] }));
    expect(awardsOf(r, 'old_guard').map((a) => a.userId)).toEqual([id(4)]);
    expect(awardsOf(computeSeason(input({ members: [member(1, 30)] })), 'old_guard')).toEqual([]);
  });

  it('spread awards skip the podium and earlier spread winners', () => {
    const r = computeSeason(input({
      members: [member(1, 30), member(2, 30), member(3, 30), member(4, 30), member(5, 30)],
      ranked: [rk(1, 900), rk(2, 800), rk(3, 700)],
      quizMatch: [qm(1, { correct: 900 }), qm(2, { correct: 800 }), qm(3, { correct: 700 }), qm(4, { correct: 600, rankedMatches: 300, rankedWins: 290 }), qm(5, { correct: 500 })],
    }));
    expect(awardsOf(r, 'invincible')[0]!.userId).toBe(id(4));
    expect(awardsOf(r, 'encyclopedia')[0]!.userId).toBe(id(5));
  });

  it('joint medals: Explorer and Ever-present can have several winners; exclusive ones one per scope', () => {
    const r = computeSeason(input({
      members: [member(1, 143, { games: { a: 1, b: 1, c: 1 } }), member(2, 143, { games: { a: 1, b: 1, c: 1 } }), member(3, 10)],
    }));
    expect(awardsOf(r, 'explorer').map((a) => a.userId)).toEqual([id(1), id(2)]);
    expect(awardsOf(r, 'ever_present')).toHaveLength(2);
    const exclusive = r.awards.filter((a) => a.exclusive).map((a) => `${a.award}:${a.scope}`);
    expect(new Set(exclusive).size).toBe(exclusive.length);
  });

  it('a cup per game; the team fills every place with a different member', () => {
    const ms = Array.from({ length: 40 }, (_, i) => member(i + 1, 25));
    const scores: Record<string, Score[]> = {};
    const rooms: Record<string, Score[]> = {};
    CUP_GAMES.forEach((g, k) => {
      const rows = ms.slice(k, k + 12).map((m, i) => ({ userId: m.userId, value: 100 - i, days: 10 }));
      if (g.source === 'room') rooms[g.ref!] = rows;
      else scores[g.key] = rows;
    });
    const r = computeSeason(input({ members: ms, quizMatch: ms.slice(0, 12).map((m, i) => qm(i + 1, { goals: 100 - i })), scores, rooms }));
    expect(awardsOf(r, 'cup')).toHaveLength(CUP_GAMES.length);
    expect(r.tots).toHaveLength(TOTS_SLOTS.length);
    expect(new Set(r.tots.map((t) => t.userId)).size).toBe(TOTS_SLOTS.length);
    expect(r.tots.every((t) => t.gameRank >= 1 && t.gameRank <= 10)).toBe(true);
  });

  it('with fewer candidates than places the team is partly filled, never repeating anyone', () => {
    const ms = Array.from({ length: 5 }, (_, i) => member(i + 1, 25));
    const scores: Record<string, Score[]> = {};
    for (const g of CUP_GAMES) if (g.source !== 'room') scores[g.key] = ms.map((m, i) => ({ userId: m.userId, value: 10 - i }));
    const r = computeSeason(input({ members: ms, scores }));
    expect(r.tots).toHaveLength(5);
    expect(new Set(r.tots.map((t) => t.userId)).size).toBe(5);
  });

  it('the digest is stable and changes with the result', () => {
    const r = computeSeason(input({ members: [member(1, 30)] }));
    expect(digestOf(r)).toBe(digestOf(computeSeason(input({ members: [member(1, 30)] }))));
    expect(digestOf(r)).not.toBe(digestOf(computeSeason(input({ members: [member(1, 31)] }))));
  });

  it('title scopes round-trip', () => {
    expect(parseTitleScope(titleScope(2, 'cup', 'tenable'))).toEqual({ season: '2', award: 'cup', scope: 'tenable' });
    expect(parseTitleScope(titleScope(2, 'champion', ''))).toEqual({ season: '2', award: 'champion' });
    expect(parseTitleScope('S2')).toBeNull();
  });

  it('Lightning goes to the fastest average answer', () => {
    const r = computeSeason(input({
      members: [member(1, 30), member(2, 30)],
      quizMatch: [qm(1, { matches: 250, avgMs: 4200 }), qm(2, { matches: 250, avgMs: 850 })],
    }));
    expect(awardsOf(r, 'lightning')[0]!.userId).toBe(id(2));
  });

  it('podium ties follow the archive: equal RP, the earlier last ranked match first', () => {
    const r = computeSeason(input({
      members: [member(1, 30), member(2, 30)],
      ranked: [{ ...rk(1, 900), archiveRank: 2 }, { ...rk(2, 900), archiveRank: 1 }],
    }));
    expect(awardsOf(r, 'champion')[0]!.userId).toBe(id(2));
  });

  it('Daily Hero counts finished daily days and classic completions', () => {
    const r = computeSeason(input({
      members: [member(1, 30), member(2, 30)],
      scores: { tenable: [{ userId: id(1), value: 500, days: 10 }, { userId: id(2), value: 900, days: 3 }], daily_classics: [{ userId: id(2), value: 4, days: 4 }] },
    }));
    expect(awardsOf(r, 'daily_hero')[0]).toMatchObject({ userId: id(1), params: { runs: 10 } });
  });

  it('a very large season does not overflow the stack', () => {
    const many = Array.from({ length: 150_000 }, (_, i) => member(i + 1, 1, { games: { a: 1 } }));
    expect(() => computeSeason(input({ members: many, quizMatch: many.slice(0, 1000).map((m, i) => qm(i + 1, { bestGoals: 3 })) }))).not.toThrow();
  });
});

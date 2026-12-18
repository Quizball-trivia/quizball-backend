import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({ sql: () => { throw new Error('no database in this test'); } }));
const { buildTableDerbyDashboard } = await import('../../src/modules/partner-stats/table-derby-dashboard.js');
type StoredDay = Parameters<typeof buildTableDerbyDashboard>[0][number];

const TODAY = '2026-12-17';
const dayBefore = (n: number) => {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

/** A stored day with detail: every detail figure is `n`, players `active`. */
const row = (back: number, n: number | null = 1, active = 10): StoredDay => ({
  day: dayBefore(back),
  total_users: 2000 - back,
  new_users: 2,
  active_users: active,
  active_7d: 700,
  active_30d: 2100,
  matches: 5,
  matches_created: n,
  matches_voided: n,
  stat_sniper_attempts: n,
  stat_sniper_completed: n,
  football_logic_attempts: n === null ? null : 0,
  football_logic_completed: n === null ? null : 0,
  put_in_order_attempts: n,
  put_in_order_completed: n,
  career_path_attempts: n,
  career_path_completed: n,
  practice_runs: n,
  updated_at: '2026-12-17T08:00:00Z',
  detail_updated_at: n === null ? null : '2026-12-17T08:00:01Z',
});

/** 30 days, newest first, as the repo reads them. */
const month = (tweak: (back: number) => StoredDay = (back) => row(back)) => Array.from({ length: 30 }, (_, back) => tweak(back));

describe('buildTableDerbyDashboard', () => {
  it('takes unique players from the latest day and sums everything else over each period', () => {
    const board = buildTableDerbyDashboard(month());
    expect(board.day).toBe(TODAY);
    expect(board.totalUsers).toBe(2000);
    expect(board.today).toMatchObject({ fromDay: TODAY, players: 10, newPlayers: 2, matchesSettled: 5, practiceRuns: 1 });
    expect(board.last7Days).toMatchObject({ fromDay: dayBefore(6), players: 700, newPlayers: 14, matchesSettled: 35, matchesCreated: 7 });
    expect(board.last30Days).toMatchObject({ fromDay: dayBefore(29), players: 2100, newPlayers: 60, practiceRuns: 30 });
    expect(board.last30Days?.dailies).toEqual({
      attempts: 90,
      completed: 90,
      games: {
        statSniper: { attempts: 30, completed: 30 },
        footballLogic: { attempts: 0, completed: 0 },
        putInOrder: { attempts: 30, completed: 30 },
        careerPath: { attempts: 30, completed: 30 },
      },
    });
    expect(board.days).toHaveLength(30);
    expect(board.days[0]!.day).toBe(dayBefore(29));
    expect(board.days.at(-1)!.day).toBe(TODAY);
    expect(board.countsUpdatedAt).toBe('2026-12-17T08:00:00.000Z');
  });

  it('shows no period figure that a missing day or a missing detail would make smaller', () => {
    const rows = month().filter((r) => r.day !== dayBefore(10)); // never synced
    rows[3] = row(3, null); // synced before the detail existed
    const board = buildTableDerbyDashboard(rows);
    expect(board.today).toMatchObject({ newPlayers: 2, practiceRuns: 1 });
    expect(board.last7Days).toMatchObject({ newPlayers: 14, practiceRuns: null, matchesCreated: null, dailies: null });
    expect(board.last30Days).toMatchObject({ players: 2100, newPlayers: null, matchesSettled: null, practiceRuns: null });
    expect(board.days.find((d) => d.day === dayBefore(3))).toMatchObject({ practiceRuns: null, dailies: null, matchesSettled: 5 });
    expect(board.days).toHaveLength(29);
  });

  it('dates the counts and the detail by the latest day (re-read every 5 minutes)', () => {
    const rows = month();
    rows[0] = { ...row(0), updated_at: '2026-12-17T08:05:00Z', detail_updated_at: '2026-12-17T08:05:01Z' };
    rows[5] = { ...row(5), detail_updated_at: '2026-12-16T10:00:00Z' };
    const board = buildTableDerbyDashboard(rows);
    expect(board.countsUpdatedAt).toBe('2026-12-17T08:05:00.000Z');
    expect(board.detailUpdatedAt).toBe('2026-12-17T08:05:01.000Z');
  });

  it('is empty until the first sync', () => {
    expect(buildTableDerbyDashboard([])).toMatchObject({ day: null, today: null, last7Days: null, last30Days: null, days: [] });
  });
});

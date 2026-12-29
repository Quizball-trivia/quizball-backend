import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

// HQ and the other lists, with an invented game in new-games.ts and nowhere else. The tests of the table of games and of HQ's
// lists run here once more with it: what they ask of every game, a new one has by itself.
vi.mock('../../src/modules/games/new-games.js', async (original) => {
  const { MOON_BALL } = await import('./moon-ball.js');
  const actual = await original<typeof import('../../src/modules/games/new-games.js')>();
  return { ...actual, ...actual.listNewGames({ ...actual.NEW_GAMES, 'moon-ball': MOON_BALL }) };
});
vi.mock('../../src/modules/new-games/new-games.code.js', async (original) => {
  const { MOON_CODE } = await import('./moon-ball.js');
  const actual = await original<typeof import('../../src/modules/new-games/new-games.code.js')>();
  return { NEW_GAME_CODE: { ...actual.NEW_GAME_CODE, 'moon-ball': MOON_CODE }, codeOf: (key: string) => (key === 'moon-ball' ? MOON_CODE : actual.codeOf(key)) };
});
// The one line of its migration.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const file = '20270101000000_moon_ball.sql';
  return {
    ...fs,
    readdirSync: (path: string, ...rest: []) => [...fs.readdirSync(path, ...rest), ...(path === 'supabase/migrations' ? [file] : [])],
    readFileSync: (path: string, ...rest: ['utf8']) => (String(path).endsWith(file) ? "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-01-04');" : fs.readFileSync(path, ...rest)),
  };
});

await import('./game-table.test.js');
await import('../hq/harness.games.test.js');
await import('../hq/harness.game-checks.test.js');
await import('../hq/harness.flow.test.js');
await import('../hq/harness.content-map.test.js');

describe('an invented game that is only in new-games.ts', () => {
  it('has its place in every list', async () => {
    const { gameRows } = await import('../../src/modules/games/game-table.js');
    const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
    const { DRAWN_GAMES, lockOf } = await import('../../src/modules/harness/harness.days.drawn.js');
    const { REMADE_GAMES } = await import('../../src/modules/harness/harness.days.remake.js');
    const { REPORT_GAMES } = await import('../../src/modules/game-reports/game-reports.schemas.js');
    const { PLAY_GAME_SLUGS, DAILY_RUN_TABLES } = await import('../../src/modules/play/play.games.js');
    const { HISTORY_GAMES } = await import('../../src/modules/play/play.history.rules.js');
    const { DAILY_GAME_KEYS } = await import('../../src/modules/season-road/game-manifest.js');
    const { EDITABLE_POLICIES } = await import('../../src/modules/harness/harness.schemas.js');
    const { DAY_READERS } = await import('../../src/modules/harness/harness.content-map.js');
    const { rulesFor } = await import('../../src/modules/harness/harness.days.new.js');
    const { wantedDays } = await import('../../src/modules/harness/harness.output.js');
    const { GAME_CHECKS, gameNeeds } = await import('../../src/modules/harness/harness.game-checks.js');
    const { READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');
    const { REPORTS_REACH } = await import('../../src/modules/game-reports/game-reports.resolver.js');
    const { MAKERS, ROUTES } = await import('../../src/modules/harness/harness.flow.js');
    const row = gameRows().at(-1)!;
    expect(row).toMatchObject({ key: 'moon-ball', name: 'Moon Ball', ids: { tables: ['moon_ball_days', 'moon_ball_runs'] } });
    // Capability-driven stuck duty: clocked: true points to settleOverdue
    expect(row.duties?.stuck).toEqual({ by: 'place', at: 'src/modules/new-games/new-games.service.ts#settleOverdue' });
    expect(DAILY_GAMES.find((g) => g.key === ('moon-ball' as never))).toMatchObject({ label: 'Moon Ball', table: 'moon_ball_days', startsOn: '2027-01-04' });
    expect(wantedDays('moon-ball', { calendarEnds: null }, undefined, '2027-01-04')).toBe(30);
    expect(DRAWN_GAMES).toHaveProperty('moon-ball');
    expect(lockOf('moon-ball' as never)).toBe('new-games.moon-ball');
    for (const list of [REMADE_GAMES, REPORT_GAMES, PLAY_GAME_SLUGS, Object.keys(HISTORY_GAMES), Object.keys(DAY_READERS)]) expect(list).toContain('moon-ball');
    expect(REPORTS_REACH.daily.has('moon-ball')).toBe(true);
    expect(READ_PLACES.some((p) => p.game === 'moon-ball' && p.shelf === 'days')).toBe(true);
    expect(MAKERS.find((m) => m.key === 'draw')!.steps[0]!.games).toContain('moon-ball');
    expect(ROUTES['moon-ball']!.routes.some((r) => r.maker === 'draw')).toBe(true);
    expect(GAME_CHECKS['moon-ball']).toBeDefined();
    expect(gameNeeds('moon-ball', { alone: true, makes: 'HQ daily draw', refused: new Map() })).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'checked', state: 'ok' }),
      expect.objectContaining({ key: 'answers', state: 'none' }),
      expect.objectContaining({ key: 'reports', state: 'ok' }),
    ]));
    expect(DAILY_RUN_TABLES).toMatchObject({ moon_ball_runs: 'moon-ball' });
    expect(DAILY_GAME_KEYS).toMatchObject({ moon_ball: 'moon_ball' });
    for (const what of ['ahead', 'store', 'judge']) expect(EDITABLE_POLICIES).toHaveProperty([`days.moon-ball.${what}`]);
    expect(rulesFor('moon-ball').rules!.about).toContain('Three moon players');
  });

  it('answers under its own routes', async () => {
    const { newGamesRoutes } = await import('../../src/http/routes/new-games.routes.js');
    const paths = (r: { stack?: Array<{ route?: { path: string }; handle: unknown }> }): string[] => (r.stack ?? []).flatMap((l) => (l.route ? [l.route.path] : paths(l.handle as never)));
    expect(paths(newGamesRoutes() as never)).toEqual(expect.arrayContaining(['/start', '/next', '/answer', '/current', '/boards', '/leaderboard']));
  });
});

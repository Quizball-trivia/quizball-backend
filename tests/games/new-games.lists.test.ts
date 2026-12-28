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
    readFileSync: (path: string, ...rest: ['utf8']) => (String(path).endsWith(file) ? "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30);" : fs.readFileSync(path, ...rest)),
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
    expect(gameRows().at(-1)).toMatchObject({ key: 'moon-ball', name: 'Moon Ball', ids: { tables: ['moon_ball_days', 'moon_ball_runs'] } });
    expect(DAILY_GAMES.find((g) => g.key === ('moon-ball' as never))).toMatchObject({ label: 'Moon Ball', table: 'moon_ball_days', startsOn: '2027-01-04' });
    expect(DRAWN_GAMES).toHaveProperty('moon-ball');
    expect(lockOf('moon-ball' as never)).toBe('new-games.moon-ball');
    for (const list of [REMADE_GAMES, REPORT_GAMES, PLAY_GAME_SLUGS, Object.keys(HISTORY_GAMES), Object.keys(DAY_READERS)]) expect(list).toContain('moon-ball');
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

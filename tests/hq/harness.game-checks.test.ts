import { describe, expect, it } from 'vitest';
import '../setup.js';

const { GAME_CHECKS, gameNeeds, gamesWithoutChecks } = await import('../../src/modules/harness/harness.game-checks.js');
const { REPORT_GAMES } = await import('../../src/modules/game-reports/game-reports.schemas.js');
const { GAME_SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { GAMES } = await import('../../src/modules/harness/harness.games.js');
const { ROUTES } = await import('../../src/modules/harness/harness.flow.js');
const { madeAlone } = await import('../../src/modules/harness/harness.game-lines.js');

const refused = (rows: Record<string, [number, number, number]>) => new Map(Object.entries(rows).map(([g, [n, judged, right]]) => [g, { day: '2026-12-26', refused: n, judged, right }]));
const needs = (key: string, rows = refused({}), runs?: (id: string) => boolean) => Object.fromEntries(gameNeeds(key, { alone: true, makes: 'Moon maker', refused: rows, runs }).map((n) => [n.key, n]));

describe('what every game must have', () => {
  // A new game lands here first: say who makes its content (ROUTES), who checks it, whether typed answers are read again
  // every day and how a player reports a mistake (GAME_CHECKS). HQ shows what it still lacks.
  it('is written down for every game there is', () => {
    expect(gamesWithoutChecks()).toEqual([]);
    expect(Object.keys(GAME_CHECKS).filter((k) => !GAMES.some((g) => g.key === k))).toEqual([]);
    expect(GAMES.filter((g) => g.state() !== 'retired' && g.state() !== 'off' && !ROUTES[g.key]).map((g) => g.key)).toEqual([]);
  });

  it('says it when a new game was forgotten', () => {
    expect(gamesWithoutChecks([{ key: 'moon-ball', state: () => 'on' }])).toEqual(['moon-ball']);
  });

  it('counts a game as measured only when every typed answer of it was really read', () => {
    expect(needs('tenable', refused({ tenable: [900, 900, 3] })).answers).toEqual({ key: 'answers', state: 'ok', says: 'Read every day: 3 of 900 refused were right' });
    expect(needs('tenable', refused({ tenable: [900, 100, 3] })).answers!.state).toBe('missing');
    expect(needs('sky-shot').answers!.state).toBe('ok');
    expect(needs('sky-shot', refused({}), () => false).answers!.state).toBe('missing');
    expect(needs('name-chain', refused({ 'name-chain': [119, 0, 0] })).answers!.state).toBe('missing');
    expect(needs('daily-challenges', refused({ 'who-am-i': [10, 10, 0] })).answers!.state).toBe('missing');
    expect(needs('tenable').answers).toMatchObject({ state: 'missing', says: 'The daily check has said nothing for days' });
    expect(needs('zone-match').answers!.state).toBe('none');
  });

  it('says who reads what players report, for every game with the flag', () => {
    const off = (id: string) => id !== 'report-reader';
    for (const key of [...REPORT_GAMES.filter((g) => GAME_CHECKS[g]), 'duels']) {
      const person = needs(key).reports!.says.includes('A person reads');
      expect(needs(key).reports!.state, key).toBe('ok');
      expect(needs(key, refused({}), off).reports, key).toMatchObject({ state: 'missing', says: expect.stringContaining('nobody reads') });
      // The checkers can read only what HQ keeps on a shelf they are given.
      expect(person || (GAME_SHELVES[key] ?? []).some((s) => !['boards', 'packs', 'refused', 'stopped'].includes(s)), key).toBe(true);
    }
    expect(needs('auction').reports!.says).toContain('A person reads');
    expect(needs('zone-match').reports!.says).toBe('A flag in the game on the website. Two AIs of different makers check the reports at night. What they cannot judge, or do not get to in 2 days, goes to a person');
    // One way to play it has a text to look up, the other has none.
    expect(needs('codenames').reports!.says).toMatch(/^A flag .* Two AIs .*What is reported in a game with friends goes to a person$/);
    expect(needs('ultimo').reports!.says).toMatch(/^A flag .* Two AIs .*What is reported in the daily goes to a person$/);
    expect(needs('ranked').reports).toMatchObject({ state: 'missing', says: 'No button in the game' });
  });

  it('knows who makes a game without a person', () => {
    const m = (name: string, over = {}) => ({ name, run: 'code' as const, state: 'today' as const, ...over });
    expect(madeAlone('tenable', [m('Moon draw')])).toEqual({ alone: true, makes: 'Moon draw' });
    expect(madeAlone('tenable', [m('Moon draw', { state: 'off' })])).toEqual({ alone: false, makes: 'Moon draw is switched off' });
    expect(madeAlone('football-grid', [m('Night answers', { onlyAnswers: true })]).alone).toBe(false);
    expect(madeAlone('squad-spin', [m('Night answers', { onlyAnswers: true })]).alone).toBe(true);
    expect(madeAlone('party-quiz', []).alone).toBe(true);
  });
});

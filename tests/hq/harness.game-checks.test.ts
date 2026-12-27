import { describe, expect, it } from 'vitest';
import '../setup.js';

const { GAME_CHECKS, gameNeeds, gamesWithoutChecks } = await import('../../src/modules/harness/harness.game-checks.js');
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

  it('says so when coming days were found bad and wait for a person', () => {
    const checked = (bad: string[]) => gameNeeds('codenames', { alone: true, makes: 'Moon maker', refused: refused({}), bad }).find((n) => n.key === 'checked');
    expect(checked([])).toMatchObject({ state: 'ok' });
    expect(checked(['2027-03-05'])).toEqual({ key: 'checked', state: 'missing', says: 'A bad day waits for a person: 2027-03-05' });
    expect(checked(['2027-03-05', '2027-03-06', '2027-03-07', '2027-03-08'])!.says).toBe('4 bad days wait for a person: 2027-03-05, 2027-03-06, 2027-03-07 …');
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

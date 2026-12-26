import { describe, expect, it } from 'vitest';
import { apart, gate, samePlay, spellsOfBoard, spellsOfRead } from '../../src/modules/harness/harness.goal-gate.js';
import { DRAWN, KNOWN, MEASURED, READ, goal } from './goal-boards.fixtures.js';

type J = Record<string, any>;
const copy = <T>(v: T): J => JSON.parse(JSON.stringify(v)) as J;
const board = (change: (b: J) => void = () => undefined) => { const b = copy(MEASURED); change(b); return b; };
const read = (over: J = {}) => ({ ...copy(READ), ...over });
const known = (over: J = {}) => [{ ...copy(KNOWN), ...over }];
const G = goal();
const reasons = (b: J, r: J = read(), f: unknown = known(), g = G) => { const w = gate(g, b, r, f); expect(w.ok).toBe(w.reasons.length === 0); return w.reasons.join(' | '); };

describe('the gate of a drawn goal', () => {
  it('lets a drawing through that two see the same way and our database knows', () => {
    expect(gate(G, board(), read(), known())).toEqual({ ok: true, reasons: [], look: [], proof: ['number 41 shoots', 'the clock says 62:10', 'the score goes to 1-0'] });
  });

  it('stops every wrong drawing', () => {
    const flip = (p: number[]) => { p[0] = 68 - p[0]!; };
    const wrong: Array<[string, (b: J) => void, string]> = [
      ['mirrored', (b) => { for (const x of b.players) flip(x.at); for (const x of b.steps) flip(x.to); }, 'Man 1 on the ball passes'],
      ['attacking the other way', (b) => { b.orientation.attack_on_screen = 'left'; }, 'attack to the left'],
      ['a pass too many', (b) => { b.players.push({ id: 'a2', team: 'attack', at: [10, 70] }); b.steps.splice(1, 0, { kind: 'pass', player: 'lunardi', to: [10, 70], duration: 0.3 }, { kind: 'pass', player: 'a2', to: [30, 80], duration: 0.3 }); }, 'A B C B on the board and A B'],
      ['a pass left out', (b) => { b.steps.shift(); }, 'A on the board and A B'],
      ['an opponent who touches it', (b) => { b.steps[0].player = 'd1'; }, '# A on the board and A B'],
      ['the wrong man shoots', (b) => { b.steps.at(-1).player = 'a1'; }, 'a1 shoots on the board'],
      ['the other corner', (b) => { b.steps.at(-1).to = [30.6, 105]; }, 'the second reader says middle'],
      ['late', (b) => { b.build_start_s += 1.5; b.goal_s += 1.5; }, 'The ball is in at 6.0 s'],
      ['shot from too far', (b) => { b.steps[1].to = [33, 84]; }, 'shoots 33 m from their left touchline and 21 m'],
    ];
    for (const [name, change, says] of wrong) expect(reasons(board(change)), name).toContain(says);
  });

  it('stops a goal that is not the one our database knows', () => {
    expect(reasons(board(), read(), known(), goal({ scorer: 'Oro Crater' }))).toContain('says Vexo Lunardi scored it');
    expect(reasons(board(), read(), known(), goal({ year: 2045 }))).toContain('it was in 2041');
    expect(reasons(board(), read(), known(), goal({ match_label: 'Dust United vs Tide Rovers' }))).toContain('Crater City played');
    expect(reasons(board(), read({ men: { A: 9, B: 41 } }))).toContain('wore 6');
    expect(reasons(board(), read({ men: { A: null, B: 9 } }))).toContain('wore 41');
    expect(reasons(board(), read({ clock: '11:10' }))).toContain('minute 63');
    expect(reasons(board(), read({ score_before: '3-0' }))).toContain('before it is 3-0');
    for (const none of [null, [], [{ scorer: 'half a record' }]]) expect(reasons(board(), read(), none)).toContain('does not know this goal');
  });

  it('wants something on the screen that shows which goal it is', () => {
    const bare = { men: {}, clock: null, score_before: null, score_after: null };
    expect(reasons(board(), read(bare))).toContain('Nothing on the screen');
    expect(reasons(board(), read({ ...bare, clock: '62:10' }))).toContain('Nothing on the screen');
    expect(reasons(board(), read({ ...bare, caption: 'LUNARDI' }))).toBe('');
    // One of his two goals of that day: the name alone does not say which.
    expect(reasons(board(), read({ ...bare, caption: 'LUNARDI' }), known({ of: 2 }))).toContain('Nothing on the screen');
    // The clock may have started again after half-time, and the graphic may name the guests first.
    expect(reasons(board(), read({ men: {}, clock: '17:20', score_before: '0:0', score_after: '0:1' }))).toBe('');
  });

  it('asks which of his goals it is and takes the one that fits', () => {
    expect(gate(G, board(), read(), [...known({ minute: 12, of: 2, score: [2, 0] }), ...known({ of: 2 })]).ok).toBe(true);
  });

  it('takes nothing it could not see for the same', () => {
    expect(reasons(board(), read({ goal_s: null }))).toContain('a second nobody can see');
    expect(reasons(board(), read({ finish: { side: null } }))).toContain('could not see where the ball goes in');
    expect(reasons(board(), read({ ball: [{ s: null, do: 'pass', man: 'A', from: null, to: null }, ...READ.ball.slice(1)] }))).toContain('a place nobody can see');
    expect(gate(G, board(), read({ followed: false, problem: 'It cuts away' }), known())).toMatchObject({ ok: false, look: [] });
    expect(gate(G, {}, read(), known()).ok).toBe(false);
    expect(gate(G, board(), { followed: true }, known()).ok).toBe(false);
  });

  it('does not tell the one who draws again what the reader saw', () => {
    const [d] = apart(board((b) => { b.goal_s = 6; }) as never, read() as never);
    expect(d!.say).toContain('4.6'); expect(d!.look).not.toMatch(/\d/);
  });

  it('counts a man who carries, stops and passes as one, and an opponent’s touch as one', () => {
    expect(spellsOfBoard(board() as never).spells.map((s) => s.man)).toEqual(['a1', 'lunardi']);
    const ball = [{ s: 1, do: 'carry', man: 'A', from: [1, 1], to: [2, 2] }, { s: 2, do: 'pass', man: 'A', from: [2, 2], to: [9, 9] }, { s: 3, do: 'touch', man: 'opp', from: [9, 9], to: [10, 9] }, { s: 4, do: 'shot', man: 'B', from: [10, 9], to: [34, 105] }];
    expect(spellsOfRead(read({ ball }) as never).map((s) => s.man)).toEqual(['A', '#', 'B']);
  });

  it('knows whether players get the board that was compared', () => {
    expect(samePlay(MEASURED, DRAWN)).toBe(true);
    expect(samePlay(MEASURED, { ...DRAWN, steps: DRAWN.steps.slice(1) })).toBe(false);
    expect(samePlay(MEASURED, null)).toBe(false);
    // Behind the goal line the game draws nothing.
    const behind = board((b) => { b.steps.at(-1).to = [35.04, 105.8]; });
    expect(samePlay(behind, DRAWN)).toBe(true);
    expect(samePlay(behind, { ...DRAWN, players: DRAWN.players.map((p, i) => (i ? p : { ...p, at: [21, 60] })) })).toBe(false);
  });
});

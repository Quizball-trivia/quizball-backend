import { describe, expect, it } from 'vitest';
import { apart, gate, samePlay, spellsOfBoard, spellsOfRead } from '../../src/modules/harness/harness.goal-gate.js';
import { DRAWN, KNOWN, MEASURED, READ, all, goal } from './goal-boards.fixtures.js';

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
    expect(reasons(board(), read(), known(), goal({ match_label: 'Dust United vs Tide Rovers' }))).toContain('it was Dust United against Crater City; the goal says');
    // One word the same is another club.
    expect(reasons(board(), read(), known(), goal({ match_label: 'Tide United vs Crater City, Moon Cup final' }))).toContain('it was Dust United against Crater City; the goal says');
    // A brother is another man.
    expect(reasons(board(), read(), known(), goal({ scorer: 'Gino Lunardi' }))).toContain('says Vexo Lunardi scored it');
    expect(reasons(board(), read({ men: { A: 9, B: 41 } }))).toContain('wore 6');
    expect(reasons(board(), read({ men: { A: null, B: 9 } }))).toContain('wore 41');
    expect(reasons(board(), read({ clock: '11:10' }))).toContain('minute 63');
    expect(reasons(board(), read({ score_before: '3-0' }))).toContain('goes from 3-0 to 1-0; our football database says from 0-0 to 1-0');
    for (const none of [null, [], [{ scorer: 'half a record' }]]) expect(reasons(board(), read(), none)).toContain('does not know this goal');
  });

  it('wants something on the screen that shows which goal it is', () => {
    const bare = { men: {}, clock: null, score_before: null, score_after: null };
    expect(reasons(board(), read(bare))).toContain('Nothing on the screen');
    expect(reasons(board(), read({ ...bare, clock: '62:10' }))).toContain('Nothing on the screen');
    expect(reasons(board(), read({ ...bare, caption: 'LUNARDI' }))).toBe('');
    // One of his two goals of that day: the name alone does not say which.
    expect(reasons(board(), read({ ...bare, caption: 'LUNARDI' }), known({ of: 2 }))).toContain('Nothing on the screen');
    // The clock may have started again after half-time.
    expect(reasons(board(), read({ men: {}, clock: '17:20', score_before: '0:0', score_after: '1:0' }))).toBe('');
    // The graphic may name the guests first; that alone proves nothing.
    const guests = { clock: '17:20', score_before: '0:0', score_after: '0:1' };
    expect(reasons(board(), read({ men: {}, ...guests }))).toContain('Nothing on the screen');
    expect(reasons(board(), read(guests))).toBe('');
  });

  it('takes only the goal that is asked, and only when no other of his fits the screen', () => {
    const two = (over: J = {}) => [...known({ minute: 12, nth: 1, of: 2, score: [1, 0] }), ...known({ nth: 2, of: 2, score: [2, 0], ...over })];
    const second = read({ score_before: '1-0', score_after: '2-0' });
    expect(reasons(board(), second, two(), goal({ goal_ordinal: 2 }))).toBe('');
    expect(reasons(board(), second, two())).toContain('minute 12');
    expect(reasons(board(), second, two(), goal({ goal_ordinal: 3 }))).toContain('does not know this goal');
    // Two in the same minutes: the clock alone fits both.
    expect(reasons(board(), read({ score_before: null, score_after: null }), [...known({ minute: 62, nth: 1, of: 2 }), ...known({ nth: 2, of: 2 })], goal({ goal_ordinal: 2 }))).toContain('also fits his goal number 1');
    expect(reasons(board(), read(), known({ of: 2 }))).toContain('does not have all his goals');
    // The same two sides met twice that year.
    expect(reasons(board(), read(), [...known(), ...known({ played: '2041-09-01', minute: 5 })])).toContain('more than one such match that year (2041-05-17, 2041-09-01)');
  });

  it('wants the score to go up by this goal, in one order of the sides', () => {
    const second = (before: string | null, after: string | null) => reasons(board(), read({ score_before: before, score_after: after }), known({ score: [2, 0] }));
    expect(second('1-0', '2-0')).toBe('');
    expect(second('0-1', '0-2')).toBe('');
    for (const [before, after] of [['1-0', '0-2'], ['0-1', '2-0'], ['1-0', '1-0'], ['0-0', '2-0'], ['2-0', '1-0']]) expect(second(before!, after!)).toContain('our football database says from 1-0 to 2-0');
  });

  it('wants the corner from the reader, his side and his point', () => {
    const corner = board((b) => { b.steps.at(-1).to = [37, 105]; });
    const last = (to: number[] | null) => [...READ.ball.slice(0, 2), { ...READ.ball[2], to }];
    expect(reasons(corner, read({ finish: { side: 'right' }, ball: last([36.8, 105]) }))).toBe('');
    for (const finish of [{}, { side: null }, { side: 'somewhere' }]) expect(reasons(corner, read({ finish, ball: last([30.5, 105]) }))).toContain('could not see where the ball goes in');
    expect(reasons(corner, read({ finish: { side: 'right' }, ball: last([30.5, 105]) }))).toContain('6.5 m from where the second reader saw it');
    expect(reasons(corner, read({ finish: { side: 'right' }, ball: last(null) }))).toContain('could not see where the ball goes in');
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

  it('wants a shot at the end for both of them', () => {
    const last = (over: J) => read({ ball: [...READ.ball.slice(0, 2), { ...READ.ball[2], ...over }] });
    for (const act of ['pass', 'carry']) expect(reasons(board(), last({ do: act }))).toContain('shoots on the board; for the second reader he does not shoot');
    expect(reasons(board(), last({ do: 'touch' }))).toContain('A B on the board and A B #');
    // And nobody else shoots before him.
    expect(reasons(board(), read({ ball: [{ ...READ.ball[0], do: 'shot' }, ...READ.ball.slice(1)] }))).toContain('passes on the board; for the second reader he shoots');
  });

  it('takes the seconds as the game plays them', () => {
    // A run that does not go with the ball holds it up; a longer shot arrives later.
    expect(reasons(board((b) => { delete b.steps[2].withPrev; }))).toContain('shoots at 5.0 s');
    expect(reasons(board((b) => { b.steps.at(-1).duration = 1.8; }))).toContain('The ball arrives at 5.8 s on the board');
  });

  it('wants one right answer, and it is the goal our database knows', () => {
    const answers = (change: (o: J[]) => void) => { const o = copy(G.options) as J[]; change(o); return goal({ options: o }); };
    const flag = (i: number) => (o: J[]) => o.forEach((x, k) => { x.is_correct = k === i; });
    const text = (i: number, line: string) => (o: J[]) => { o[i]!.text = all(line); };
    const says = (g: ReturnType<typeof goal>) => reasons(board(), read(), known(), g);
    expect(says(answers(flag(2)))).toContain('counts as right is “Third Moon”; our football database says Vexo Lunardi scored it');
    expect(says(answers(flag(2)))).toContain('is the same goal');
    expect(says(answers((o) => { o[1]!.is_correct = true; }))).toContain('2 answers count as right');
    expect(says(answers(flag(9)))).toContain('0 answers count as right');
    expect(says(answers(text(0, 'Oro Crater — Dust United vs Crater City, 2041')))).toContain('Vexo Lunardi scored it');
    expect(says(answers(text(0, 'Vexo Lunardi — Dust United vs Tide Rovers, 2041')))).toContain('against Crater City');
    expect(says(answers(text(0, 'Vexo Lunardi — Tide United vs Crater City, 2041')))).toContain('against Crater City');
    expect(says(goal({ title: all('Vexo Lunardi — Dust United vs Tide City, 2041') }))).toContain('The title is “Vexo Lunardi — Dust United vs Tide City, 2041”');
    expect(says(answers(text(0, 'Vexo Lunardi — Dust United vs Crater City, 2038')))).toContain('it was in 2041');
    expect(says(answers(text(1, 'Lunardi — Crater City vs Dust United, 2041')))).toContain('counts as wrong, and it is the same goal');
    expect(says(answers(text(1, 'V. Lunardi — Crater City vs Dust United, 2041')))).toContain('counts as wrong, and it is the same goal');
    expect(says(answers(text(0, 'Vexo Lunardi — Dust United vs Crater City, 2041 or 2038')))).toContain('it was in 2041');
    // His other goals may stand among the wrong ones, and the surname will do.
    expect(says(answers((o) => { text(0, 'Lunardi — Dust vs Crater City, 2041')(o); text(1, 'Vexo Lunardi — Dust United vs Tide Rovers, 2041')(o); text(2, 'Vexo Lunardi — Dust United vs Crater City, 2039')(o); }))).toBe('');
    expect(says(goal({ options: null }))).toContain('answers cannot be read');
  });

  it('takes no direction for no answer, and an empty read for one that stops it', () => {
    expect(reasons(board(), read({ attack_on_screen: null }))).toContain('could not tell which way they attack');
    expect(gate(G, board(), { followed: true, ball: [], finish: {} }, known()).ok).toBe(false);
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
    const other = (change: (g: J) => void) => { const g = copy(DRAWN); change(g); return samePlay(MEASURED, g); };
    expect(other((g) => { g.players[2].team = 'attack'; })).toBe(false);
    expect(other((g) => { g.steps[1].duration += 0.4; })).toBe(false);
    expect(other((g) => { delete g.steps[2].withPrev; })).toBe(false);
    expect(other((g) => { g.steps[0].via = [5, 70]; })).toBe(false);
    expect(other((g) => { g.steps[0].loft = 0.8; })).toBe(false);
    expect(other((g) => { g.goal = 6; })).toBe(false);
    expect(samePlay(board((b) => { b.steps[2].delay = 1; }), DRAWN)).toBe(false);
    expect(samePlay(behind, { ...DRAWN, players: DRAWN.players.map((p, i) => (i ? p : { ...p, at: [21, 60] })) })).toBe(false);
  });
});

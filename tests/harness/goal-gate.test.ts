import { describe, expect, it } from 'vitest';
import { apart, gate, samePlay, spellsOfBoard, spellsOfRead } from '../../src/modules/harness/harness.goal-gate.js';
import { DRAWN, KNOWN, MEASURED, READ, all, goal, named } from './goal-boards.fixtures.js';

type J = Record<string, any>;
const copy = <T>(v: T): J => JSON.parse(JSON.stringify(v)) as J;
const board = (change: (b: J) => void = () => undefined) => { const b = copy(MEASURED); change(b); return b; };
const read = (over: J = {}) => ({ ...copy(READ), ...over });
const known = (over: J = {}) => [{ ...copy(KNOWN), ...over }];
const G = goal();
const reasons = (b: J, r: J = read(), f: unknown = known(), g = G) => { const w = gate(g, b, r, f); expect(w.ok).toBe(w.reasons.length === 0); return w.reasons.join(' | '); };

describe('the gate of a drawn goal', () => {
  it('lets a drawing through that two see the same way and our database knows', () => {
    expect(gate(G, board(), read(), known())).toEqual({ ok: true, reasons: [], look: [], proof: ['number 41 shoots', 'the clock says 62:10', 'the score goes to 1-0', 'the clip names Dust United and Crater City'], same: true });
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
      ['beside the goal', (b) => { b.steps.at(-1).to = [38.5, 105]; }, 'and that is not in the goal'],
      ['short of the line', (b) => { b.steps.at(-1).to = [35, 100]; }, 'and that is not in the goal'],
      ['shot from too far', (b) => { b.steps[1].to = [33, 84]; }, 'shoots 33 m from their left touchline and 21 m'],
    ];
    for (const [name, change, says] of wrong) expect(reasons(board(change)), name).toContain(says);
  });

  it('stops a goal that is not the one our database knows', () => {
    expect(reasons(board(), read(), known(), goal({ scorer: 'Oro Crater' }))).toContain('says Vexo Lunardi scored it');
    expect(reasons(board(), read(), known(), goal({ year: 2045 }))).toContain('it was in 2041');
    // The row is about the goal as it was when it was looked up.
    for (const match_label of ['Dust United vs Tide Rovers', 'Tide United vs Crater City, Moon Cup final', '']) expect(reasons(board(), read(), known(), goal({ match_label }))).toContain('Dust United vs Crater City, Moon Cup final (2041), and it says something else now');
    // A brother is another man.
    expect(reasons(board(), read(), known(), goal({ scorer: 'Gino Lunardi' }))).toContain('says Vexo Lunardi scored it');
    expect(reasons(board(), read({ men: { A: 9, B: 41 } }))).toContain('wore 6');
    expect(reasons(board(), read({ men: { A: null, B: 9 } }))).toContain('wore 41');
    expect(reasons(board(), read({ clock: '11:10' }))).toContain('minute 63');
    expect(reasons(board(), read({ score_before: '3-0' }))).toContain('goes from 3-0 to 1-0; our football database says from 0-0 to 1-0');
    for (const none of [null, [], [{ scorer: 'half a record' }], [{ ...KNOWN, all: 2 }], [{ ...KNOWN, of: 2 }], [KNOWN, KNOWN],
      // A row that does not agree with itself: another man, side or shirt than its names, or goals in no order.
      [{ ...KNOWN, scorer: 'Oro Crater' }], [{ ...KNOWN, home: 'Tide Rovers' }], [{ ...KNOWN, away: 'Dust United' }], [{ ...KNOWN, shirt: 7 }], [{ ...KNOWN, team: [[41, 'Oro Crater']] }],
      [{ ...KNOWN, of: 2, all: 2 }, { ...KNOWN, nth: 2, of: 2, all: 2, minute: 12, score: [2, 0] }], [{ ...KNOWN, of: 2, all: 2 }, { ...KNOWN, nth: 2, of: 2, all: 2, score: [1, 1] }]]) expect(reasons(board(), read(), none)).toContain('does not know this goal');
  });

  it('wants to see on the screen that it is he who scores', () => {
    const bare = { men: { A: null, B: null }, clock: null, clock_s: null, score_before: null, score_after: null };
    const at = { clock: '62:10', clock_s: 2 };
    const nothing = 'Nothing on the screen shows that it is he who scores';
    expect(reasons(board(), read(bare))).toContain(nothing);
    expect(reasons(board(), read({ men: bare.men }))).toContain(nothing);
    expect(reasons(board(), read({ ...bare, men: { A: 6, B: null } }))).toContain(nothing);
    expect(reasons(board(), read({ ...bare, men: { A: null, B: 41 } }))).toBe('');
    // All of his name will do; a surname only with something of this goal.
    expect(reasons(board(), read({ ...bare, caption: 'Vexo LUNARDI' }))).toBe('');
    for (const caption of ['LUNARDI', "V. Lunardi 63'"]) {
      expect(reasons(board(), read({ ...bare, caption })), caption).toContain(nothing);
      expect(reasons(board(), read({ ...bare, ...at, caption })), caption).toBe('');
      expect(reasons(board(), read({ ...bare, caption, score_before: '0-0', score_after: '1-0' })), caption).toBe('');
    }
  });

  it('wants to see which match it is: he wore his number in all of them (review 7, finding 1)', () => {
    const bare = { men: { A: null, B: 41 }, clock: null, clock_s: null, score_before: null, score_after: null, sides: null };
    const which = 'Nothing on the screen shows which match it is';
    const names = (scoring: string | null, other: string | null) => ({ sides: { scoring, other, by: 'score' } });
    expect(reasons(board(), read(bare))).toContain(which);
    expect(reasons(board(), read({ ...bare, caption: 'Vexo Lunardi' }))).toContain(which);
    // The case of the second review: his number and the clock, and nothing of the two sides.
    expect(reasons(board(), read({ ...bare, clock: '62:10', clock_s: 2 }))).toContain(which);
    expect(reasons(board(), read({ ...bare, clock: '62:10', clock_s: 2, caption: 'Vexo Lunardi' }))).toContain(which);
    expect(reasons(board(), read({ ...bare, ...names('DUST UNITED', 'Crater City FC') }))).toBe('');
    // 1-0 was the score of many matches, and one side played many.
    const score = { score_before: '0-0', score_after: '1-0' };
    expect(reasons(board(), read({ ...bare, ...score }))).toContain(which);
    expect(reasons(board(), read({ ...bare, ...names('Dust United', null) }))).toContain(which);
    expect(reasons(board(), read({ ...bare, ...score, ...names('Dust United', null) }))).toContain(which);
    expect(reasons(board(), read({ ...bare, ...score, ...names(null, 'Crater City') }))).toContain(which);
    // In all matches we have he brought his side to 1-0 only here.
    for (const one of [names('Dust United', null), names(null, 'Crater City')]) expect(reasons(board(), read({ ...bare, ...score, ...one }), known({ only_step: true }))).toBe('');
    // Who does not say where he read the sides has not read them (fourth review, B6).
    for (const [one, only_step] of [[{ scoring: 'Dust United', other: 'Crater City', by: null }, false], [{ scoring: 'Dust United', other: null, by: null }, true]] as const) expect(reasons(board(), read({ ...bare, ...score, sides: one }), known({ only_step }))).toContain(which);
    expect(reasons(board(), read({ ...bare, ...names('Dust United', null) }), known({ only_step: true }))).toContain(which);
    // Three letters may stand for them; that stops nothing and shows nothing.
    expect(reasons(board(), read({ ...bare, ...names('DUS', 'CRC') }))).toContain(which);
    expect(reasons(board(), read(names('DUS', 'CRC')))).toContain(which);
  });

  it('stops when the number of the scorer is seen away from the ball (third review, 6)', () => {
    for (const men of [{ A: 6, B: null }, { A: null, B: null }]) expect(reasons(board(), read({ men, caption: 'Vexo Lunardi', off_ball: [41] }))).toBe('Number 41 is seen away from the ball in the clip; our football database says Vexo Lunardi wore it and scored');
  });

  it('stops when the scorer’s number passes and somebody else shoots (fourth review, B2)', () => {
    for (const men of [{ A: 41, B: null }, { A: 41, B: 41 }]) expect(reasons(board(), read({ men, caption: 'Vexo Lunardi' })), JSON.stringify(men)).toContain('Number 41 plays the ball in the clip and another man shoots');
    // Also when nobody knows who gave the last pass.
    expect(reasons(board(), read({ men: { A: 41, B: null }, caption: 'Vexo Lunardi' }), known({ assist: null, assist_shirt: null }))).toBe('Number 41 plays the ball in the clip and another man shoots; our football database says Vexo Lunardi wore it and scored');
  });

  it('takes a yes of the reader with a problem beside it for a no (fourth review, B4)', () => {
    for (const problem of ['A cut hides the last pass', { cut: true }]) expect(reasons(board(), { ...read(), problem })).toContain('could not follow the move at normal speed');
    for (const problem of ['', null, undefined, 'none', 'None.', '-']) expect(reasons(board(), { ...read(), problem })).toBe('');
  });

  it('stops at sides on the screen that are not those of the goal, whatever else fits (review 7, finding 1)', () => {
    for (const [scoring, other, says] of [['Tide Rovers', 'Crater City', 'shows that Tide Rovers scores'], ['Dust United', 'Moon Town', 'shows that Moon Town plays against him'], ['Crater City', 'Dust United', 'shows that Crater City scores'], ['MOO', 'Crater City', 'shows that MOO scores'], ['Dust City', 'Crater City', 'shows that Dust City scores']] as const) {
      expect(reasons(board(), read({ sides: { scoring, other, by: 'score' } })), scoring).toContain(says);
    }
    for (const k of ['off_ball', 'sides']) { const r = read() as J; delete r[k]; expect(reasons(board(), r), k).toContain('The second reader left something open'); }
  });

  it('takes another name on the screen for another man, whatever else fits (review, finding 3)', () => {
    const bare = { men: { A: null, B: null }, clock: null, clock_s: null, score_before: null, score_after: null };
    for (const caption of ['Gino Lunardi', 'G. Lunardi', 'Oro Crater', 'GOAL', 'Vexo Lunardi Иван', 'LUNARDI და ნიკო', 'Vexo Lunardi 李']) {
      expect(reasons(board(), read({ ...bare, caption })), caption).toContain('that is not a name of Vexo Lunardi');
      expect(reasons(board(), read({ caption })), caption).toContain('that is not a name of Vexo Lunardi');
    }
  });

  it('takes only the goal that is asked, and only when no other of his fits the screen', () => {
    const two = (over: J = {}) => [...known({ minute: 12, nth: 1, of: 2, all: 2, score: [1, 0] }), ...known({ nth: 2, of: 2, all: 2, score: [2, 0], ...over })];
    const second = read({ score_before: '1-0', score_after: '2-0' });
    expect(reasons(board(), second, two(), goal({ goal_ordinal: 2 }))).toBe('');
    expect(reasons(board(), second, two())).toContain('minute 12');
    expect(reasons(board(), second, two(), goal({ goal_ordinal: 3 }))).toContain('does not know this goal');
    // Two in the same minutes: the clock alone fits both.
    expect(reasons(board(), read({ score_before: null, score_after: null }), [...known({ minute: 62, nth: 1, of: 2, all: 2 }), ...known({ nth: 2, of: 2, all: 2, score: [2, 0] })], goal({ goal_ordinal: 2 }))).toContain('also fits his goal number 1');
    // The same two sides met twice that year.
    expect(reasons(board(), read(), [...known({ all: 2 }), ...known({ all: 2, played: '2041-09-01', minute: 5 })])).toContain('more than one such match that year (2041-05-17, 2041-09-01)');
  });

  it('counts his goals of every match of that year, not only of the one that is asked (review, finding 4)', () => {
    const may = known({ all: 3 });
    const august = [...known({ played: '2041-08-20', minute: 12, nth: 1, of: 2, all: 3 }), ...known({ played: '2041-08-20', nth: 2, of: 2, all: 3, score: [2, 0] })];
    const asked = goal({ goal_ordinal: 2 });
    const seen = (over: J) => reasons(board(), read({ score_before: null, score_after: null, ...over }), [...may, ...august], asked);
    expect(seen({})).toBe('What is on the screen also fits his goal number 1 of 2041-05-17, in minute 63; asked is number 2');
    // The score tells them apart, and so would another shirt.
    expect(seen({ score_before: '1-0', score_after: '2-0' })).toBe('');
    may[0]!.shirt = 14; may[0]!.team = [[14, 'Vexo Lunardi']];
    expect(seen({})).toBe('');
  });

  it('rules out another goal of his whose last pass came from a man who stands elsewhere', () => {
    const two = [...known({ minute: 12, nth: 1, of: 2, all: 2, assist: 'Milo Vantor', assist_shirt: 22, team: [[41, 'Vexo Lunardi'], [6, 'Oro Crater'], [22, 'Milo Vantor']] }), ...known({ nth: 2, of: 2, all: 2, score: [2, 0] })];
    const bare = (over: J = {}) => read({ clock: null, clock_s: null, score_before: null, score_after: null, ...over });
    const asked = goal({ goal_ordinal: 2 });
    expect(reasons(board(), bare(), two, asked)).toContain('also fits his goal number 1');
    expect(reasons(board(), bare({ off_ball: [22] }), two, asked)).toBe('');
    // Another number says nothing, and the one who should have passed it cannot stand elsewhere either.
    expect(reasons(board(), bare({ off_ball: [8] }), two, asked)).toContain('also fits his goal number 1');
    expect(reasons(board(), bare({ off_ball: [22, 6] }), two, asked)).toContain('Number 6 is seen away from the ball');
    expect(reasons(board(), bare({ off_ball: [22, 41] }), two, asked)).toContain('The second reader left something open');
    // Nobody is seen to pass: then he may have done it before the pictures begin.
    const alone = board((b) => { b.steps.shift(); b.build_start_s = 3; });
    expect(reasons(alone, bare({ off_ball: [22], men: { A: 41 }, ball: READ.ball.slice(1).map((e) => ({ ...e, man: 'A' })) }), two, asked)).toContain('also fits his goal number 1');
  });

  describe('by the video the clip was cut from', () => {
    const bare = { men: { A: null, B: null }, clock: null, clock_s: null, score_before: null, score_after: null, sides: { scoring: 'Dust United', other: 'Crater City', by: 'score' } };
    const video = { clip: G.mirrored_url, title: 'Vexo Lunardi goal | Dust United v Crater City | World Cup 2041', channel: '@fifa' };
    const by = (over: J = {}, seen: J = {}, fact: J = {}) => reasons(board(), read({ ...bare, ...seen }), known({ video: { ...video, ...over }, ...fact }));
    const nothing = 'Nothing on the screen shows that it is he who scores';
    it('counts when an official title names him and the match, and the reader names the same two sides', () => {
      expect(by()).toBe('');
      expect(gate(G, board(), read(bare), known({ video })).proof).toEqual(['“Vexo Lunardi goal | Dust United v Crater City | World Cup 2041” is the video of @fifa it was cut from', 'the clip names Dust United and Crater City']);
      // The club’s own channel stands for its side.
      expect(by({ channel: '@Arsenal', title: 'Every angle: Vexo Lunardi goal v Crater City, 2041' }, { sides: { ...bare.sides, scoring: 'Arsenal' } }, { home: 'Arsenal', names: { ...KNOWN.names, home: named('Arsenal', 'Dust United') } })).toBe('');
    });
    it('does not count when any part of it is missing or another', () => {
      for (const title of ['Vexo Lunardi goal | Dust United v Tide Rovers | 2041', 'Vexo Lunardi goal v Crater City, 2041', 'Lunardi goal | Dust United v Crater City | 2041', 'Gino Lunardi goal | Dust United v Crater City | 2041', 'Vexo Lunardi goal | Dust United v Crater City', 'Vexo Lunardi goal | Dust United v Crater City | 2040', 'Vexo Lunardi goal | Dust United v Crater City | 2040, 2041',
        'Vexo Lunardi goals | Dust United v Crater City | 2041', 'Vexo Lunardi goal and highlights | Dust United v Crater City | 2041', 'Vexo Lunardi | Dust United v Crater City | 2041', 'Vexo Lunardi and Oro Crater goal | Dust United v Crater City | 2041', 'Vexo Lunardi 2nd goal | Dust United v Crater City | 2041', 'Vexo Lunardi celebrates Milo Vantor goal | Dust United v Crater City | 2041', 'Vexo Lunardi goal | Vantor | Dust United v Crater City | 2041', 'Vexo Lunardi and Иван Петров goal | Dust United v Crater City | 2041', 'Vexo Lunardi goal ნიკო | Dust United v Crater City | 2041', 'Vexo Lunardi goal 李 | Dust United v Crater City | 2041', '']) expect(by({ title }), title).toContain(nothing);
      for (const channel of ['@fifa123', '@officialfifa', 'FIFA', '', '@moonfan', '@constructor']) expect(by({ channel }), channel).toContain(nothing);
      expect(by({ clip: `${G.mirrored_url}x` })).toContain(nothing);
      for (const sides of [null, { scoring: 'Crater City', other: 'Dust United', by: 'score' }, { scoring: 'Dust United', other: 'Tide Rovers', by: 'score' }, { scoring: 'Dust United', other: null, by: 'score' }, { scoring: 'Dust United', other: 'Crater City', by: null }]) expect(by({}, { sides }), JSON.stringify(sides)).toContain(nothing);
    });
    it('does not say which of two goals it is, nor outweigh what the screen shows', () => {
      expect(reasons(board(), read(bare), [...known({ video, of: 2, all: 2 }), ...known({ video, nth: 2, of: 2, all: 2, minute: 80, score: [2, 0] })])).toContain(nothing);
      expect(by({}, { men: { A: null, B: 9 } })).toContain('wore 41');
      expect(by({}, { caption: 'Oro Crater' })).toContain('is not a name of');
      expect(by({}, { clock: '11:10', clock_s: 2 })).toContain('minute 63');
    });
  });

  it('wants the score to go up by this goal, home side first, and takes no half of it for proof (review, finding 8)', () => {
    const second = (before: string | null, after: string | null, over: J = {}) => reasons(board(), read({ score_before: before, score_after: after, ...over }), known({ score: [2, 0] }));
    expect(second('1-0', '2-0')).toBe('');
    for (const [before, after] of [['1-0', '0-2'], ['0-1', '2-0'], ['0-1', '0-2'], ['1-0', '1-0'], ['0-0', '2-0'], ['2-0', '1-0'], ['0-0', null], [null, '1-0']] as const) expect(second(before, after)).toContain('our football database says from 1-0 to 2-0');
    for (const [before, after] of [['1-0', null], [null, '2-0']] as const) {
      const word = gate(G, board(), read({ score_before: before, score_after: after }), known({ score: [2, 0] }));
      expect(word).toMatchObject({ ok: true, proof: ['number 41 shoots', 'the clock says 62:10', 'the clip names Dust United and Crater City'] });
    }
    // The case of the review: no number, and only the score before it.
    expect(reasons(board(), read({ men: { A: null, B: null }, score_before: '0-0', score_after: null }))).toContain('Nothing on the screen');
    expect(reasons(board(), read({ men: { A: null, B: null }, clock: null, clock_s: null, caption: 'LUNARDI', score_before: '0-0', score_after: null }))).toContain('Nothing on the screen');
  });

  it('wants the ball between the posts and on the line for both of them, in the same corner (review, finding 7)', () => {
    const corner = (to: number[]) => board((b) => { b.steps.at(-1).to = to; });
    const last = (to: unknown, side = 'right') => read({ finish: { side }, ball: [...READ.ball.slice(0, 2), { ...READ.ball[2], to }] });
    expect(reasons(corner([37, 105]), last([36.8, 105]))).toBe('');
    expect(reasons(corner([37, 105]), last([30.5, 105]))).toContain('the second reader says right');
    expect(reasons(corner([37, 105]), last([35, 105]))).toBe('');
    expect(reasons(corner([37.6, 105]), last([35.3, 105]))).toContain('2.3 m from where the second reader saw it');
    expect(reasons(corner([38.5, 105]), last([37, 105]))).toContain('on the board, and that is not in the goal');
    expect(reasons(corner([35, 100]), last([35, 105], 'middle'))).toContain('on the board, and that is not in the goal');
    for (const to of [[38, 105], [30, 105], [36, 100], [36, 107]]) expect(reasons(corner([36, 105]), last(to))).toContain('for the second reader, and that is not in the goal');
  });

  it('takes nothing that is unknown, broken or missing for the same (review, findings 2 and 5)', () => {
    const open = 'The second reader left something open, or it cannot be read';
    // The case of the review: a broken number of A, and with it the wrong one of B.
    expect(reasons(board(), read({ men: { A: '6', B: 9 } }))).toContain(`${open} (men.A`);
    for (const over of [{ goal_s: null }, { finish: { side: null } }, { finish: {} }, { attack_on_screen: null }, { attack_on_screen: 'up' }, { ball: [{ s: null, do: 'pass', man: 'A', from: null, to: null }, ...READ.ball.slice(1)] }, { ball: [] }, { ball: null }, { men: {} }, { men: null },
      { men: { A: null } }, { men: { A: null, B: 41, C: 9 } }, { men: { A: null, B: 0 } }, { clock: '62' }, { clock_s: null }, { clock: null }, { score_before: 'nil' }, { score_after: 1 }, { caption: '' }, { caption: 41 }]) expect(reasons(board(), read(over)), JSON.stringify(over)).toContain(open);
    for (const k of ['attack_on_screen', 'ball', 'men', 'goal_s', 'finish', 'clock', 'clock_s', 'score_before', 'score_after', 'caption']) { const r = read() as J; delete r[k]; expect(reasons(board(), r), k).toContain(open); }
    expect(gate(G, board(), read({ followed: false, problem: 'It cuts away' }), known())).toMatchObject({ ok: false, look: [], reasons: ['The second reader could not follow the move at normal speed: It cuts away'] });
    for (const change of [(b: J) => { delete b.orientation; }, (b: J) => { b.orientation = {}; }, (b: J) => { b.steps[0].player = 'nobody'; }, (b: J) => { b.players[0].id = 'lunardi'; }, (b: J) => { b.goal_s = '4.5'; }]) expect(reasons(board(change))).toContain('a part of it cannot be read');
    expect(gate(G, {}, read(), known()).ok).toBe(false);
    expect(gate(G, board(), { followed: true }, known()).ok).toBe(false);
    for (const k of Object.keys(KNOWN).filter((x) => x !== 'person')) { const [f] = known() as J[]; delete f![k]; expect(reasons(board(), read(), [f]), k).toContain('does not know this goal'); }
  });

  it('lets nothing pass that the reader saw and nobody can bear out', () => {
    expect(reasons(board(), read(), known({ shirt: null, team: [[6, 'Oro Crater']] }))).toContain('does not know what Vexo Lunardi wore');
    expect(reasons(board(), read({ men: { A: 6, B: 41 } }), known({ team: [] }))).toContain('does not know who wore it');
    expect(reasons(board(), read({ men: { A: 6, B: 41 } }))).toBe('');
    // A clock that started again after half-time says another minute.
    expect(reasons(board(), read({ clock: '17:20' }))).toContain('The clock on the screen says 17:20');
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

  it('takes a ball that an opponent stops for a shot or for a pass, but not for another man, place or second', () => {
    const drawn = (kind: string) => board((b) => { b.steps.splice(0, 1, { kind, player: 'a1', to: [32, 90], duration: 0.5 }, { kind: 'pass', player: 'gk', to: [30, 80], duration: 0.5 }); });
    const seen = (over: J) => read({ ball: [{ ...READ.ball[0], to: [32, 90], ...over }, { s: 2.6, do: 'touch', man: 'opponent', from: [32, 90], to: [31, 79] }, ...READ.ball.slice(1)] });
    for (const kind of ['pass', 'shot']) for (const act of ['pass', 'shot']) expect(reasons(drawn(kind), seen({ do: act }), known({ assist: null, assist_shirt: null })), `${kind} ${act}`).toBe('');
    for (const over of [{ s: 4.4 }, { from: [50, 61] }, { man: 'opponent' }]) expect(reasons(drawn('shot'), seen({ do: 'pass', ...over }), known({ assist: null, assist_shirt: null })), JSON.stringify(over)).toMatch(/Man 1 on the ball|The ball goes|left something open/);
  });

  it('takes the seconds as the game plays them', () => {
    // A run that does not go with the ball holds it up; a longer shot arrives later.
    expect(reasons(board((b) => { delete b.steps[2].withPrev; }))).toContain('shoots at 5.0 s');
    expect(reasons(board((b) => { b.steps.at(-1).duration = 1.8; }))).toContain('The ball arrives at 5.8 s on the board');
  });

  it('reads nothing of the texts the goal has: they are written afresh (review 8, B2 to B4)', () => {
    for (const over of [{ options: null }, { title: null }, { options: (copy(G.options) as J[]).map((o, i) => ({ ...o, is_correct: i === 2 })) }, { title: all('Oro Crater — Moon Town, 9-0') }]) expect(reasons(board(), read(), known(), goal(over)), JSON.stringify(over).slice(0, 60)).toBe('');
    // But a goal whose texts cannot be written waits.
    expect(reasons(board(), read(), known({ wrong: [] }))).toContain('has 0 other goals to stand beside it');
    expect(reasons(board(), read(), known({ names: { ...KNOWN.names, scorer: { latin: ['Vexo Lunardi'] } } }))).toContain('We have no name to write for Vexo Lunardi in “en”');
  });

  it('rules out his goals against the same side in other years (review 8, B1)', () => {
    const which = 'in other years, so the clock at his goal and the score before and after have to show which match it is';
    const other = (over: J = {}) => known({ elsewhere: [{ played: '2039-05-02', minute: 64, added: null, ...over }] });
    expect(reasons(board(), read(), other())).toBe('What is on the screen also fits his goal of 2039-05-02 against the same side, in minute 64');
    expect(reasons(board(), read(), other({ minute: 12 }))).toBe('');
    // Without a clock nothing tells them apart.
    expect(reasons(board(), read({ clock: null, clock_s: null }), other({ minute: 12 }))).toContain('also fits his goal of 2039-05-02');
    // Records that begin later than he played know nothing of the rest.
    expect(reasons(board(), read(), known({ elsewhere: null }))).toBe('');
    for (const over of [{ clock: null, clock_s: null }, { score_before: null }, { score_after: null }]) expect(reasons(board(), read(over), known({ elsewhere: null })), JSON.stringify(over)).toContain(which);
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
    expect(other((g) => { g.steps.find((s: J) => s.kind === 'shot').strike = 'header'; })).toBe(false);
    expect(other((g) => { g.goal = 6; })).toBe(false);
    expect(samePlay(board((b) => { b.steps[2].delay = 1; }), DRAWN)).toBe(false);
    expect(samePlay(behind, { ...DRAWN, players: DRAWN.players.map((p, i) => (i ? p : { ...p, at: [21, 60] })) })).toBe(false);
  });
});

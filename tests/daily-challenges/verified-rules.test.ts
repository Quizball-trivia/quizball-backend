import { describe, expect, it } from 'vitest';
import { ATTEMPT_RULES, cluesPoints, sniperPoints, type AttemptRules } from '../../src/modules/daily-challenges/verified/attempt.rules.js';
import { countdownMatch, fuzzyMatchesAnswer, matchesName } from '../../src/modules/daily-challenges/verified/answer-matching.js';

/**
 * The server judges of the classic dailies (Season 3 verified attempts). Invented-universe content only: every name,
 * club and number below is made up.
 */

const ctx = (over: Partial<{ index: number; itemCount: number; now: number; run: any }> = {}) => ({ index: 0, itemCount: 3, now: 0, run: {}, ...over });
const rules = (type: keyof typeof ATTEMPT_RULES) => ATTEMPT_RULES[type] as AttemptRules;
/** Serialised view of an item before it closes: none of `secrets` may appear in it. */
const leaks = (view: unknown, secrets: string[]) => secrets.filter((secret) => JSON.stringify(view).includes(secret));

describe('answer matching (ported from the web)', () => {
  it('accepts exact, whole-word, alias and typo names; refuses fragments under four letters', () => {
    expect(fuzzyMatchesAnswer('Quellbrook', ['Tarvin Quellbrook'])).toBe(true);
    expect(fuzzyMatchesAnswer('tarvin quelbrook', ['Tarvin Quellbrook'])).toBe(true);
    expect(fuzzyMatchesAnswer('man rovers', ['Manchester Rovers'])).toBe(true);
    expect(fuzzyMatchesAnswer('Qu', ['Tarvin Quellbrook'])).toBe(false);
    expect(fuzzyMatchesAnswer('Ostrava', ['Tarvin Quellbrook'])).toBe(false);
  });
  it('countdown names one group (strongest kind), never an ambiguous or found one', () => {
    const groups = [{ id: 'a', acceptedAnswers: ['Morvane'] }, { id: 'b', acceptedAnswers: ['Morvel'] }];
    expect(countdownMatch('Morvane', groups, [])).toBe('a');
    expect(countdownMatch('Morvane', groups, ['a'])).toBeNull();
    expect(countdownMatch('Mor', groups, [])).toBeNull();
  });
  it('card names fold Georgian and accept a surname', () => {
    expect(matchesName('Zelko', ['Pavo Zelko'])).toBe(true);
    expect(matchesName('Pavo Zelkko', ['Pavo Zelko'])).toBe(true);
    expect(matchesName('Brint', ['Pavo Zelko'])).toBe(false);
  });
});

describe('True or False / Imposter / Career Path / Football Logic', () => {
  it('true or false: the view hides the answer; one answer resolves; score = correct count', () => {
    const r = rules('trueFalse');
    const { items } = r.build({ questions: [{ id: 'q1', prompt: 'Invented', trueLabel: 'T', falseLabel: 'F', correctAnswer: false }] });
    const s0 = r.initialState(items[0], 0, {});
    expect(r.view(items[0], s0, {})).not.toHaveProperty('correctAnswer');
    const out = r.act(items[0], s0, { type: 'answer', value: false }, ctx()) as any;
    expect(out.state.resolved).toBe(true);
    expect(out.feedback).toEqual({ correct: true });
    expect(r.reveal(items[0], out.state)).toMatchObject({ correctAnswer: false });
    expect(r.total(items, [out.state], {})).toBe(1);
    expect(r.perfect(items, [out.state], {}, 1)).toBe(true);
  });

  it('imposter: options are shuffled per attempt and the selection must be the exact set', () => {
    const r = rules('imposter');
    const options = Array.from({ length: 6 }, (_, i) => ({ id: `o${i}`, text: `Opt ${i}` }));
    const orders = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const { items } = r.build({ questions: [{ id: 'q', prompt: 'Invented', options, correctOptionIds: ['o0', 'o1'] }] });
      orders.add((items[0] as any).options.map((o: { id: string }) => o.id).join(''));
    }
    expect(orders.size).toBeGreaterThan(1);
    const { items } = r.build({ questions: [{ id: 'q', prompt: 'Invented', options, correctOptionIds: ['o0', 'o1'] }] });
    const s0 = r.initialState(items[0], 0, {});
    const view = r.view(items[0], s0, {}) as any;
    expect(view).not.toHaveProperty('correctOptionIds');
    // Ids are the attempt's own (authored ids could follow the right order); the texts map them back.
    const idOf = (text: string) => view.options.find((o: { text: string }) => o.text === text).id as string;
    expect(view.options.map((o: { id: string }) => o.id)).not.toContain('o0');
    expect((r.act(items[0], s0, { type: 'select', optionIds: [idOf('Opt 1'), idOf('Opt 0')] }, ctx()) as any).feedback.correct).toBe(true);
    expect((r.act(items[0], s0, { type: 'select', optionIds: [idOf('Opt 0')] }, ctx()) as any).feedback.correct).toBe(false);
    expect((r.act(items[0], s0, { type: 'select', optionIds: [idOf('Opt 0'), idOf('Opt 1'), idOf('Opt 2')] }, ctx()) as any).feedback.correct).toBe(false);
  });

  it('career path and football logic judge free text on the server and hide the answers', () => {
    for (const type of ['careerPath', 'footballLogic'] as const) {
      const r = rules(type);
      const { items } = r.build({ questions: [{ id: 'q', prompt: 'Invented', clubs: ['Club A', 'Club B'], displayAnswer: 'Tarvin Quellbrook', acceptedAnswers: ['Tarvin Quellbrook', 'Quellbrook'], explanation: 'Because Quellbrook' }] });
      const s0 = r.initialState(items[0], 0, {});
      expect(leaks(r.view(items[0], s0, {}), ['Quellbrook'])).toEqual([]);
      const right = r.act(items[0], s0, { type: 'guess', text: 'quelbrook' }, ctx()) as any;
      expect(right.feedback.correct).toBe(true);
      const wrong = r.act(items[0], s0, { type: 'guess', text: 'Someone Else' }, ctx()) as any;
      expect(wrong.feedback.correct).toBe(false);
      expect(r.reveal(items[0], wrong.state)).toMatchObject({ displayAnswer: 'Tarvin Quellbrook' });
      const skipped = r.act(items[0], s0, { type: 'guess', text: '  ' }, ctx()) as any;
      expect(skipped.state.answered).toBeFalsy();
    }
  });
});

describe('Money Drop', () => {
  const session = () => ({
    startingMoney: 1000, secondsPerQuestion: 30,
    questions: [0, 1].map((n) => ({ id: `m${n}`, prompt: `Invented ${n}`, options: ['A', 'B', 'C', 'D'], correctAnswerIndex: 2, clue: n === 0 ? 'Invented clue' : null })),
  });
  const r = rules('moneyDrop');

  it('shuffles options but keeps the right one; the view hides it and the clue', () => {
    const { items } = r.build(session());
    for (const item of items as any[]) expect(item.options[item.correctAnswerIndex]).toBe('C');
    const view = r.view(items[0], r.initialState(items[0], 0, {}), {}) as any;
    expect(view).not.toHaveProperty('correctAnswerIndex');
    expect(view.clue).toBeNull();
    expect(view.hasClue).toBe(true);
  });

  it('keeps the money on the right answer; a manual bet must place the whole bank; a bust ends the run at 0', () => {
    const { items, run } = r.build(session());
    const right = (items[0] as any).correctAnswerIndex as number;
    const s0 = r.initialState(items[0], 0, {});
    const partial = Array(4).fill(0); partial[right] = 500;
    expect((r.act(items[0], s0, { type: 'bet', allocations: partial, auto: false }, ctx({ run, itemCount: 2 })) as any).feedback.rejected).toBe(true);
    const split = Array(4).fill(0); split[right] = 600; split[(right + 1) % 4] = 400;
    const out = r.act(items[0], s0, { type: 'bet', allocations: split, auto: false }, ctx({ run, itemCount: 2 })) as any;
    expect(out.run.bank).toBe(600);
    // A reloaded screen learns from this that the player has bet: only then does a timeout keep the bank.
    expect(r.publicRun!(run)).toMatchObject({ manual: false });
    expect(r.publicRun!(out.run)).toMatchObject({ bank: 600, manual: true });
    expect(out.runEnds).toBe(false);
    const bust = Array(4).fill(0); bust[(right + 1) % 4] = 1000;
    const busted = r.act(items[0], s0, { type: 'bet', allocations: bust, auto: false }, ctx({ run, itemCount: 2 })) as any;
    expect(busted.runEnds).toBe(true);
    expect(r.total(items, [busted.state], busted.run)).toBe(0);
  });

  it('a timer that placed nothing ends the run with its bank, never perfect; an idle run scores 0', () => {
    const { items, run } = r.build(session());
    const right = (items[0] as any).correctAnswerIndex as number;
    const all = Array(4).fill(0); all[right] = 1000;
    const first = r.act(items[0], r.initialState(items[0], 0, {}), { type: 'bet', allocations: all, auto: false }, ctx({ run, itemCount: 2 })) as any;
    const empty = r.act(items[1], r.initialState(items[1], 0, {}), { type: 'bet', allocations: [0, 0, 0, 0], auto: true }, ctx({ run: first.run, index: 1, itemCount: 2 })) as any;
    expect(empty.runEnds).toBe(true);
    const score = r.total(items, [first.state, empty.state], empty.run);
    expect(score).toBe(1000);
    expect(r.perfect(items, [first.state, empty.state], empty.run, score)).toBe(false);
    const idle = r.act(items[0], r.initialState(items[0], 0, {}), { type: 'bet', allocations: all, auto: true }, ctx({ run, itemCount: 2 })) as any;
    expect(r.total(items, [idle.state], idle.run)).toBe(0);
  });

  it('perfect: every question bet by hand with the whole bank kept', () => {
    const { items, run } = r.build(session());
    let current = run;
    const states: any[] = [];
    items.forEach((item: any, i) => {
      const all = Array(4).fill(0); all[item.correctAnswerIndex] = current.bank;
      const out = r.act(item, r.initialState(item, 0, {}), { type: 'bet', allocations: all, auto: false }, ctx({ run: current, index: i, itemCount: 2 })) as any;
      states.push(out.state);
      current = out.run;
    });
    expect(r.perfect(items, states, current, r.total(items, states, current))).toBe(true);
  });

  it('lifelines: 50/50 hides two wrong options once (a bet on them is refused); the clue once; change skips once, never the last', () => {
    const { items, run } = r.build(session());
    const s0 = r.initialState(items[0], 0, {});
    const fifty = r.act(items[0], s0, { type: 'fiftyFifty' }, ctx({ run, itemCount: 2 })) as any;
    expect(fifty.feedback.hidden).toHaveLength(2);
    expect(fifty.feedback.hidden).not.toContain((items[0] as any).correctAnswerIndex);
    const onHidden = Array(4).fill(0); onHidden[fifty.feedback.hidden[0]] = 1000;
    expect((r.act(items[0], fifty.state, { type: 'bet', allocations: onHidden, auto: false }, ctx({ run: fifty.run, itemCount: 2 })) as any).feedback.rejected).toBe(true);
    const clue = r.act(items[0], s0, { type: 'clue' }, ctx({ run, itemCount: 2 })) as any;
    expect(clue.feedback.clue).toBe('Invented clue');
    expect(clue.run.clueUsed).toBe(true);
    expect((r.act(items[1], r.initialState(items[1], 0, {}), { type: 'change' }, ctx({ run, index: 1, itemCount: 2 })) as any).feedback.changed).toBe(false);
    const changed = r.act(items[0], s0, { type: 'change' }, ctx({ run, itemCount: 2 })) as any;
    expect(changed.state.resolved).toBe(true);
    expect(changed.run.changeUsed).toBe(true);
  });
});

describe('Who Am I', () => {
  const r = rules('clues');
  const header = { secondsPerClueStep: 10 };
  const item = { id: 'c', displayAnswer: 'Pavo Zelko', acceptedAnswers: ['Pavo Zelko'], clues: [1, 2, 3].map((n) => ({ type: 'fact', content: `Invented clue ${n}` })) };

  it('serves only the clues that have opened; the clock opens the next, a wrong guess too (restarting its step)', () => {
    const s0 = r.initialState(item, 0, header);
    const view = r.view(item, s0, {}) as any;
    expect(view.clues.map((c: any) => c.content)).toEqual(['Invented clue 1', '', '']);
    expect(leaks(view, ['Zelko', 'Invented clue 2'])).toEqual([]);
    const later = r.project!(item, s0, 10_500, header);
    expect(later.revealed).toBe(2);
    const wrong = r.act(item, s0, { type: 'guess', text: 'Brint' }, ctx({ now: 4_000 })) as any;
    expect(wrong.state.revealed).toBe(2);
    expect(wrong.state.stepStartedAt).toBe(4_000);
    expect(r.deadline!(item, wrong.state, header)).toBe(4_000 + 2 * 10_000);
  });

  it('points by clues seen: 100, 80, 60 … never below 20', () => {
    expect([1, 2, 3, 5, 9].map(cluesPoints)).toEqual([100, 80, 60, 20, 20]);
    const solved = r.act(item, { ...r.initialState(item, 0, header), revealed: 2 }, { type: 'guess', text: 'zelko' }, ctx()) as any;
    expect(solved.state.points).toBe(80);
  });

  it('a nickname answers until a clue that opened says it', () => {
    const known = { ...item, acceptedAnswers: ['Pavo Zelko', 'The Heron'], clues: [{ type: 'fact', content: 'Invented clue 1' }, { type: 'fact', content: 'Fans call me the Heron.' }] };
    const guess = (revealed: number, text: string) => (r.act(known, { ...r.initialState(known, 0, header), revealed }, { type: 'guess', text }, ctx()) as any).feedback.correct;
    expect([guess(1, 'heron'), guess(1, 'The Heron'), guess(2, 'The Heron'), guess(2, 'Zelko')]).toEqual([true, true, false, true]);
  });
});

describe('Countdown', () => {
  const r = rules('countdown');
  const round = { id: 'r', prompt: 'Invented list', answerGroups: [{ id: 'g1', display: 'Morvane', acceptedAnswers: ['Morvane'] }, { id: 'g2', display: 'Ostrel', acceptedAnswers: ['Ostrel'] }] };

  it('plays two rounds whatever the config, hides the groups, counts each answer once and repeats free', () => {
    expect(r.build({ rounds: [round, round, round] }).items).toHaveLength(2);
    const s0 = r.initialState(round, 0, {});
    expect(leaks(r.view(round, s0, {}), ['Morvane', 'Ostrel'])).toEqual([]);
    const a = r.act(round, s0, { type: 'guess', text: 'morvane' }, ctx()) as any;
    expect(a.feedback).toEqual({ accepted: true, display: 'Morvane' });
    const again = r.act(round, a.state, { type: 'guess', text: 'morvane' }, ctx()) as any;
    expect(again.feedback.accepted).toBe(false);
    expect(again.state.tried).toHaveLength(1);
    const done = r.act(round, a.state, { type: 'guess', text: 'Ostrel' }, ctx()) as any;
    expect(done.state.resolved).toBe(true);
    expect(r.total([round], [done.state], {})).toBe(2);
  });

  it('caps distinct guesses per round', () => {
    let s = r.initialState(round, 0, {});
    for (let i = 0; i < 200; i += 1) s = (r.act(round, s, { type: 'guess', text: `zz${i}` }, ctx()) as any).state;
    expect((r.act(round, s, { type: 'guess', text: 'Morvane' }, ctx()) as any).feedback.limited).toBe(true);
  });
});

describe('Put in Order, Higher or Lower', () => {
  it('put in order: item ids are the attempt\'s own', () => {
    const r = rules('putInOrder');
    const { items } = r.build({ rounds: [{ id: 'p', items: [{ id: 'a1', sortValue: 1 }, { id: 'a2', sortValue: 2 }] }] });
    expect((items[0] as any).items.map((x: { id: string }) => x.id)).not.toContain('a1');
  });

  it('put in order: sort values withheld; only the full right order scores 100', () => {
    const r = rules('putInOrder');
    const round = { id: 'p', prompt: 'Invented', items: [{ id: 'x', label: 'X', sortValue: 2 }, { id: 'y', label: 'Y', sortValue: 1 }, { id: 'z', label: 'Z', sortValue: 3 }] };
    const s0 = r.initialState(round, 0, {});
    expect(JSON.stringify(r.view(round, s0, {}))).not.toContain('sortValue');
    expect((r.act(round, s0, { type: 'order', itemIds: ['y', 'x', 'z'] }, ctx()) as any).feedback.correct).toBe(true);
    expect((r.act(round, s0, { type: 'order', itemIds: ['x', 'y', 'z'] }, ctx()) as any).feedback.correct).toBe(false);
    expect((r.act(round, s0, { type: 'order', itemIds: ['x', 'y'] }, ctx()) as any).feedback.rejected).toBe(true);
    expect(r.points(round, (r.act(round, s0, { type: 'order', itemIds: ['y', 'x', 'z'] }, ctx()) as any).state)).toBe(100);
  });

  it('higher or lower: values only of matchups already picked; a wrong pick ends the round', () => {
    const r = rules('highLow');
    const { items } = r.build({ rounds: [{ id: 'h', statLabel: 'Goals', matchups: [{ id: 'm1', leftName: 'A', leftValue: 91, rightName: 'B', rightValue: 17 }, { id: 'm2', leftName: 'C', leftValue: 33, rightName: 'D', rightValue: 71 }] }] });
    const round = items[0] as any;
    const s0 = r.initialState(round, 0, {});
    const view = r.view(round, s0, {}) as any;
    expect(view.matchups[0]).not.toHaveProperty('leftValue');
    const m1 = round.matchups[0];
    const higher = m1.leftValue >= m1.rightValue ? 'left' : 'right';
    const first = r.act(round, s0, { type: 'pick', matchupIndex: 0, side: higher }, ctx()) as any;
    expect(first.feedback.correct).toBe(true);
    expect((r.view(round, first.state, {}) as any).matchups[0].leftValue).toBe(m1.leftValue);
    expect((r.view(round, first.state, {}) as any).matchups[1]).not.toHaveProperty('rightValue');
    expect((r.act(round, first.state, { type: 'pick', matchupIndex: 0, side: higher }, ctx()) as any).feedback).toBeNull();
    const m2 = round.matchups[1];
    const lower = m2.leftValue >= m2.rightValue ? 'right' : 'left';
    const out = r.act(round, first.state, { type: 'pick', matchupIndex: 1, side: lower }, ctx()) as any;
    expect(out.state.resolved).toBe(true);
    expect(r.total(items, [out.state], {})).toBe(0);
  });
});

describe('Missing XI, Pass Chain, Stat Sniper, Card Detective', () => {
  it('missing xi: names and faces withheld until named; three misses end the squad', () => {
    const r = rules('missingXi');
    const squad = { id: 's', team: 'Invented FC', slots: [{ id: 'a', position: 'GK', name: 'Pavo Zelko', acceptedAnswers: ['Pavo Zelko'], imageUrl: 'https://example.invalid/a.png' }, { id: 'b', position: 'ST', name: 'Tarvin Quellbrook', acceptedAnswers: ['Tarvin Quellbrook'], imageUrl: null }] };
    const s0 = r.initialState(squad, 0, {});
    expect(leaks(r.view(squad, s0, {}), ['Zelko', 'Quellbrook', 'example.invalid'])).toEqual([]);
    const named = r.act(squad, s0, { type: 'name', slotId: 'a', text: 'zelko' }, ctx()) as any;
    expect(named.feedback).toMatchObject({ ok: true, name: 'Pavo Zelko' });
    expect(leaks(r.view(squad, named.state, {}), ['Quellbrook'])).toEqual([]);
    let s = named.state;
    for (let i = 0; i < 3; i += 1) s = (r.act(squad, s, { type: 'name', slotId: 'b', text: 'Wrong Name' }, ctx()) as any).state;
    expect(s.resolved).toBe(true);
    expect(r.total([squad], [s], {})).toBe(1);
  });

  it('pass chain: the server keeps the chain end; the solution only in the reveal; perfect only within par', async () => {
    const r = rules('passChain');
    const puzzle = { id: 'pz', par: 2, start: { id: 'p-start', name: 'Start' }, target: { id: 'p-target', name: 'Target' }, solution: [{ player: { id: 'p-bridge', name: 'Hidden Bridge' }, via: 'Club', kind: 'club' }] };
    const s0 = r.initialState(puzzle, 0, {});
    expect(leaks(r.view(puzzle, s0, {}), ['Hidden Bridge'])).toEqual([]);
    const calls: unknown[] = [];
    const judge = async (input: unknown) => {
      calls.push(input);
      return { status: 'linked' as const, player: { id: 'p-mid', name: 'Mid', clubs: [], imageUrl: null }, viaClub: 'Invented Club', viaKind: 'club' as const, reachesTarget: true, targetClub: 'Other Club', targetKind: 'club' as const };
    };
    const out = await r.act(puzzle, s0, { type: 'link', text: 'mid' }, { ...ctx(), passChainLink: judge }) as any;
    expect(calls[0]).toMatchObject({ fromPlayerId: 'p-start', targetPlayerId: 'p-target', chain: ['p-start'] });
    expect(out.state.solved).toBe(true);
    expect(out.state.chain).toHaveLength(1);
    expect(r.perfect([puzzle], [out.state], {}, 1)).toBe(true);
    expect(r.perfect([{ ...puzzle, par: 1 }], [out.state], {}, 1)).toBe(false);
    expect(r.reveal(puzzle, out.state)).toMatchObject({ solution: puzzle.solution });
  });

  it('stat sniper: value withheld; proximity points; a missing guess is no guess', () => {
    const r = rules('statSniper');
    const q = { id: 'n', prompt: 'Invented stat', value: 137, min: 0, max: 400, step: 1 };
    expect(r.view(q, r.initialState(q, 0, {}), {})).not.toHaveProperty('value');
    expect((r.act(q, r.initialState(q, 0, {}), { type: 'guess', value: 137 }, ctx()) as any).state.points).toBe(100);
    expect(sniperPoints(237, q)).toBe(0);
    // The answer sits on the slider's middle: an untouched slider must not be paid for it.
    const middle = { ...q, value: 200 };
    const closed = r.close(middle, r.initialState(middle, 0, {}), 'timeout', {}, { index: 0, itemCount: 1 }).state;
    expect(closed.answered).not.toBe(true);
    expect(r.points(middle, closed)).toBe(0);
    expect(r.reveal(middle, closed)).toEqual({ value: 200, guess: null, points: 0 });
    expect(r.total([middle], [closed], {})).toBe(0);
  });

  it('card detective: only free and bought clues are served; a wrong name costs 15; a solve scores what is left', () => {
    const r = rules('cardDetective');
    const card = { id: 'card-1', edition: 'e', editionLabel: 'Invented Ed', name: 'Pavo Zelko', acceptedAnswers: ['Pavo Zelko'], overall: 87, position: 'ST', nation: 'Nowhere', nationCode: 'xx', league: 'Invented League', club: 'Invented Club', stats: { pac: 81, sho: 82, pas: 83, dri: 84, def: 35, phy: 76 }, faceUrl: 'https://example.invalid/f.png', difficulty: 'easy' };
    const s0 = r.initialState(card, 0, {});
    const view = r.view(card, s0, {}) as any;
    expect(view.open).toHaveLength(3);
    expect(leaks(view, ['Zelko', 'Invented Club', 'Invented League', 'example.invalid', '"overall"'])).toEqual([]);
    const bought = r.act(card, s0, { type: 'buy', clue: 'club' }, ctx()) as any;
    expect(bought.state.coins).toBe(80);
    expect((r.view(card, bought.state, {}) as any).clues.club).toBe('Invented Club');
    // The English name finds the badge; the reader's own is written under it, and only for the clue that is open.
    const inHisLanguage = { ...card, clubName: 'Klub Wymyślony', leagueName: 'Liga Wymyślona' };
    const clues = (r.view(inHisLanguage, bought.state, {}) as any).clues;
    expect([clues.club, clues.clubName, clues.league, clues.leagueName]).toEqual(['Invented Club', 'Klub Wymyślony', undefined, undefined]);
    const wrong = r.act(card, bought.state, { type: 'guess', text: 'Brint' }, ctx()) as any;
    expect(wrong.state.coins).toBe(65);
    const solved = r.act(card, wrong.state, { type: 'guess', text: 'zelko' }, ctx()) as any;
    expect(r.points(card, solved.state)).toBe(65);
    expect(r.cardOutcomes!([card], [solved.state])).toEqual([{ cardId: 'card-1', solved: true, cluesRevealed: 1, coinsLeft: 65 }]);
  });
});

describe('coverage', () => {
  it('every live classic daily has server rules; FIFA Cards (retired) has none', () => {
    expect(Object.keys(ATTEMPT_RULES).sort()).toEqual(['cardDetective', 'careerPath', 'clues', 'countdown', 'footballLogic', 'highLow', 'imposter', 'missingXi', 'moneyDrop', 'passChain', 'putInOrder', 'statSniper', 'trueFalse']);
    expect(ATTEMPT_RULES.fifaCards).toBeUndefined();
  });
});

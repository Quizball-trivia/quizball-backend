import { describe, expect, it } from 'vitest';
import {
  FOOTBALL_GRID_CHALLENGE_QUIZ_MS,
  FOOTBALL_GRID_CHALLENGE_WINDOW_MS,
  FOOTBALL_GRID_COUNTDOWN_MS,
  FootballGridRuleError,
  acknowledgeHandoff,
  applyResolvedAnswer,
  callChallenge,
  challengePicksPass,
  challengeableClaim,
  createFootballGridState,
  expireTurn,
  forfeitMatch,
  markReady,
  offerDraw,
  passTurn,
  resolveChallenge,
  startTurnAfterCountdown,
  waiveChallenge,
  type FootballGridBoardView,
  type FootballGridState,
} from '../../src/modules/football-grid/index.js';
import {
  buildChallengeQuiz,
  cellCriteria,
  challengeKindsGivenAway,
} from '../../src/modules/football-grid/football-grid-challenge.js';

const criterion = (id: string, family: 'club' | 'country' | 'wildcard' = 'club') => ({
  id, key: id, family, labelEn: id, labelKa: id, assetKey: null, difficulty: 'normal' as const,
});

const board: FootballGridBoardView = {
  boardId: 'board-1',
  boardVersion: 1,
  checksum: 'checksum',
  rows: [criterion('r1'), criterion('r2'), criterion('r3')],
  columns: [criterion('c1'), criterion('c2'), criterion('c3')],
};

const QUESTIONS = [
  { kind: 'position' as const, options: ['GK', 'DEF', 'MID', 'FWD'] },
  { kind: 'nationality' as const, options: ['Nigeria', 'Ghana', 'Spain', 'Italy'] },
];

/** A live game with u1 to move. `challenges` says who still holds their challenge (the trial switched on). */
function activeState(challenges: { u1?: boolean; u2?: boolean } | null = { u1: true, u2: true }, bot = false): FootballGridState {
  const handoff = createFootballGridState({
    matchId: 'match-1', board,
    players: [{ userId: 'u1', seat: 1 }, { userId: 'u2', seat: 2, isBot: bot }],
    openerUserId: 'u1', nowMs: 1_000,
  });
  const h1 = acknowledgeHandoff(handoff, 'u1', handoff.stateVersion, 1_001);
  const h2 = bot ? h1 : acknowledgeHandoff(h1, 'u2', h1.stateVersion, 1_002);
  const r1 = markReady(h2, 'u1', h2.stateVersion, 1_003);
  const r2 = bot ? r1 : markReady(r1, 'u2', r1.stateVersion, 1_004);
  const state = startTurnAfterCountdown(r2, r2.stateVersion, 1_004 + FOOTBALL_GRID_COUNTDOWN_MS);
  if (challenges) {
    state.players[0].challengeAvailable = challenges.u1 ?? false;
    state.players[1].challengeAvailable = challenges.u2 ?? false;
  }
  return state;
}

const NOW = 20_000;

function claim(state: FootballGridState, userId: string, cellIndex: number, nowMs = NOW): FootballGridState {
  return applyResolvedAnswer(state, {
    userId, expectedStateVersion: state.stateVersion, cellIndex, outcome: 'correct', footballPlayerId: `p${cellIndex}`, nowMs,
  });
}

/** u1 holds cells 0 and 1 and u2 holds 3 and 4; u1 is to move and cell 2 wins the top row. */
function beforeWinningMove(challenges?: { u1?: boolean; u2?: boolean } | null, bot = false): FootballGridState {
  let state = activeState(challenges, bot);
  state = claim(state, 'u1', 0);
  state = claim(state, 'u2', 3);
  state = claim(state, 'u1', 1);
  state = claim(state, 'u2', 4);
  return state;
}

const expectRule = (run: () => unknown, code: string) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FootballGridRuleError);
    expect((error as FootballGridRuleError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
};

describe('football grid "Prove it" challenge: rules', () => {
  it('changes nothing while the trial is off: a winning answer ends the board at once', () => {
    const won = claim(beforeWinningMove(null), 'u1', 2);
    expect(won.phase).toBe('terminal');
    expect(won.winnerUserId).toBe('u1');
    expect(won.challenge ?? null).toBeNull();
    expect(challengeableClaim(activeState(null), 'u1')).toBeNull();
  });

  it('a non-winning answer can be challenged at the start of the rival\'s next turn, and only then', () => {
    let state = claim(activeState(), 'u1', 0);
    expect(challengeableClaim(state, 'u2')).toMatchObject({ cellIndex: 0, claimantUserId: 'u1' });
    // Not the claimant, and not once the rival has moved on.
    expect(challengeableClaim(state, 'u1')).toBeNull();
    state = passTurn(state, 'u2', state.stateVersion, NOW);
    state = passTurn(state, 'u1', state.stateVersion, NOW);
    expect(challengeableClaim(state, 'u2')).toBeNull();
  });

  it('calling a challenge freezes the board, spends the challenge and starts the quiz clock', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'Jay-Jay Okocha', nowMs: NOW });
    expect(quiz.challenge).toMatchObject({ status: 'quiz', byUserId: 'u2', targetUserId: 'u1', cellIndex: 0, pendingWin: false, playerName: 'Jay-Jay Okocha' });
    expect(quiz.players.find((p) => p.userId === 'u2')?.challengeAvailable).toBe(false);
    expect(quiz.players.find((p) => p.userId === 'u1')?.challengeAvailable).toBe(true);
    expect(quiz.currentPlayerUserId).toBe('u2');
    expect(Date.parse(quiz.turnDeadlineAt!)).toBe(NOW + FOOTBALL_GRID_CHALLENGE_QUIZ_MS);
    expect(quiz.stateVersion).toBe(claimed.stateVersion + 1);
    // Nothing else moves until it is decided.
    expectRule(() => claim(quiz, 'u2', 5), 'CHALLENGE_PENDING');
    expectRule(() => passTurn(quiz, 'u2', quiz.stateVersion, NOW), 'CHALLENGE_PENDING');
    expectRule(() => offerDraw(quiz, 'u1', quiz.stateVersion, NOW), 'CHALLENGE_PENDING');
    expectRule(() => callChallenge(quiz, { userId: 'u1', expectedStateVersion: quiz.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW }), 'CHALLENGE_UNAVAILABLE');
  });

  it('a second challenge by the same player is refused', () => {
    const claimed = claim(activeState({ u1: true, u2: false }), 'u1', 0);
    expectRule(() => callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW }), 'CHALLENGE_UNAVAILABLE');
  });

  it('passed: the square stands and the challenger plays on with a fresh clock', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW });
    const done = resolveChallenge(quiz, { userId: 'u1', expectedStateVersion: quiz.stateVersion, outcome: 'passed', picks: [2, 0], correct: [2, 0], nowMs: NOW + 5_000 });
    expect(done.challenge).toMatchObject({ status: 'resolved', outcome: 'passed', picks: [2, 0], correct: [2, 0] });
    expect(done.claims.map((c) => c.cellIndex)).toEqual([0]);
    expect(done.phase).toBe('turn');
    expect(done.currentPlayerUserId).toBe('u2');
    expect(done.turnNumber).toBe(quiz.turnNumber);
    expect(Date.parse(done.turnDeadlineAt!)).toBe(NOW + 5_000 + done.settings.turnMs);
    // Play resumes: the resolved marker does not block anything.
    expect(claim(done, 'u2', 5, NOW + 6_000).claims).toHaveLength(2);
  });

  it('failed: the square is cleared and its footballer can be named again', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW });
    const done = resolveChallenge(quiz, { userId: 'u1', expectedStateVersion: quiz.stateVersion, outcome: 'failed', picks: [1, 0], correct: [2, 0], nowMs: NOW + 5_000 });
    expect(done.challenge).toMatchObject({ status: 'resolved', outcome: 'failed' });
    expect(done.claims).toHaveLength(0);
    expect(done.currentPlayerUserId).toBe('u2');
    const retaken = applyResolvedAnswer(done, { userId: 'u2', expectedStateVersion: done.stateVersion, cellIndex: 0, outcome: 'correct', footballPlayerId: 'p0', nowMs: NOW + 6_000 });
    expect(retaken.claims).toMatchObject([{ cellIndex: 0, claimantUserId: 'u2' }]);
  });

  it('only the challenged player may answer the quiz', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW });
    expectRule(() => resolveChallenge(quiz, { userId: 'u2', expectedStateVersion: quiz.stateVersion, outcome: 'passed', picks: [2, 0], correct: [2, 0], nowMs: NOW }), 'NO_CHALLENGE');
    expectRule(() => resolveChallenge(claimed, { userId: 'u1', expectedStateVersion: claimed.stateVersion, outcome: 'passed', picks: [], correct: [], nowMs: NOW }), 'NO_CHALLENGE');
  });

  it('answers sent after the quiz clock are refused; the clock itself may still decide', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW });
    const late = NOW + FOOTBALL_GRID_CHALLENGE_QUIZ_MS + 1;
    expectRule(() => resolveChallenge(quiz, { userId: 'u1', expectedStateVersion: quiz.stateVersion, outcome: 'passed', picks: [2, 0], correct: [2, 0], nowMs: late }), 'LATE_COMMAND');
    expect(expireTurn(quiz, quiz.stateVersion, late, { challengeCorrect: [2, 0] }).challenge).toMatchObject({ outcome: 'timeout' });
  });

  it('an unanswered quiz times out as a fail, without counting as a missed turn', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW });
    const done = expireTurn(quiz, quiz.stateVersion, NOW + FOOTBALL_GRID_CHALLENGE_QUIZ_MS, { challengeCorrect: [2, 0] });
    expect(done.challenge).toMatchObject({ status: 'resolved', outcome: 'timeout', picks: null, correct: [2, 0] });
    expect(done.claims).toHaveLength(0);
    expect(done.currentPlayerUserId).toBe('u2');
    expect(done.players.every((p) => p.noActionTimeouts === 0)).toBe(true);
  });

  it('a board-winning answer opens a short window for a rival who still holds their challenge', () => {
    const before = beforeWinningMove();
    const window = claim(before, 'u1', 2);
    expect(window.phase).toBe('turn');
    expect(window.winnerUserId).toBeNull();
    expect(window.challenge).toMatchObject({ status: 'window', byUserId: 'u2', targetUserId: 'u1', cellIndex: 2, pendingWin: true });
    expect(window.currentPlayerUserId).toBe('u2');
    // Stored like any answer that did not win: the turn has moved on by one.
    expect(window.turnNumber).toBe(before.turnNumber + 1);
    expect(window.claims.at(-1)).toMatchObject({ cellIndex: 2, turnNumber: before.turnNumber });
    expect(Date.parse(window.turnDeadlineAt!)).toBe(NOW + FOOTBALL_GRID_CHALLENGE_WINDOW_MS);
    expectRule(() => claim(window, 'u2', 5), 'CHALLENGE_PENDING');
    expect(challengeableClaim(window, 'u2')).toMatchObject({ cellIndex: 2 });
    expect(challengeableClaim(window, 'u1')).toBeNull();
  });

  it('no window when the rival has used their challenge, or is a bot', () => {
    expect(claim(beforeWinningMove({ u1: true, u2: false }), 'u1', 2).phase).toBe('terminal');
    expect(claim(beforeWinningMove({ u1: true, u2: true }, true), 'u1', 2).phase).toBe('terminal');
  });

  it('letting it stand, or running out the window, decides the board for the claimant', () => {
    const window = claim(beforeWinningMove(), 'u1', 2);
    for (const done of [
      waiveChallenge(window, 'u2', window.stateVersion, NOW + 1_000),
      expireTurn(window, window.stateVersion, NOW + FOOTBALL_GRID_CHALLENGE_WINDOW_MS),
    ]) {
      expect(done.phase).toBe('terminal');
      expect(done.winnerUserId).toBe('u1');
      expect(done.completionReason).toBe('line');
      expect(done.challenge).toBeNull();
      expect(done.players.find((p) => p.userId === 'u2')?.challengeAvailable).toBe(true);
    }
    expectRule(() => waiveChallenge(window, 'u1', window.stateVersion, NOW), 'NO_CHALLENGE');
  });

  it('a challenged winning answer wins the board when proved, and is cleared when not', () => {
    const window = claim(beforeWinningMove(), 'u1', 2);
    const quiz = callChallenge(window, { userId: 'u2', expectedStateVersion: window.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW + 1_000 });
    expect(quiz.challenge).toMatchObject({ status: 'quiz', pendingWin: true, cellIndex: 2 });

    const proved = resolveChallenge(quiz, { userId: 'u1', expectedStateVersion: quiz.stateVersion, outcome: 'passed', picks: [2, 0], correct: [2, 0], nowMs: NOW + 4_000 });
    expect(proved.phase).toBe('terminal');
    expect(proved.winnerUserId).toBe('u1');
    expect(proved.completionReason).toBe('line');
    expect(proved.challenge).toMatchObject({ status: 'resolved', outcome: 'passed' });

    const cleared = resolveChallenge(quiz, { userId: 'u1', expectedStateVersion: quiz.stateVersion, outcome: 'failed', picks: [0, 0], correct: [2, 0], nowMs: NOW + 4_000 });
    expect(cleared.phase).toBe('turn');
    expect(cleared.winnerUserId).toBeNull();
    expect(cleared.claims.map((c) => c.cellIndex).sort()).toEqual([0, 1, 3, 4]);
    expect(cleared.currentPlayerUserId).toBe('u2');
  });

  it('a forfeit during a quiz ends the match and drops the undecided challenge', () => {
    const claimed = claim(activeState(), 'u1', 0);
    const quiz = callChallenge(claimed, { userId: 'u2', expectedStateVersion: claimed.stateVersion, questions: QUESTIONS, playerName: 'x', nowMs: NOW });
    const done = forfeitMatch(quiz, 'u1', 'forfeit', NOW + 1_000);
    expect(done.phase).toBe('terminal');
    expect(done.challenge).toBeNull();
  });

  it('judges the picks: every question right, nothing missing', () => {
    expect(challengePicksPass([2, 0], [2, 0])).toBe(true);
    expect(challengePicksPass([2, 1], [2, 0])).toBe(false);
    expect(challengePicksPass([2, null], [2, 0])).toBe(false);
    expect(challengePicksPass([2], [2, 0])).toBe(false);
    expect(challengePicksPass(null, [2, 0])).toBe(false);
    expect(challengePicksPass([], [])).toBe(false);
  });
});

describe('football grid "Prove it" challenge: the quiz', () => {
  const okocha = { nationality: 'Nigeria', positionGroup: 'MID', dateOfBirth: '1973-08-14' };
  /** A fixed sequence, so the shuffles are the same on every run. */
  const seeded = (seed = 7) => {
    let value = seed;
    return () => {
      value = (value * 16807) % 2147483647;
      return (value - 1) / 2147483646;
    };
  };

  it('asks two questions with the right answer among four options', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const quiz = buildChallengeQuiz(okocha, [criterion('club:psg'), criterion('club:bolton')], seeded(seed))!;
      expect(quiz.questions).toHaveLength(2);
      quiz.questions.forEach((question, index) => {
        expect(question.options).toHaveLength(4);
        expect(new Set(question.options).size).toBe(4);
        const right = question.options[quiz.correct[index]];
        if (question.kind === 'nationality') expect(right).toBe('Nigeria');
        if (question.kind === 'position') expect(right).toBe('MID');
        if (question.kind === 'birth_decade') {
          expect(right).toBe('1970');
          expect(question.options.map(Number)).toEqual([...question.options.map(Number)].sort((a, b) => a - b));
          expect(Math.max(...question.options.map(Number))).toBeLessThanOrEqual(2010);
        }
      });
    }
  });

  it('never asks what the cell\'s own clues give away', () => {
    const clues = [criterion('country:ng', 'country'), criterion('wildcard:position-mid', 'wildcard')];
    expect([...challengeKindsGivenAway(clues)].sort()).toEqual(['nationality', 'position']);
    const quiz = buildChallengeQuiz(okocha, clues, seeded())!;
    expect(quiz.questions.map((q) => q.kind)).toEqual(['birth_decade']);
    expect(challengeKindsGivenAway([criterion('wildcard:born-1970s', 'wildcard')]).has('birth_decade')).toBe(true);
  });

  it('cannot be built when there is nothing clean to ask', () => {
    expect(buildChallengeQuiz({ nationality: null, positionGroup: null, dateOfBirth: null }, [], seeded())).toBeNull();
    expect(buildChallengeQuiz({ nationality: 'Nigeria', positionGroup: 'ATT', dateOfBirth: 'unknown' }, [criterion('country:ng', 'country')], seeded())).toBeNull();
  });

  it('does not offer the same country under another spelling as a wrong option', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const quiz = buildChallengeQuiz({ nationality: 'USA', positionGroup: null, dateOfBirth: null }, [], seeded(seed))!;
      expect(quiz.questions[0].options).not.toContain('United States');
      expect(quiz.questions[0].options[quiz.correct[0]]).toBe('USA');
    }
  });

  it('reads a cell\'s two clues from its row and column', () => {
    expect(cellCriteria(board, 5).map((c) => c.id)).toEqual(['r2', 'c3']);
    expect(cellCriteria(board, 0).map((c) => c.id)).toEqual(['r1', 'c1']);
  });
});

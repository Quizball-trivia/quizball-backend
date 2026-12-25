import { describe, expect, it } from 'vitest';
import { applyKarma, bandOf, botAnswer, voteState, KARMA_VOTE_MS } from '../../src/modules/karma/karma.rules.js';

const now = new Date('2026-12-26T12:00:00Z');
const at = (ms: number) => new Date(now.getTime() + ms);

describe('karma rules', () => {
  it('finishing gives 1 up to 100; quitting costs 10 and a lost connection 5, never below 0', () => {
    expect(applyKarma(100, 'finished')).toEqual({ score: 100, delta: 0 });
    expect(applyKarma(84, 'finished')).toEqual({ score: 85, delta: 1 });
    expect(applyKarma(100, 'quit')).toEqual({ score: 90, delta: -10 });
    expect(applyKarma(100, 'away')).toEqual({ score: 95, delta: -5 });
    expect(applyKarma(4, 'quit')).toEqual({ score: 0, delta: -4 });
    expect([80, 79, 60, 59, 0].map(bandOf)).toEqual(['good', 'yellow', 'yellow', 'red', 'red']);
  });
  it('a vote passes only when every seat said yes in time', () => {
    const vote = (answers: Array<[string, boolean, number]>) => ({ started_by: 'a', seats: 3, expires_at: at(KARMA_VOTE_MS), answers: answers.map(([userId, yes, ms]) => ({ userId, yes, at: at(ms).toISOString() })) });
    const all = vote([['a', true, 0], ['b', true, 1000], ['c', true, 5000]]);
    expect(voteState(all, at(4999))).toMatchObject({ state: 'open', yes: 2 });
    expect(voteState(all, at(5000)).state).toBe('passed');
    expect(voteState(all, at(KARMA_VOTE_MS * 9)).state).toBe('passed');
    expect(voteState(vote([['a', true, 0], ['b', false, 10]]), at(10)).state).toBe('rejected');
    expect(voteState(vote([['a', true, 0], ['b', true, 10]]), at(KARMA_VOTE_MS)).state).toBe('rejected');
  });
  it('a computer seat answers the same however often it is asked, mostly no, and now and then too late', () => {
    const answers = Array.from({ length: 2000 }, (_, i) => botAnswer(`m${i}`, 'a', 'b', now));
    expect(botAnswer('m1', 'a', 'b', now)).toEqual(answers[1]);
    const late = answers.filter((a) => Date.parse(a.at) > now.getTime() + KARMA_VOTE_MS).length / answers.length;
    expect(late).toBeGreaterThan(0.03);
    expect(late).toBeLessThan(0.25);
    const share = answers.filter((a) => a.yes).length / answers.length;
    expect(share).toBeGreaterThan(0.3);
    expect(share).toBeLessThan(0.4);
  });
});

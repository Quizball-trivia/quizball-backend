import { describe, expect, it } from 'vitest';
import { applyKarma, bandOf, botAnswer, standingAt, voteState, KARMA_VOTE_MS } from '../../src/modules/karma/karma.rules.js';

const now = new Date('2026-12-26T12:00:00Z');
const at = (ms: number) => new Date(now.getTime() + ms);
const minutes = (d: Date | null) => (d ? (d.getTime() - now.getTime()) / 60_000 : null);

describe('karma rules', () => {
  it('finishing gives 1 up to 100; quitting costs 10, a lost connection 5', () => {
    expect(applyKarma({ score: 100, blockedUntil: null }, 'finished', now)).toMatchObject({ score: 100, delta: 0, blockedUntil: null });
    expect(applyKarma({ score: 84, blockedUntil: null }, 'finished', now)).toMatchObject({ score: 85, delta: 1 });
    expect(applyKarma({ score: 100, blockedUntil: null }, 'quit', now)).toMatchObject({ score: 90, waitMs: 0 });
    expect(applyKarma({ score: 100, blockedUntil: null }, 'away', now).score).toBe(95);
  });
  it('the wait follows the colour the leave ends in', () => {
    expect(minutes(applyKarma({ score: 84, blockedUntil: null }, 'quit', now).blockedUntil)).toBe(5);
    expect(minutes(applyKarma({ score: 60, blockedUntil: null }, 'quit', now).blockedUntil)).toBe(30);
    expect(minutes(applyKarma({ score: 42, blockedUntil: null }, 'quit', now).blockedUntil)).toBe(24 * 60);
    expect([80, 79, 60, 59, 40, 39].map(bandOf)).toEqual(['good', 'yellow', 'yellow', 'red', 'red', 'suspended']);
  });
  it('a finished match never shortens a wait, and a served suspension starts again at 40', () => {
    const until = at(60_000);
    expect(applyKarma({ score: 70, blockedUntil: until }, 'finished', now).blockedUntil).toEqual(until);
    const row = { score: 32, blocked_until: until };
    expect(standingAt(row, now)).toEqual({ score: 32, blockedUntil: until });
    expect(standingAt(row, at(60_000))).toEqual({ score: 40, blockedUntil: null });
    expect(standingAt(null, now)).toEqual({ score: 100, blockedUntil: null });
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

import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { TttAttempt } from '../../src/modules/harness/harness.report-rules.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => []) }));
const {
  closedDay, closedSaid, georgianDay, isSample, needsWords, onlyOf, sampleSaid, tttKind, tttVerdict,
  CLOSED_DAY_CLASSES, NEEDS_WORDS_CLASSES, TTT_CLASSES,
} = await import('../../src/modules/harness/harness.report-rules.js');

const P1 = '00000000-0000-4000-8000-000000000001';
const try_ = (over: Partial<TttAttempt>): TttAttempt => ({ outcome: 'wrong', reason: 'recognized_not_in_cell', count: 1, truncated: false, player: P1, claimedBefore: false, inList: false, live: null, ...over });
const accepted = try_({ outcome: 'correct', reason: 'accepted' });
const used = try_({ outcome: 'already_used', reason: 'player_already_used', claimedBefore: true, inList: null });

describe('Tic Tac Toe: one answer', () => {
  it('an accepted answer or a pass refuses nothing', () => {
    expect(tttKind(accepted)).toBe('none');
    expect(tttKind(try_({ outcome: 'pass', reason: null }))).toBe('none');
  });
  it('a footballer used before is explained only by an earlier claim in the same match', () => {
    expect(tttKind(used)).toBe('used');
    expect(tttKind({ ...used, claimedBefore: false })).toBe('open');
    expect(tttKind({ ...used, player: null })).toBe('open');
  });
  it('recognized but not in the square: one footballer, the list of the active version lacks him, no live check said otherwise', () => {
    expect(tttKind(try_({}))).toBe('not-in-cell');
    expect(tttKind(try_({ live: 'refused' }))).toBe('not-in-cell');
    expect(tttKind(try_({ inList: true }))).toBe('open');
    expect(tttKind(try_({ inList: null }))).toBe('open');
    expect(tttKind(try_({ count: 2 }))).toBe('open');
    expect(tttKind(try_({ truncated: true }))).toBe('open');
    expect(tttKind(try_({ live: 'unsure' }))).toBe('open');
    expect(tttKind(try_({ live: 'accepted' }))).toBe('open');
  });
  it('any other refusal stays open', () => {
    for (const outcome of ['late', 'stale', 'ambiguous', 'internal_error']) expect(tttKind(try_({ outcome, reason: null }))).toBe('open');
    expect(tttKind(try_({ reason: 'no_matching_alias' }))).toBe('open');
  });
});

describe('Tic Tac Toe: the rule for an item', () => {
  it('no answer on the board, or only accepted ones: no refusal happened', () => {
    expect(tttVerdict([[]])?.rule).toBe('ttt-no-refusal');
    expect(tttVerdict([[accepted, accepted]])?.rule).toBe('ttt-no-refusal');
  });
  it('every refusal a footballer used before', () => {
    expect(tttVerdict([[accepted, used], [used]])?.rule).toBe('ttt-already-used');
  });
  it('a refusal not in the square names that rule, with or without used ones', () => {
    expect(tttVerdict([[try_({}), used]])?.rule).toBe('ttt-not-in-cell');
  });
  it('one refusal not explained, or a report whose match is not known, leaves it to a person', () => {
    expect(tttVerdict([[used, try_({ inList: true })]])).toBeNull();
    expect(tttVerdict([[used], null])).toBeNull();
    expect(tttVerdict([])).toBeNull();
  });
});

describe('closed days', () => {
  it('only Top 10 and What Minute?, only before today, never a country day', () => {
    expect(closedDay('tenable', 'days', '2030-05-01:0', '2030-05-02')).toEqual({ day: '2030-05-01', part: 0 });
    expect(closedDay('minuto', 'days', '2030-05-01:7', '2030-05-02')).toEqual({ day: '2030-05-01', part: 7 });
    expect(closedDay('tenable', 'days', '2030-05-02:0', '2030-05-02')).toBeNull();
    expect(closedDay('conexiones', 'days', '2030-05-01:0', '2030-05-02')).toBeNull();
    expect(closedDay('tenable', 'room', '2030-05-01:0', '2030-05-02')).toBeNull();
    expect(closedDay('tenable', 'days', '2030-05-01:xx:0', '2030-05-02')).toBeNull();
  });
  it('the day is the Georgian one', () => {
    expect(georgianDay(new Date('2030-05-01T20:30:00Z'))).toBe('2030-05-02');
    expect(georgianDay(new Date('2030-05-01T19:30:00Z'))).toBe('2030-05-01');
  });
});

describe('which complaints a rule may close', () => {
  it('every open one must be the rule\'s; nothing open, or a report nobody read, is no', () => {
    expect(onlyOf([['answer_refused'], ['answer_refused']], TTT_CLASSES)).toBe(true);
    expect(onlyOf([['answer_refused'], ['fact_or_question_wrong']], TTT_CLASSES)).toBe(false);
    expect(onlyOf([['answer_refused'], []], TTT_CLASSES)).toBe(false);
    expect(onlyOf([], TTT_CLASSES)).toBe(false);
    expect(onlyOf([['picture_or_name', 'silent']], CLOSED_DAY_CLASSES)).toBe(true);
    expect(onlyOf([['picture_or_name', 'app_fault']], CLOSED_DAY_CLASSES)).toBe(false);
    expect(onlyOf([['unread']], CLOSED_DAY_CLASSES)).toBe(false);
  });
  it('needs words: only app, unclear, nothing written or unread; or a match of Draft, Treble, Name Chain without an item', () => {
    expect(needsWords({ game: 'auction', shelf: 'packs', item_id: 'x' }, [['app_fault'], ['unread', 'silent']])).toBe(true);
    expect(needsWords({ game: 'auction', shelf: 'packs', item_id: 'x' }, [['app_fault', 'picture_or_name']])).toBe(false);
    expect(needsWords({ game: 'auction', shelf: 'packs', item_id: 'x' }, [])).toBe(false);
    expect(needsWords({ game: 'draft', shelf: 'none', item_id: 'match:x' }, [['picture_or_name']])).toBe(true);
    expect(needsWords({ game: 'draft', shelf: 'room', item_id: 'x' }, [['picture_or_name']])).toBe(false);
    expect(NEEDS_WORDS_CLASSES.has('answer_refused')).toBe(false);
  });
});

describe('samples and words', () => {
  it('every 10th of a rule goes to a person, counted, not by chance', () => {
    expect([1, 9, 10, 11, 19, 20, 30].map(isSample)).toEqual([false, false, true, false, false, true, true]);
    expect(isSample(0)).toBe(false);
  });
  it('says the rule by name', () => {
    const v = { rule: 'closed-day' as const, reason: 'closed day, no change' };
    expect(closedSaid(v)).toBe('Closed by rule closed-day: closed day, no change');
    expect(sampleSaid(v)).toMatch(/^Sample of rule closed-day /);
  });
});

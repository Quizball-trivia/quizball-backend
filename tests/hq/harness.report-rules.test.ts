import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { TttAttempt } from '../../src/modules/harness/harness.report-rules.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => []) }));
const {
  closedDay, closedSaid, dayForAll, georgianDay, isSample, NO_ANSWERS, needsWords, nothingSaid, nothingToCheck, onlyOf, PARKED, sampleSaid, tttKind, tttVerdict,
  CLOSED_DAY_CLASSES, NEEDS_WORDS_CLASSES, TTT_CLASSES,
} = await import('../../src/modules/harness/harness.report-rules.js');

const P1 = '00000000-0000-4000-8000-000000000001';
const try_ = (over: Partial<TttAttempt>): TttAttempt => ({ outcome: 'wrong', cell: 4, reason: 'recognized_not_in_cell', player: P1, claimedBefore: false, ...over });
const accepted = try_({ outcome: 'correct', reason: 'accepted' });
const used = try_({ outcome: 'already_used', reason: 'player_already_used', claimedBefore: true });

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
  it('a name recognized but not in the square is a question of fact: no rule settles it', () => {
    expect(tttKind(try_({}))).toBe('open');
  });
  it('any other refusal stays open', () => {
    for (const outcome of ['late', 'stale', 'ambiguous', 'internal_error']) expect(tttKind(try_({ outcome, reason: null }))).toBe('open');
    expect(tttKind(try_({ reason: 'no_matching_alias' }))).toBe('open');
  });
});

describe('Tic Tac Toe: the rule for an item, from the reporter\'s own answers', () => {
  const on = (cell: number, ...mine: TttAttempt[]) => ({ cell, mine });
  it('no refusal only when none of the reporter\'s answers was refused and one was on the reported square', () => {
    expect(tttVerdict([on(4, accepted, { ...accepted, cell: 1 })])?.rule).toBe('ttt-no-refusal');
    expect(tttVerdict([on(4, accepted, { ...used, cell: 1 })])).toBeNull();
  });
  it('an answer of the reporter only on another square proves nothing for this one: parked', () => {
    expect(tttVerdict([on(8, { ...accepted, cell: 6 })])).toBe(NO_ANSWERS);
    expect(tttVerdict([on(4)])).toBe(NO_ANSWERS);
  });
  it('already used only when the refused answers on this square are the reporter\'s and were placed earlier', () => {
    expect(tttVerdict([on(4, { ...accepted, cell: 0 }, used)])).toMatchObject({ rule: 'ttt-already-used' });
    expect(tttVerdict([on(2, { ...used, cell: 4 }, { ...accepted, cell: 8 })])).toBe(NO_ANSWERS);
    // An unexplained refusal of theirs on another square: no rule.
    expect(tttVerdict([on(4, used, try_({ cell: 7, reason: 'no_matching_alias' }))])).toBeNull();
  });
  it('a refusal of a name not in the square, one not explained, or a report whose reporter or match is not known: left to the checkers or a person', () => {
    expect(tttVerdict([on(4, try_({}), used)])).toBeNull();
    expect(tttVerdict([on(4, used, try_({ reason: 'no_matching_alias' }))])).toBeNull();
    expect(tttVerdict([on(4, used), null])).toBeNull();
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
  it('a day is over only when both calendars the games turn by have passed it', () => {
    expect(georgianDay(new Date('2030-05-01T20:30:00Z'))).toBe('2030-05-02');
    expect(dayForAll(new Date('2030-05-01T20:30:00Z'))).toBe('2030-05-01');
    expect(dayForAll(new Date('2030-05-01T19:30:00Z'))).toBe('2030-05-01');
    expect(dayForAll(new Date('2030-05-02T00:30:00Z'))).toBe('2030-05-02');
  });
});

describe('which complaints a rule may close', () => {
  it('a closed day closes only for how it looked or read: a fact, or an answer accepted or refused, goes to the two checkers', () => {
    for (const c of ['fact_or_question_wrong', 'wrong_answer_accepted', 'answer_refused'] as const) expect(CLOSED_DAY_CLASSES.has(c)).toBe(false);
    for (const c of ['translation', 'picture_or_name', 'silent'] as const) expect(CLOSED_DAY_CLASSES.has(c)).toBe(true);
  });
  it('every open one must be the rule\'s; nothing open, or a report nobody read, is no', () => {
    expect(onlyOf([['answer_refused'], ['answer_refused']], TTT_CLASSES)).toBe(true);
    expect(onlyOf([['answer_refused'], ['fact_or_question_wrong']], TTT_CLASSES)).toBe(false);
    expect(onlyOf([['answer_refused'], []], TTT_CLASSES)).toBe(false);
    expect(onlyOf([], TTT_CLASSES)).toBe(false);
    expect(onlyOf([['picture_or_name', 'silent']], CLOSED_DAY_CLASSES)).toBe(true);
    expect(onlyOf([['picture_or_name', 'app_fault']], CLOSED_DAY_CLASSES)).toBe(false);
    expect(onlyOf([['fact_or_question_wrong']], CLOSED_DAY_CLASSES)).toBe(false);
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

describe('nothing to check', () => {
  const pack = { game: 'auction', shelf: 'packs', item_id: 'x' };
  it('closes only a parked report that names nothing to look at; a fault of the app stays for the list of faults', () => {
    expect(nothingToCheck(pack, `${PARKED}: only words`, [['unclear'], ['silent']])).toBe(true);
    expect(nothingToCheck(pack, `${PARKED}: only words`, [['unclear', 'app_fault']])).toBe(false);
    expect(nothingToCheck(pack, 'A player says a fact is wrong', [['unclear']])).toBe(false);
    expect(nothingToCheck(pack, `${PARKED}: only words`, [['picture_or_name']])).toBe(false);
    expect(nothingToCheck({ game: 'draft', shelf: 'none', item_id: 'match:x' }, `${PARKED}: only words`, [['picture_or_name']])).toBe(true);
  });
  it('never says the player was wrong', () => {
    expect(nothingSaid('no new report')).toMatch(/^Nothing to check: .*not judged: the player was not found wrong$/);
  });
});

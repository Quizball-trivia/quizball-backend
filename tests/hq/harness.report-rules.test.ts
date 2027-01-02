import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { OwnAnswer } from '../../src/modules/harness/harness.report-rules.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => []) }));
const {
  closedDay, closedSaid, dayForAll, georgianDay, isSample, needsWords, nothingSaid, nothingToCheck, onlyOf, PARKED, plainReason, readerEnd, sampleSaid, UNCLEAR,
  CLOSED_DAY_CLASSES, NEEDS_WORDS_CLASSES, TTT_CLASSES,
} = await import('../../src/modules/harness/harness.report-rules.js');

const own = (over: Partial<OwnAnswer>): OwnAnswer => ({ outcome: 'wrong', cell: 4, exact: true, claimedBefore: false, verdict: null, reason: null, lost: false, ...over });
const on = (cell: number, ...mine: OwnAnswer[]) => ({ cell, mine });
const accepted = own({ outcome: 'correct' });

describe('a refused answer ends by what the game stored and what the readers said', () => {
  it('no answer of the reporter on the square: not recorded, a fault of the app; one on another square does not count', () => {
    expect(readerEnd([on(8, own({ cell: 6, outcome: 'correct' }))])?.rule).toBe('not-recorded');
    // A refusal of theirs on another square: the flag may be on the wrong square, so it stays open.
    expect(readerEnd([on(8, own({ cell: 6 }))])).toBeNull();
    expect(readerEnd([on(4)])?.rule).toBe('not-recorded');
  });
  it('the answer was accepted on the square: it counted', () => {
    expect(readerEnd([on(4, accepted)])?.rule).toBe('counted');
  });
  it('a refused answer waits for the readers, then ends by their verdict, with their reason in one sentence', () => {
    expect(readerEnd([on(4, own({}))])).toBeNull();
    expect(readerEnd([on(4, own({ verdict: 'unsure' }))])).toBeNull();
    // Never paired by the ledger within two days: nobody will read it, and it ends as not read, never as wrong.
    expect(readerEnd([on(4, own({ lost: true }))])?.rule).toBe('not-read');
    // One unread and one wrong: it may not end as wrong. Only a right one beats an unread one.
    expect(readerEnd([on(4, own({ lost: true }), own({ verdict: 'wrong', reason: 'x.' }))])?.rule).toBe('not-read');
    expect(readerEnd([on(4, own({ lost: true }), own({ verdict: 'right', reason: 'y.' }))])?.rule).toBe('reader-right');
    expect(readerEnd([on(4, own({ verdict: 'right', reason: 'He played for both. Source: a club page.' }))])).toEqual({ rule: 'reader-right', reason: 'He played for both.' });
    expect(readerEnd([on(4, own({ verdict: 'wrong', reason: 'He never played for that club.' }))])).toEqual({ rule: 'reader-wrong', reason: 'He never played for that club.' });
    // One right of two refusals on the square: the player was right.
    expect(readerEnd([on(4, own({ verdict: 'wrong', reason: 'x.' }), own({ verdict: 'right', reason: 'y.' }))])?.rule).toBe('reader-right');
  });
  it('nobody can say which man was meant: it ends as unclear, never as wrong; a right one still wins, an unread one comes first', () => {
    expect(readerEnd([on(4, own({ verdict: 'unclear', reason: 'Several men have this first name.' }))])).toEqual({ rule: 'reader-unclear', reason: UNCLEAR });
    expect(readerEnd([on(4, own({ verdict: 'unclear' }), own({ verdict: 'wrong', reason: 'x.' }))])?.rule).toBe('reader-unclear');
    expect(readerEnd([on(4, own({ verdict: 'unclear' }), own({ verdict: 'right', reason: 'y.' }))])?.rule).toBe('reader-right');
    expect(readerEnd([on(4, own({ verdict: 'unclear' }), own({ lost: true }))])?.rule).toBe('not-read');
    // One unclear and one not read yet: it waits.
    expect(readerEnd([on(4, own({ verdict: 'unclear' }), own({}))])).toBeNull();
    expect(closedSaid({ rule: 'reader-unclear', reason: UNCLEAR })).toMatch(/^Nobody can say which player: only a first name/);
  });
  it('already used ends by the match only when the name was read as that man exactly; otherwise it waits for the readers', () => {
    expect(readerEnd([on(4, own({ outcome: 'already_used', claimedBefore: true }))])?.rule).toBe('already-used');
    expect(readerEnd([on(4, own({ outcome: 'already_used', claimedBefore: true, exact: false }))])).toBeNull();
    expect(readerEnd([on(4, own({ outcome: 'already_used', claimedBefore: true, exact: false, verdict: 'wrong', reason: 'Placed already.' }))])?.rule).toBe('reader-wrong');
  });
  it('a report whose reporter or match is not known, or reporters that end differently: it waits', () => {
    expect(readerEnd([on(4, accepted), null])).toBeNull();
    expect(readerEnd([on(4, accepted), on(4)])).toBeNull();
    expect(readerEnd([])).toBeNull();
  });
  it('says what a player may read', () => {
    expect(closedSaid({ rule: 'reader-wrong', reason: 'He never played there' })).toBe('Read and wrong: He never played there. Closed by rule reader-wrong');
    expect(closedSaid({ rule: 'counted', reason: 'the answer was accepted on this square' })).toMatch(/^Your answer counted: /);
    expect(plainReason('  One.  Two.')).toBe('One.');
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

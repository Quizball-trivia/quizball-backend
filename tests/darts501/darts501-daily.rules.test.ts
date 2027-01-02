import { describe, expect, it } from 'vitest';
import { completion, giveUp, newState, publicState, say, type Day } from '../../src/modules/darts501-daily/darts501-daily.rules.js';
import { D501, rankScore } from '../../src/modules/darts501/darts501.rules.js';
import { darts501Calendar } from '../../src/modules/darts501-daily/darts501-daily.days.js';
import { category, coverage, directory, pad } from './fixture.js';

const day: Day = { category: category(), directory, coverage };
const throwAll = (texts: string[]) => texts.reduce((s, t) => say(s, day, t, null), newState({ locale: 'en' }));
const view = (s: ReturnType<typeof newState>, disclose = false) => publicState(s, '2026-11-01', day, 0, { ranked: true, disclose });

describe('solo run', () => {
  it('checks out with three darts and ranks above any run without one', () => {
    const s = throwAll(['Aro Bandel', 'Ceto Darrin', 'Quin Rask']);
    expect(s.r).toBe(0);
    expect(s.done).toBe(true);
    expect(s.end).toBe('checkout');
    expect(completion(s)).toEqual({ score: rankScore(true, 3, 0), stat: 3 });
  });

  it('free answers use no dart and are not stored as darts', () => {
    const s = throwAll(['Nobody Atall', 'Nobody Else', 'Wim Xell', 'Aro Bandel', 'Bandel']);
    expect(s.d).toHaveLength(1);
    expect(s.k).toBe(5);
    expect(s.last?.v).toBe('repeat');
  });

  it('ends after the last dart without a checkout', () => {
    const s = throwAll(Array.from({ length: D501.darts }, (_, k) => pad(k)));
    expect(s.done).toBe(true);
    expect(s.end).toBe('darts');
    expect(completion(s)).toEqual({ score: rankScore(false, 10, 491), stat: 10 });
  });

  it('a finished run refuses more answers, and giving up twice', () => {
    const s = giveUp(newState());
    expect(s.end).toBe('gaveUp');
    expect(() => say(s, day, 'Aro Bandel', null)).toThrow();
    expect(() => giveUp(s)).toThrow();
  });

  it('shared surname with two holders on the board returns free ambiguous + sorted choices, persists reason across reconnect, and keeps older ambiguous without choices', () => {
    const bothCat = { ...category(), entries: [...category().entries, { eid: 'p13', value: 25 }] };
    const bothDay: Day = { category: bothCat, directory, coverage: new Set([...coverage, 'p13']) };
    const s = say(newState({ locale: 'en' }), bothDay, 'Zorr', null);
    expect(s.d).toHaveLength(0);
    expect(s.last?.v).toBe('ambiguous');
    expect(s.last?.r).toBe('board_surname');
    // Reconnect (JSON round-trip of stored state) still shows the choices cleanly.
    const reconnected = JSON.parse(JSON.stringify(s));
    const shown = publicState(reconnected, '2026-11-01', bothDay, 0, { ranked: true, disclose: false });
    expect(shown.last?.choices).toEqual([
      { eid: 'p13', label: 'Bo Zorr', qualifier: null },
      { eid: 'p12', label: 'Yan Zorr', qualifier: null },
    ]);
    // Older/legacy ambiguous state written without `r` (e.g. from an older server or non-board_surname ambiguity) shows NO choices and does not error.
    const legacyState = JSON.parse(JSON.stringify({ ...s, last: { v: 'ambiguous', t: 'Zorr', e: null, x: null, b: 501, a: 501 } }));
    const legacyView = publicState(legacyState, '2026-11-01', bothDay, 0, { ranked: true, disclose: false });
    expect(legacyView.last?.verdict).toBe('ambiguous');
    expect(legacyView.last?.choices).toBeUndefined();
    // Non-board_surname ambiguous answer (0 holders of 'Zorr' on board, with p13 uncovered) has no `r` and emits NO choices.
    const noZorrDay: Day = { category: { ...category(), entries: category().entries.filter((e) => e.eid !== 'p12') }, directory, coverage: new Set([...coverage].filter((id) => id !== 'p13')) };
    const zeroAmb = say(newState({ locale: 'en' }), noZorrDay, 'Zorr', null);
    expect(zeroAmb.last?.v).toBe('ambiguous');
    expect(zeroAmb.last?.r).toBeUndefined();
    expect(publicState(zeroAmb, '2026-11-01', noZorrDay, 0, { ranked: true, disclose: false }).last?.choices).toBeUndefined();
    // Picking Yan Zorr scores him; typing bare "Zorr" again still asks "please choose" (never farms Bo Zorr).
    const afterPick = say(reconnected, bothDay, 'Yan Zorr', 'p12');
    expect(afterPick.d).toHaveLength(1);
    expect(afterPick.last?.v).toBe('score');
    expect(afterPick.last?.r).toBeUndefined();
    const again = say(afterPick, bothDay, 'Zorr', null);
    expect(again.d).toHaveLength(1);
    expect(again.last?.v).toBe('ambiguous');
    expect(again.last?.r).toBe('board_surname');
  });
});

describe('what a run shows', () => {
  it("today's end screen counts the finishes it missed; their names wait for the day to close", () => {
    // 501 − 180 − 141 − 100 − 20 = 60: Gian Holt (60) would have finished; then give up.
    const s = giveUp(throwAll(['Aro Bandel', 'Ceto Darrin', 'Emil Fosk', 'Ivo Jarrel']));
    expect(s.r).toBe(60);
    const today = view(s, false);
    expect(today.finishes).toEqual({ count: 1, shown: null });
    expect(JSON.stringify(today)).not.toContain('Gian Holt');
    expect(view(s, true).finishes).toEqual({ count: 1, shown: [{ name: 'Gian Holt', value: 60 }] });
  });
});

describe('calendar', () => {
  it('is open-ended: a seeded day after the first 96 is playable and ranked on its own date', () => {
    expect(darts501Calendar.LAST_DAY).toBe('9999-12-31');
    expect(darts501Calendar.dayNumber('2027-01-27')).toBe(96);
    const lateEvening = new Date('2027-03-01T02:59:00Z');
    expect(darts501Calendar.rankedDay(lateEvening)).toBe('2027-02-28');
    expect(darts501Calendar.rankedDay(new Date('2027-03-01T03:00:00Z'))).toBe('2027-03-01');
    expect(darts501Calendar.isPlayableDay('2027-02-28', lateEvening)).toBe(true);
    expect(darts501Calendar.isPlayableDay('2027-03-01', lateEvening)).toBe(false);
    expect(darts501Calendar.boardDay(lateEvening)).toBe('2027-02-28');
  });
});

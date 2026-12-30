import { describe, expect, it } from 'vitest';
import '../setup.js';
import type { Reading, Verdict } from '../../src/modules/harness/harness.days.judge.js';

const { decideDays: decide, isAbout, itemId, withAnswer } = await import('../../src/modules/harness/harness.days.judge.js');

const made = (day: string, keys: string[]): Reading['made'][number] =>
  ({ day, row: { day, number: 1, contentVersion: 1, content: {} }, items: keys.map((key) => ({ key, text: `Text of ${key}` })) });
const said = (day: string, i: number, over: Partial<Verdict> = {}): Verdict => ({ id: itemId(day, i), verdict: 'good', reasons: [], right: 50, doubt: '', why: '', ...over });
const AT = '2027-02-20T00:00:00.000Z';
const DAYS = [made('2027-03-01', ['a', 'b']), made('2027-03-02', ['c', 'd'])];
const decideDays = (days: Reading['made'], answer: Verdict[], tries: ReadonlyMap<string, number>, today: string | null = '2027-02-26') =>
  decide(withAnswer(days, answer, AT), new Map([...tries].map(([day, n]) => [day, { n, lately: true }])), today);
const fine = [said('2027-03-01', 0), said('2027-03-01', 1, { verdict: 'ok' }), said('2027-03-02', 0), said('2027-03-02', 1)];

describe('what the Day Judge said decides which days are stored', () => {
  it('stores days whose every puzzle is good or ok', () => {
    expect(decideDays(DAYS, fine, new Map())).toEqual({ store: withAnswer(DAYS, fine, AT), let: [], again: [] });
  });

  it('sends back the whole day of a weak puzzle, and keeps why', () => {
    const answer = [said('2027-03-01', 0), said('2027-03-01', 1, { verdict: 'weak', reasons: ['given_away'], why: 'Everybody sees it' }), ...fine.slice(2)];
    const { store, again } = decideDays(DAYS, answer, new Map());
    expect(store.map((s) => s.day)).toEqual(['2027-03-02']);
    expect(again).toEqual([{ day: '2027-03-01', key: 'b', text: 'Text of b', reasons: ['given_away'], doubt: '', why: 'Everybody sees it' }]);
  });

  it('sends back a day it has not read in full', () => {
    expect(decideDays(DAYS, fine.slice(0, 3), new Map())).toMatchObject({ store: [{ day: '2027-03-01' }], again: [{ key: 'd', doubt: 'not read' }] });
    expect(decideDays(DAYS, [], new Map()).store).toEqual([]);
  });

  it('lets one weak puzzle pass after three tries when players are three days away, never two and never an untrue one', () => {
    const weak = (i: number, over: Partial<Verdict> = {}) => said('2027-03-01', i, { verdict: 'weak', reasons: ['boring'], ...over });
    const day = [DAYS[0]!];
    const tries = (n: number) => new Map([['2027-03-01', n]]);
    expect(decideDays(day, [fine[0]!, weak(1)], tries(2)).store).toEqual([]);
    expect(decideDays(day, [fine[0]!, weak(1)], tries(3))).toMatchObject({ store: [{ day: '2027-03-01' }], let: [{ key: 'b' }], again: [] });
    expect(decideDays(day, [fine[0]!, weak(1)], tries(9), '2027-02-25').store).toEqual([]);
    // Made again though it is stored: the old day stays, so nothing is empty.
    expect(decideDays(day, [fine[0]!, weak(1)], tries(9), null).store).toEqual([]);
    expect(decideDays(day, [weak(0), weak(1)], tries(9)).store).toEqual([]);
    expect(decideDays(day, [fine[0]!, weak(1, { doubt: 'He never played there' })], tries(9)).store).toEqual([]);
    expect(decideDays(day, [fine[0]!, said('2027-03-01', 1, { doubt: 'He never played there' })], tries(9)).store).toEqual([]);
  });

  it('keeps the word on a puzzle that stayed from an earlier reading, whatever the new answer says of its place', () => {
    const before = said('2027-03-01', 0, { why: 'Said before' });
    const [day] = withAnswer([{ ...DAYS[0]!, items: [{ ...DAYS[0]!.items[0]!, said: before }, DAYS[0]!.items[1]!] }], [said('2027-03-01', 0, { verdict: 'weak' }), said('2027-03-01', 1)]);
    expect(day!.items.map((i) => i.said?.why)).toEqual(['Said before', '']);
    expect(decide([day!], new Map(), null).store).toHaveLength(1);
  });
});

describe('a Bad mark on a stored day', () => {
  it('is about the puzzle the person read, not another one that stands there now', () => {
    expect(isAbout('Moon Rovers and Crater FC', 'Moon Rovers + Crater FC | 3 count; best known: Vexor Dru')).toBe(true);
    expect(isAbout('Who played for Crater FC? (medium)', '[medium] Who played for Crater FC? | fit: Vexor | mines: Pell')).toBe(true);
    expect(isAbout('Moon Rovers and Dust City', 'Moon Rovers + Crater FC | 3 count; best known: Vexor Dru')).toBe(false);
  });
});

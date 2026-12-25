import { describe, expect, it } from 'vitest';
import { countdownMatch, fuzzyMatchesAnswer, matchesName, matchesUnseenName } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { footballerNamesOf, type FootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { ANSWER_CASES } from './answer-matching.cases.js';

describe('typed daily answers', () => {
  it.each(ANSWER_CASES)('"%s" for %j is %s: %s', (typed, accepted, right) => {
    expect(fuzzyMatchesAnswer(typed, accepted, { names: null })).toBe(right);
  });
});

const row = (pid: string, name: string, game: string, fame: number, aliases: string[] = []) => ({ pid, name, game, fame, aliases });
/** Invented footballers: a star, his namesakes and people one letter from him. */
const NAMES: FootballerNames = footballerNamesOf(buildUniverse('test', [
  row('star', 'Oleg Quellbrook', 'Quellbrook', 90, ['ოლეგ კველბრუკი']),
  row('known', 'Pim Quellbrock', 'Quellbrock', 45, ['პიმ კველბროკი', 'კველბროკი']),
  row('obscure', 'Jan Quelbrook', 'Quelbrook', 4),
  row('oleg2', 'Oleg Ferrant', 'Ferrant', 60),
  row('lone', 'Zorvan Dremmel', 'Dremmel', 80),
  row('nick', 'Quimbo Alvarde', 'Quimbo', 40),
  row('nick2', 'Quimbo Tressel', 'Tressel', 90),
  ...['Arlo', 'Bram', 'Cato'].map((last, i) => row(`mario${i}`, `Mario ${last}vik`, `${last}vik`, 50)),
  row('mario', 'Mario Tennvik', 'Tennvik', 40),
]));
const OLEG = ['Oleg Quellbrook', 'ოლეგ კველბრუკი'];
const judge = (typed: string, accepted: string[]) => fuzzyMatchesAnswer(typed, accepted, { names: NAMES });

describe('typed daily answers with every footballer’s name', () => {
  it.each<[string, string[], boolean, string]>([
    ['Quellbrook', OLEG, true, 'the surname'],
    ['Quellbroko', OLEG, true, 'a slip nobody is called by'],
    ['Quellbrock', OLEG, false, 'a slip that is a known footballer'],
    ['Pim Quellbrock', OLEG, false, 'the whole name of a known footballer'],
    ['კველბროკი', OLEG, false, 'a slip that is a known footballer, in Georgian'],
    ['Quelbrook', OLEG, true, 'a slip that is a footballer hardly anybody knows'],
    ['Jan Quelbrook', ['Jon Quellbrook'], false, 'the whole name of a footballer hardly anybody knows'],
    ['Oleg', OLEG, false, 'a first name two known footballers have'],
    ['Zorvan', ['Zorvan Dremmel'], true, 'a first name nobody else known has'],
    ['Zorvann', ['Zorvan Dremmel'], true, 'a slip in it'],
    ['Quimbo', ['Quimbo Alvarde'], true, 'the name he is known by, though a better known man has it as a first name'],
    ['Quimbo', ['Quimbo Tressel'], false, 'his first name, which another man is known by'],
    ['Mario', ['Mario Tennvik', 'Mario'], true, 'a common first name the content lists'],
    ['მარიო', ['Mario Tennvik', 'Mario'], true, 'the same in Georgian letters'],
    ['Mario', ['Mario Tennvik'], false, 'the same first name, not listed'],
    ['Oleg', [...OLEG, 'Oleg'], true, 'a listed first name few others have'],
    ['Mario', ['Mario', 'Mario Tennvik'], true, 'the one word the answer is shown by'],
    ['Oleg', ['Oleg Unknownson', 'Oleg'], true, 'a listed name of a man not among the footballers'],
    ['Quellbrock', ['Taro Quellbruck'], false, 'a known footballer for a man not among them'],
  ])('"%s" for %j is %s: %s', (typed, accepted, right) => {
    expect(judge(typed, accepted)).toBe(right);
  });

  it('Card Detective reads Georgian letters as Latin ones and forgives no more than the others', () => {
    expect(matchesName('კუელბრუკ', ['Oleg Quellbrook'], NAMES)).toBe(true); // Just how it sounds.
    expect(matchesName('დრემელ', ['Zorvan Dremmel'], NAMES)).toBe(true);
    expect(matchesName('Dremel', ['Zorvan Dremmel'], NAMES)).toBe(true);
    expect(matchesName('mmel', ['Zorvan Dremmel'], NAMES)).toBe(false);
    expect(matchesName('Dramel', ['Zorvan Dremmel'], NAMES)).toBe(true);
    expect(matchesName('Drumal', ['Zorvan Dremmel'], NAMES)).toBe(false);
  });

  it('Countdown still takes any whole word of an entry', () => {
    const groups = [{ id: 'a', acceptedAnswers: ['Oleg Quellbrook'] }, { id: 'b', acceptedAnswers: ['Pim Tarvin'] }];
    expect(countdownMatch('oleg', groups, [])).toBe('a');
  });
});

describe('a nickname the open clues already say', () => {
  const names = ['Pavo Zelko', 'Zelko', 'The Heron', 'El Heron', 'Heronn', 'ჰერონ', 'Night King', 'ZEL', 'P9'];
  const right = (typed: string, ...clues: string[]) => matchesUnseenName(typed, names, 'Pavo Zelko', clues, { names: null });

  it.each(['Heron', 'the heron', 'El Heron', 'Heronn', 'ჰერონ'])('"%s" is no answer any more', (typed) => {
    expect(right(typed, 'I was born near a lake.')).toBe(true);
    expect(right(typed, 'I was born near a lake.', 'They called me "El Heron" at home.')).toBe(false);
  });
  it('counts when only one of its words is there', () => {
    expect(right('Night King', 'A king gave me the cup one night.')).toBe(true);
  });
  it('never takes his own name, whole or in part, or another nickname', () => {
    const clues = ['Zelko is what my shirt says; Pavo Zelko is my name, El Heron they call me.'];
    expect(['Pavo Zelko', 'zelko', 'zelkoo', 'Night King'].map((typed) => right(typed, ...clues))).toEqual([true, true, true, true]);
  });
  it('reads a short one as it is written: a code is not a small word', () => {
    expect(right('ZEL', 'Ich kam zel aus dem Tal.')).toBe(true);
    expect(right('zel', 'Ich kam zel aus dem Tal.')).toBe(true);
    expect(right('p9', 'I am the original P9.')).toBe(false);
    expect(right('P9', 'I am the original P9.')).toBe(false);
  });
  it('knows a short one with its article, however it is typed', () => {
    const owl = (typed: string, clue: string) => matchesUnseenName(typed, ['Pavo Zelko', 'The Owl', 'Owl'], 'Pavo Zelko', [clue], { names: null });
    expect(['The Owl', 'the owl', 'Owl', 'owl'].map((typed) => owl(typed, 'Fans called me The Owl.'))).toEqual([false, false, false, false]);
    expect(owl('The Owl', 'An owl sat on the bar.')).toBe(true);
  });
  it('knows one with a Georgian ending, and no longer word that only starts like it', () => {
    expect(right('ჰერონ', 'გულშემატკივრები ჰერონს მეძახდნენ.')).toBe(false);
    expect(right('Heron', 'გულშემატკივრები ჰერონს მეძახდნენ.')).toBe(false);
    expect(right('ჰერონ', 'ჰერონიმუსის ქუჩაზე დავიბადე.')).toBe(true);
    expect(right('Heron', 'ჰერონიმუსის ქუჩაზე დავიბადე. გულშემატკივრები ჰერონს მეძახდნენ.')).toBe(false);
  });
  it('is no nickname when it is his own name one letter off', () => {
    expect(matchesUnseenName('zelka', ['Pavo Zelko', 'Zelka'], 'Pavo Zelko', ['I am a Zelka fan.'], { names: null })).toBe(true);
  });
});

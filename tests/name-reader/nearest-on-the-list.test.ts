import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { readDart } from '../../src/modules/darts501/darts501.rules.js';
import { readCountdown } from '../../src/modules/daily-challenges/verified/countdown.read.js';
import { currentFootballerNames, footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { mistyped } from '../../src/modules/name-reader/mistyped.js';
import { nameList, nearestListed, readName } from '../../src/modules/name-reader/name-reader.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, judge, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented footballers and clubs only: the repository is public.
const MEN: Array<[string, number]> = [
  ['Tomas Zoborslav', 80], ['Ruben Quarnival', 70], ['Ivo Delpranto', 60], ['Cal Brennovik', 50],
  // Not on the list.
  ['Ugo Quarnivel', 30], ['Pim Delprento', 4], ['Jan Zobor', 75], ['Ole Vastergard', 60], ['Nils Quarnimar', 45],
];
const person = ([name, fame]: [string, number], i: number): TenableEntity => ({ eid: `p${i}`, name, known: name.split(' ')[1]!, fame, aliases: [], qualifier: null });
const people = MEN.map(person);
const club = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name, fame, aliases, qualifier: null });
const clubs = buildDirectory('club', 'rel', [club('ma', 'Marvenalia', 80), club('do', 'Dostrova Zork', 60), club('ho', 'TSK Hoffelheim', 60, ['Republic of Hoffelheim']), club('no', 'Nortingam Forest', 50), club('to', 'Tortenham Spur', 60)]);

// Two clubs of one town.
const more = buildDirectory('club', 'rel2', [club('mc', 'Vellmorchest City', 80), club('mu', 'Vellmorchest Union', 85), club('do', 'Dostrova Zork', 60), club('ho', 'TSK Hoffelheim', 60)]);

describe('the nearest name on a question\'s own list', () => {
  const before = config.NAME_NEAREST_LISTED;
  beforeEach(() => {
    config.NAME_NEAREST_LISTED = 'on';
    installFootballerNames(footballerNamesOf(buildUniverse('rel', people.map((p) => ({ pid: p.eid, name: p.name, game: p.known, fame: p.fame, aliases: [] })))));
    installTeamNames('club', teamNamesOf(clubs)[0]!);
  });
  afterEach(() => { config.NAME_NEAREST_LISTED = before; installFootballerNames(null); installTeamNames('club', null); });
  const directory = buildDirectory('player', 'rel', people);
  const LIST = ['p0', 'p1', 'p2', 'p3'];
  const top = (text: string) => { const said = judge(directory, LIST, new Set(), text); return said.kind === 'right' ? said.eid : said.kind; };

  it('counts neighbouring keys, letters that sound alike, doubled and swapped letters as small mistakes', () => {
    expect(mistyped('brennovik', 'brennovik', 2)).toBe(0);
    expect(mistyped('brenovik', 'brennovik', 2)).toBeCloseTo(0.3);
    expect(mistyped('brennovic', 'brennovik', 2)).toBeCloseTo(0.5);
    expect(mistyped('brennivik', 'brennovik', 2)).toBeCloseTo(0.6);
    expect(mistyped('brennvoik', 'brennovik', 2)).toBeCloseTo(0.6);
    expect(mistyped('brennavik', 'brennovik', 2)).toBe(1);
    expect(mistyped('vastergard', 'brennovik', 3)).toBe(Infinity);
  });
  it('takes what is clearly nearest to one of them, and the start of his name', () => {
    expect(top('zovorslaw')).toBe('p0');
    expect(top('soboslaf')).toBe('p0');
    expect(top('Brenno')).toBe('p3');
    expect(top('zoborsl')).toBe('p0');
    // Begun like another known man's name too: nobody is meant yet.
    expect(top('Quarni')).not.toBe('p1');
  });
  it('nobody when the names of the text\'s script are not held, or it mixes scripts: then nobody else can be ruled out', () => {
    const men = nameList(people.slice(0, 4).map((p) => ({ names: [p.name], pid: p.eid })), { people: true });
    expect(nearestListed(men, 'Brennivok', currentFootballerNames())).toBe(3);
    expect(nearestListed(men, 'Brеnnivok', currentFootballerNames())).toBeNull();
    const list = nameList([['Бренновик'], ['Зоборслав'], ['Делпранто']].map((names) => ({ names })), { people: true });
    expect(readName(list, 'Брнеавек', null, { whole: true }).kind).toBe('unknown');
    expect(nearestListed(list, 'Бреннов', currentFootballerNames())).toBeNull();
  });
  it('never somebody else people have heard of, by his name or nearer to it', () => {
    expect(top('Quarnivel')).not.toBe('p1');
    expect(top('Zobor')).not.toBe('p0');
    expect(top('Vastergart')).not.toMatch(/^p[0-3]$/);
    // Hardly anybody knows the one who is called exactly so.
    expect(top('Delprento')).toBe('p2');
    // His whole name is his.
    expect(top('Pim Delprento')).not.toBe('p2');
  });
  it('a known man\'s name just as typed stays his, in other letters too', () => {
    // Written alike in Georgian, known by his alias there: only the directory of the game knows that.
    const two = buildDirectory('player', 'rel4', [...people, { eid: 'out', name: 'Udo Zvobosliv', known: 'Zvobosliv', fame: 40, aliases: ['ზვობოსლივი'], qualifier: null },
      { eid: 'in', name: 'Cal Zvoboslav', known: 'Zvoboslav', fame: 50, aliases: ['ზვობოსლავი'], qualifier: null }]);
    const said = judge(two, ['in', 'p1', 'p2', 'p3'], new Set(), 'ზვობოსლივი');
    expect(said).toMatchObject({ kind: 'wrong', eid: 'out' });
    const board = { directory: two, coverage: new Set([...people.map((p) => p.eid), 'in', 'out']), entries: new Map([['in', 40], ['p1', 30], ['p2', 20], ['p3', 10]]), solo: true as const };
    expect(readDart(board, new Set(), 501, 'ზვობოსლივი', null)).toMatchObject({ verdict: 'miss', eid: 'out' });
  });
  it('nobody for a far text, on a list of two, or switched off', () => {
    expect(top('Zanzibar')).not.toMatch(/^p[0-3]$/);
    const two = nameList(people.slice(0, 2).map((p) => ({ names: [p.name] })), { people: true });
    expect(readName(two, 'zoborsl', null, { whole: true }).kind).toBe('unknown');
    config.NAME_NEAREST_LISTED = 'off';
    expect(top('zoborsl')).not.toBe('p0');
  });
  it('of a list of clubs: a whole name or one word of it, never another club\'s', () => {
    const on = (list: string[], text: string) => { const said = judge(clubs, list, new Set(), text); return said.kind === 'right' ? said.eid : said.kind; };
    expect(on(['ma', 'do', 'ho'], 'hofeleim')).toBe('ho');
    expect(on(['ma', 'do', 'ho'], 'Marvena')).toBe('ma');
    expect(on(['ma', 'do', 'ho'], 'Republica')).not.toBe('ho');
    expect(on(['ma', 'do', 'to'], 'Nortingam')).not.toBe('to');
    installTeamNames('club', teamNamesOf(more)[0]!);
    const two = (text: string) => { const said = judge(more, ['mc', 'do', 'ho'], new Set(), text); return said.kind === 'right' ? said.eid : said.kind; };
    for (const text of ['Vellmorc', 'Vellmorchst', 'Velmorchest']) expect(two(text), text).not.toBe('mc');
    expect(two('Vellmorchst City')).toBe('mc');
    expect(two('Dostrova Zo')).toBe('do');
  });
  it('among the right answers of Played for Both', () => {
    const universe = buildUniverse('rel', people.map((p) => ({ pid: p.eid, name: p.name, game: p.known, fame: p.fame, aliases: [] })));
    expect(universe.pickAmong('Brenno', LIST)).toBe('p3');
    expect(universe.pickAmong('Vastergart', LIST)).toBeNull();
  });
  it('in Countdown only for a text the player sent himself', () => {
    const groups = people.slice(0, 4).map((p) => ({ id: p.eid, acceptedAnswers: [p.name, p.known] }));
    expect(readCountdown('zpbpeslav', groups, [])).toBeNull();
    expect(readCountdown('zpbpeslav', groups, [], undefined, true)).toBe('p0');
    expect(readCountdown('zpbpeslav', groups, ['p0'], undefined, true)).toBeNull();
  });
});

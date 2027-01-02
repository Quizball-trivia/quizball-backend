import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { buildDirectory, withArabic, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { NAMES } from '../footballers/names-fixture.js';

// Invented footballers only: the repository is public.
const before = config.NAME_NEAREST_LISTED;
beforeEach(() => { config.NAME_NEAREST_LISTED = 'on'; });
afterEach(() => { config.NAME_NEAREST_LISTED = before; });

describe('a name of a question\'s own list that was sent before it was finished', () => {
  const listOf = (...names: string[]) => nameList(names.map((name) => ({ names: [name] })));
  const read = (names: string[], text: string) => { const r = readName(listOf(...names), text, NAMES); return r.kind === 'one' ? r.index : null; };

  it('is the one of the list who goes on like that', () => {
    expect(read(['Tomas Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Tomas Var')).toBe(0);
    expect(read(['Tomas Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Ezio Galt')).toBe(1);
  });
  it('is nobody when two of the list go on like that, when somebody better known does, on a tiny list, or switched off', () => {
    expect(read(['Judo Kellerman', 'Judo Kelvar', 'Taro Velmar'], 'Judo Kel')).toBeNull();
    expect(read(['Ezio Gautero', 'Tomas Varnik', 'Taro Velmar'], 'Ezio Gau')).toBeNull();
    expect(read(['Tomas Varnik', 'Ezio Galtero'], 'Tomas Var')).toBeNull();
    config.NAME_NEAREST_LISTED = 'off';
    expect(read(['Tomas Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Tomas Var')).toBeNull();
  });
  it('is nobody while no letter of the surname is typed, and nobody when a well-known footballer off the list begins the same', () => {
    expect(read(['Teo Arlan Moss', 'Ezio Galtero', 'Taro Velmar'], 'Teo Arl')).toBeNull();
    expect(read(['Tomas Arlan Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Tomas Arl')).toBeNull();
    // Jobo Kellerman is less known, and still somebody.
    const names = footballerNamesOf(buildUniverse('r', [['a', 'Bruno Fernoldes', 95], ['b', 'Bruno Ferrinca', 45], ['c', 'Ezio Galtero', 50], ['d', 'Taro Velmar', 20]].map(([pid, name, fame]) => ({ pid: pid as string, name: name as string, game: (name as string).split(' ')[1]!, fame: fame as number, aliases: [] }))));
    const list = nameList(['Bruno Fernoldes', 'Ezio Galtero', 'Taro Velmar'].map((name) => ({ names: [name] })));
    expect(readName(list, 'Bruno Fer', names).kind).not.toBe('one');
    expect(readName(list, 'Bruno Fern', names)).toMatchObject({ kind: 'one', index: 0 });
  });
  it('is not guessed in Georgian, where not every first name is known', () => {
    const names = footballerNamesOf(buildUniverse('r', [{ pid: 'a', name: 'Tomas Varnik', game: 'Varnik', fame: 70, aliases: ['ტომას ვარნიკი'] }, { pid: 'b', name: 'Tomas Varnelo', game: 'Varnelo', fame: 90, aliases: [] }]));
    const list = nameList([['Tomas Varnik', 'ტომას ვარნიკი'], ['Ezio Galtero'], ['Taro Velmar']].map((all) => ({ names: [all[0]!], aliases: all.slice(1) })));
    expect(readName(list, 'ტომას ვარნ', names).kind).not.toBe('one');
  });
  it('is nobody when the words before are not his', () => {
    expect(read(['Tomas Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Zevo Varn')).toBeNull();
  });
});

describe('a far slip on a question\'s own list', () => {
  const P = (pid: string, name: string, fame: number) => ({ pid, name, game: name.split(' ')[1]!, fame, aliases: [] });
  const list = nameList(['Rufo Zandericko', 'Ezio Galtero', 'Taro Velmar'].map((name) => ({ names: [name] })));
  const read = (text: string, ...others: Array<ReturnType<typeof P>>) => readName(list, text, footballerNamesOf(buildUniverse('r', [P('z', 'Rufo Zandericko', 55), P('g', 'Ezio Galtero', 50), P('v', 'Taro Velmar', 20), ...others])));
  it('is his when only a less known footballer is as near', () => {
    expect(read('Zenderucho')).toMatchObject({ kind: 'one', index: 0 });
    expect(read('Zenderucho', P('o', 'Ivo Zandruchto', 45))).toMatchObject({ kind: 'one', index: 0 });
  });
  it('is not his when it is far from his name and only near a way he is misspelt', () => {
    const people = footballerNamesOf(buildUniverse('r', [P('z', 'Rufo Bilanopa', 35), P('g', 'Ezio Galtero', 50), P('v', 'Taro Velmar', 20), P('o', 'Ivo Tellanopa', 19)]));
    const names = { ...people, spelled: () => [], spellingsOf: (pid: string) => (pid === 'z' ? ['Billanopa'] : []) };
    const on = nameList(['Rufo Bilanopa', 'Ezio Galtero', 'Taro Velmar'].map((name) => ({ names: [name] })));
    expect(readName(on, 'Bellanuepa', names).kind).not.toBe('one');
    expect(readName(on, 'Billanoqa', names)).toMatchObject({ kind: 'one', index: 0 });
  });
  it('is nobody when somebody everybody knows is as near, however well known he is himself', () => {
    expect(read('Zenderucho', P('o', 'Ivo Zandruchto', 100)).kind).not.toBe('one');
    expect(read('Zenderucho', P('o', 'Ivo Zandruchto', 55)).kind).not.toBe('one');
  });
});

describe('Darts 501: the only name a footballer of the category has, in another script', () => {
  const row = (eid: string, name: string, known: string, fame: number): TenableEntity => ({ eid, name, known, fame, aliases: [], qualifier: null });
  const latin = buildDirectory('player', 'rel', [row('a', 'Aro Lemandro', 'Aro Lemandro', 50), row('b', 'Lemandro', 'Lemandro', 5), row('c', 'Kai Morrow', 'Morrow', 40)]);
  const directory = withArabic(latin, buildDirectory('player', 'rel', [row('a', 'ارو ليماندرو', 'ارو ليماندرو', 50), row('b', 'ليماندرو', 'ليماندرو', 5), row('c', 'كاي مورو', 'مورو', 40)], 'arabic'));
  const board = (...eids: string[]): Board => ({ directory, coverage: new Set(['a', 'b', 'c']), entries: new Map(eids.map((eid) => [eid, 30])) });
  it('is him, also when a better known one off the category ends with it', () => {
    expect(readDart(board('b'), new Set(), 501, 'ليماندرو', null)).toMatchObject({ free: false, verdict: 'score', eid: 'b' });
  });
  it('stays the better known one without him', () => {
    expect(readDart(board('c'), new Set(), 501, 'ليماندرو', null)).toMatchObject({ verdict: 'miss', eid: 'a' });
  });
});

describe('two slips in a surname, as near to a man of the list as to one who is not on it', () => {
  // "Aranbt" is two slips from "Amranbat" and two from "Taaranbt".
  const people = (other: number) => footballerNamesOf(buildUniverse('r', [['a', 'Sofo Amranbat', 30], ['b', 'Ado Taaranbt', other], ['c', 'Ezio Galtero', 50], ['d', 'Taro Velmar', 20]]
    .map(([pid, name, fame]) => ({ pid: pid as string, name: name as string, game: (name as string).split(' ')[1]!, fame: fame as number, aliases: [] }))));
  const list = nameList(['Sofo Amranbat', 'Ezio Galtero', 'Taro Velmar'].map((name) => ({ names: [name] })));
  const read = (text: string, other: number) => readName(list, text, people(other));

  it('is nobody when the other is known too, though it is his first letter that is missing', () => {
    expect(read('Aranbt', 20).kind).toBe('other');
  });
  it('is his when the other is hardly known, and with one slip', () => {
    expect(read('Aranbt', 8)).toMatchObject({ kind: 'one', index: 0 });
    expect(read('Amranbt', 20)).toMatchObject({ kind: 'one', index: 0 });
  });
});

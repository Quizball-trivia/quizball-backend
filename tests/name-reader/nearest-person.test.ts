import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { buildDirectory, withArabic, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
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
    expect(read(['Ezio Gautero', 'Tomas Varnik', 'Taro Velmar'], 'Ezio Ga')).toBeNull();
    expect(read(['Tomas Varnik', 'Ezio Galtero'], 'Tomas Var')).toBeNull();
    config.NAME_NEAREST_LISTED = 'off';
    expect(read(['Tomas Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Tomas Var')).toBeNull();
  });
  it('is nobody when the words before are not his', () => {
    expect(read(['Tomas Varnik', 'Ezio Galtero', 'Taro Velmar'], 'Zevo Varn')).toBeNull();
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

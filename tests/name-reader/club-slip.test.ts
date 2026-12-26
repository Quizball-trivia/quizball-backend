import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented clubs only: the repository is public.
const club = (eid: string, name: string, aliases: string[] = []): TenableEntity => ({ eid, name, known: name, fame: 50, aliases, qualifier: null });
const all = buildDirectory('club', 'rel', [club('ma', 'Marvenal', ['The Quills']), club('mo', 'Marvenol'), club('do', 'Dostrova'), club('qu', 'Quellhaven FC', ['Quellhavon'])]);
const list = nameList(['Marvenal', 'Dostrova', 'Quellhaven'].map((name) => ({ names: [name] })));
const read = (text: string, typing = false) => { const r = readName(list, text, null, { typing }); return r.kind === 'one' ? r.index : null; };

describe('a slip of a club', () => {
  beforeEach(() => installTeamNames('club', teamNamesOf(all)[0]!));
  afterEach(() => installTeamNames('club', null));

  it('is never another real club, however near its name is', () => {
    expect(read('Marvenol')).toBeNull();
    expect(read('FC Marvenol')).toBeNull();
    expect(read('Marvenol', true)).toBeNull();
    installTeamNames('club', null);
    expect(read('Marvenol')).toBe(0);
  });
  it('is still that club when nobody is called so, and its own other name always is', () => {
    expect(read('Marvenla')).toBe(0);
    expect(read('Dostorva')).toBe(1);
    expect(read('Quellhavon')).toBe(2);
  });
});

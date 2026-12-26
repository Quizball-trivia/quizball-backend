import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCountdown } from '../../src/modules/daily-challenges/verified/countdown.read.js';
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
  it('says nothing against an answer the directory does not know: it may be that team in another spelling', () => {
    const spelled = nameList(['Marvenul', 'Dostrova', 'Quellhaven'].map((name) => ({ names: [name] })));
    const r = readName(spelled, 'Marvenol', null);
    expect(r.kind === 'one' ? r.index : null).toBe(0);
  });
  it('is not tried again with "Man" written out in Countdown', () => {
    const mans = buildDirectory('club', 'rel', [club('a', 'Man Varnal'), club('b', 'Man Varnol'), club('c', 'Manchester Varnil')]);
    installTeamNames('club', teamNamesOf(mans)[0]!);
    const groups = [{ id: 'b', acceptedAnswers: ['Man Varnol'] }, { id: 'c', acceptedAnswers: ['Manchester Varnil'] }] as unknown as Parameters<typeof readCountdown>[1];
    expect(readCountdown('Man Varnal', groups, ['b'], null)).toBeNull();
    expect(readCountdown('Man Varnil', groups.slice(1), [], null)).toBe('c');
  });
  it('is that club when its own alias is also what is left of another name without "FC"', () => {
    const shared = buildDirectory('club', 'rel', [club('ma', 'Marvenal', ['Marvenol']), club('mo', 'Marvenol FC'), club('do', 'Dostrova'), club('qu', 'Quellhaven')]);
    installTeamNames('club', teamNamesOf(shared)[0]!);
    const r = readName(nameList(['Marvenal', 'Dostrova', 'Quellhaven'].map((name) => ({ names: [name] }))), 'Marvenol', null);
    expect(r.kind === 'one' ? r.index : null).toBe(0);
  });
});

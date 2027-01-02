import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, judge, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented clubs only: the repository is public.
const club = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name, fame, aliases, qualifier: null });
const clubs = buildDirectory('club', 'rel', [
  club('ma', 'Marvenalia', 80), club('do', 'Dostrova', 60), club('qu', 'Quellhaven FC', 60), club('tr', 'Trobizonpark', 70),
  club('mi', 'Marvenilla', 50), club('sm', 'Trobizandarp', 5), club('br', 'Brundaveld', 90),
]);
const list = nameList(['Marvenalia', 'Dostrova', 'Quellhaven', 'Trobizonpark'].map((name) => ({ names: [name] })));
const read = (text: string) => { const r = readName(list, text, null); return r.kind === 'one' ? r.index : null; };

describe('the one club of a question a badly misspelt name is nearest to', () => {
  const before = config.NAME_NEAREST_LISTED;
  beforeEach(() => { config.NAME_NEAREST_LISTED = 'on'; installTeamNames('club', teamNamesOf(clubs)[0]!); });
  afterEach(() => { config.NAME_NEAREST_LISTED = before; installTeamNames('club', null); });

  it('is that club', () => {
    expect(read('Trbizompork')).toBe(3);
    expect(read('Dostorvaa')).toBe(1);
  });
  it('is nobody when switched off, and a slip the reader forgave before still counts', () => {
    config.NAME_NEAREST_LISTED = 'off';
    expect(read('Trbizompork')).toBeNull();
    expect(read('Dostorva')).toBe(1);
  });
  it('is never another club, spelt right or nearer to it', () => {
    expect(read('Marvenilla')).toBeNull();
    expect(read('Trbizandarp')).toBeNull();
    expect(read('Brundavedl')).toBeNull();
  });
  it('is not hidden by a little-known club as far off, and is not guessed from a short text or a country', () => {
    expect(read('Trobizonparp')).toBe(3);
    expect(read('Dos')).toBeNull();
    expect(read('Norway')).toBeNull();
  });
  it('is not meant by a name with a word of another team in it', () => {
    expect(read('Dostrovva Women')).toBeNull();
    expect(read('Brunda Dostorvaa')).toBeNull();
    const south = nameList(['South Vellmoria', 'Marvenalia', 'Dostrova'].map((name) => ({ names: [name] })));
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'rel2', [club('so', 'South Vellmoria', 80), club('ma', 'Marvenalia', 80), club('do', 'Dostrova', 60)]))[0]!);
    const said = (text: string) => { const r = readName(south, text, null); return r.kind === 'one' ? r.index : null; };
    expect(said('North Vellmoria')).toBeNull();
    expect(said('Souht Velmorria')).toBe(0);
  });
  it('is not meant by its second team, nor by a name whose other word is another', () => {
    const teams = [club('rb', 'RB Leipvenna', 70), club('ca', 'CA Plata Verde', 70), club('ud', 'Marvenal United', 80), club('do', 'Dostrova', 60)];
    const directory = buildDirectory('club', 'rel3', teams);
    installTeamNames('club', teamNamesOf(directory)[0]!);
    const list3 = nameList(teams.map(({ name }) => ({ names: [name] })));
    const said = (text: string) => { const r = readName(list3, text, null); return r.kind === 'one' ? r.index : null; };
    const top = (text: string) => judge(directory, teams.map(({ eid }) => eid), new Set(), text).kind;
    for (const text of ['RB Leipvenna B', 'CA Plata Verde C', 'Marvenal Union', 'Marvenalunion', 'Dostrova B', 'Dostrova II', 'Dostrova Women', 'Dostrova Femenino', 'Женщины Dostrova']) {
      expect(said(text), text).toBeNull();
      expect(top(text), text).not.toBe('right');
    }
    expect(said('RB Leipvena')).toBe(0);
    expect(said('Marvenal Unitet')).toBe(2);
    expect(top('Dostrova')).toBe('right');
  });
  it('is meant by its initial, and a listed second or women\'s team by its own name', () => {
    const teams = [club('bv', 'Brissen Vennich', 80, ['Vennich']), club('cp', 'Crovel Pallast', 60, ['Pallast']), club('w2', 'Marlem II', 50), club('dw', 'Dostrova Women', 40), club('do', 'Quellhaven', 60)];
    const directory = buildDirectory('club', 'rel5', teams);
    installTeamNames('club', teamNamesOf(directory)[0]!);
    const list5 = nameList(teams.map(({ name, aliases }) => ({ names: [name], aliases })));
    const said = (text: string) => { const r = readName(list5, text, null); return r.kind === 'one' ? r.index : null; };
    const both = (text: string) => { const on = said(text); config.NAME_NEAREST_LISTED = 'off'; const off = said(text); config.NAME_NEAREST_LISTED = 'on'; return [off, on]; };
    for (const [text, index] of [['B. Vennich', 0], ['B Vennich', 0], ['C. Pallast', 1], ['Marlem II', 2], ['Dostrova Women', 3]] as const) expect(both(text), text).toEqual([index, index]);
    expect(said('Malrem II')).toBe(2);
    expect(said('Dosrtova Women')).toBe(3);
    expect(said('Marlem B')).toBeNull();
    const top = (text: string) => judge(directory, teams.map(({ eid }) => eid), new Set(), text).kind;
    for (const text of ['B. Vennich', 'C. Pallast', 'Marlem II', 'Dostrova Women']) { const on = top(text); config.NAME_NEAREST_LISTED = 'off'; expect(top(text), text).toBe(on); config.NAME_NEAREST_LISTED = 'on'; }
    for (const text of ['Marlem II', 'Dostrova Women']) expect(top(text), text).toBe('right');
  });
  it('is not meant when a later word opens with another letter', () => {
    const teams = [club('bm', 'Bravern Mulnich', 90), club('do', 'Dostrova', 60), club('qu', 'Quellhaven', 60)];
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'rel6', teams))[0]!);
    const list6 = nameList(teams.map(({ name }) => ({ names: [name] })));
    expect(readName(list6, 'Bravern Zulrich', null).kind).toBe('unknown');
    expect(readName(list6, 'Bravenr Mulinch', null)).toMatchObject({ kind: 'one', index: 0 });
  });
  it('sees a nearer club that is known with its article', () => {
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'rel4', [club('dv', 'Dalvinia', 70), club('ld', 'Rovers Norte', 80, ['La Dalvia']), club('do', 'Dostrova', 60), club('qu', 'Quellhaven', 60)]))[0]!);
    const r = readName(nameList(['Dalvinia', 'Dostrova', 'Quellhaven'].map((name) => ({ names: [name] }))), 'La Dalviaa', null);
    expect(r.kind).not.toBe('one');
  });
  it('is a country too, also when its name in one more language is as near', () => {
    installTeamNames('nation', teamNamesOf(buildDirectory('nation', 'rel', [['it', 'Italia'], ['br', 'Brasil'], ['ar', 'Argentina']].map(([eid, name]) => ({ eid: eid!, name: name!, known: name!, fame: 80, aliases: [], qualifier: null }))))[0]!);
    const nations = nameList(['Italia', 'Brasil', 'Argentina'].map((name) => ({ names: [name] })));
    const r = readName(nations, 'Italiiya', null);
    installTeamNames('nation', null);
    expect(r).toMatchObject({ kind: 'one', index: 0 });
  });
  it('is read in Top 10 too, and never for a place that is found already', () => {
    const slots = ['ma', 'do', 'qu', 'tr'];
    expect(judge(clubs, slots, new Set(), 'Trbizompork')).toEqual({ kind: 'right', slot: 3, eid: 'tr' });
    expect(judge(clubs, slots, new Set([3]), 'Trbizompork').kind).not.toBe('right');
    expect(judge(clubs, slots, new Set(), 'Trbizandarp').kind).not.toBe('right');
  });
});

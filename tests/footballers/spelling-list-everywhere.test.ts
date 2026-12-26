import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, judge, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented people only: the repository is public.
const ROWS: UniversePlayer[] = [
  { pid: 'orl', name: 'Tarin Orlenqvist', game: 'Orlenqvist', fame: 80, aliases: [] },
  { pid: 'dov', name: 'Pim Dovarel', game: 'Dovarel', fame: 70, aliases: [] },
  { pid: 'sho', name: 'Ivo Shorlen', game: 'Shorlen', fame: 60, aliases: [] },
];
const universe = buildUniverse('rel', ROWS);
const people = (kind: 'player' | 'manager', rows: Array<[string, string, number]>) =>
  buildDirectory(kind, 'rel', rows.map(([eid, name, fame]): TenableEntity => ({ eid, name, known: name.split(' ')[1]!, fame, aliases: [], qualifier: null })));
const listed = (spellings: Array<{ pid: string; spellings: string[] }>) => installFootballerNames(footballerNamesOf(universe, null, { spellings: spellingsOf('v1', spellings) }));

describe('the spelling list reaches every typing game', () => {
  beforeEach(() => listed([{ pid: 'orl', spellings: ['urlenkfist'] }]));
  afterEach(() => installFootballerNames(null));

  it('Played for Both takes a listed spelling, and only of a man on the list', () => {
    expect(universe.pickAmong('urlenkfist', ['orl', 'dov'])).toBe('orl');
    expect(universe.pickAmong('urlenkfist', ['dov', 'sho'])).toBeNull();
    installFootballerNames(null);
    expect(universe.pickAmong('urlenkfist', ['orl', 'dov'])).toBeNull();
  });

  it('a new version of the list is read without building the names again', () => {
    expect(universe.pickAmong('tuffarello', ['orl', 'dov'])).toBeNull();
    listed([{ pid: 'dov', spellings: ['tuffarello'] }]);
    expect(universe.pickAmong('tuffarello', ['orl', 'dov'])).toBe('dov');
    expect(universe.pickAmong('urlenkfist', ['orl', 'dov'])).toBeNull();
  });

  it('Darts reads one man\'s listed spelling as him, in the category or not, and nobody when two men have it', () => {
    const directory = people('player', [['orl', 'Tarin Orlenqvist', 80], ['dov', 'Pim Dovarel', 70], ['sho', 'Ivo Shorlen', 60]]);
    const board = (eid: string): Board => ({ directory, coverage: new Set(['orl', 'dov', 'sho']), entries: entriesOf({ entries: [{ eid, value: 20 }] }) });
    const read = (b: Board, text: string) => readDart(b, new Set(), 501, text, null);
    expect(read(board('orl'), 'urlenkfist')).toMatchObject({ free: false, eid: 'orl', value: 20 });
    expect(read(board('dov'), 'urlenkfist')).toMatchObject({ free: false, verdict: 'miss', eid: 'orl' });
    listed([{ pid: 'orl', spellings: ['urlenkfist'] }, { pid: 'dov', spellings: ['urlenkfist'] }]);
    expect(read(board('orl'), 'urlenkfist')).toMatchObject({ free: true });
    // Another man's own name is never him, whatever the list says.
    listed([{ pid: 'orl', spellings: ['dovarel'] }]);
    expect(read(board('orl'), 'dovarel')).toMatchObject({ verdict: 'miss', eid: 'dov' });
  });

  it('Darts wants as many letters of a listed spelling as of any other slip, unless it can only score', () => {
    const directory = people('player', [['orl', 'Tarin Orlenqvist', 80], ['nob', 'Uwe Nobertin', 25]]);
    const boardOf = (...eids: string[]): Board => ({ directory, coverage: new Set(['orl', 'nob']), entries: entriesOf({ entries: eids.map((eid) => ({ eid, value: 20 })) }), solo: true });
    listed([{ pid: 'orl', spellings: ['zuk', 'zukk'] }, { pid: 'nob', spellings: ['wixxi', 'wixxibo'] }]);
    const read = (text: string, board = boardOf('orl')) => readDart(board, new Set(), 501, text, null);
    expect(read('zuk')).toMatchObject({ free: true });
    expect(read('zukk')).toMatchObject({ free: false, eid: 'orl' });
    expect(read('wixxi')).toMatchObject({ free: true });
    expect(read('wixxi', boardOf('nob'))).toMatchObject({ free: true });
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!);
    try { expect(read('wixxi', boardOf('nob'))).toMatchObject({ free: false, eid: 'nob', value: 20 }); } finally { installTeamNames('club', null); }
    expect(read('wixxibo')).toMatchObject({ free: false, eid: 'nob' });
  });
});

describe('Top 10 with managers: the shared reader looks again', () => {
  const managers = people('manager', [['m-gal', 'Ezio Galterone', 60], ['m-orv', 'Paolo Orvandi', 40]]);
  beforeEach(() => listed([]));
  afterEach(() => installFootballerNames(null));

  it('forgives a slip in a listed manager\'s surname, never a footballer\'s own name', () => {
    expect(judge(managers, ['m-gal'], new Set(), 'galtreone')).toMatchObject({ kind: 'right', eid: 'm-gal' });
    expect(judge(managers, ['m-gal'], new Set(), 'gelteron')).toMatchObject({ kind: 'right', eid: 'm-gal' });
    expect(judge(managers, ['m-gal'], new Set(), 'Pim Dovarel').kind).toBe('unknown');
    expect(judge(managers, ['m-gal'], new Set(), 'Orvandi').kind).toBe('wrong');
  });

  it.each([1, 19, 60])('never makes somebody else, known %i, the man on the board: by his whole name or his surname', (fame) => {
    for (const kind of ['manager', 'player'] as const) {
      const all = people(kind, [['gal', 'Ezio Galterone', 60], ['gel', 'Ezio Gelteron', fame]]);
      for (const typed of ['Ezio Gelteron', 'Gelteron', 'gelteron', 'EzioGelteron']) expect(judge(all, ['gal'], new Set(), typed), `${kind} ${typed}`).toMatchObject({ kind: 'wrong', eid: 'gel' });
      expect(judge(all, ['gal'], new Set(), 'Galtreone')).toMatchObject({ kind: 'right', eid: 'gal' });
    }
  });

  it('nor an unknown footballer the coach on the board, unless he became that coach or the surname is the coach\'s too', () => {
    const several = people('manager', [['m-fro', 'Luto de la Frovente', 60]]);
    const rows: UniversePlayer[] = [...ROWS, { pid: 'fro', name: 'Ugo La Frovente', game: 'La Frovente', fame: 2, aliases: [] }, { pid: 'gel', name: 'Marlo Gelteron', game: 'Gelteron', fame: 2, aliases: [] }, { pid: 'gal', name: 'Ezio Galterone', game: 'Galterone', fame: 3, aliases: [] }];
    installFootballerNames(footballerNamesOf(buildUniverse('rel', rows)));
    expect(judge(managers, ['m-gal'], new Set(), 'Gelteron').kind).not.toBe('right');
    expect(judge(managers, ['m-gal'], new Set(), 'Marlo Gelteron').kind).not.toBe('right');
    expect(judge(managers, ['m-gal'], new Set(), 'Galtreone')).toMatchObject({ kind: 'right', eid: 'm-gal' });
    expect(judge(several, ['m-fro'], new Set(), 'la frovente')).toMatchObject({ kind: 'right', eid: 'm-fro' });
    expect(judge(several, ['m-fro'], new Set(), 'Ugo La Frovente').kind).not.toBe('right');
  });
});

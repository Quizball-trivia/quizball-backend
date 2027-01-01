import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { revisionOf, revisionOfLong } from '../../src/modules/content-gaps/content-gaps.context.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { nameList, namesReady, prepareNames, readName, type NameEntry } from '../../src/modules/name-reader/name-reader.js';
import { boardReady, buildDirectory, ownOfBoard, prepareBoard, readOnBoard, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { NAMES } from '../footballers/names-fixture.js';

beforeEach(() => installFootballerNames(NAMES));
afterEach(() => installFootballerNames(null));

// Invented footballers only.
const FIRST = ['Zorben', 'Tamas', 'Kelmo', 'Ansgo', 'Ruvid', 'Ossel', 'Jr', 'Pim van'];
const LAST = ['Varnik', 'Oskarel', 'Galtero', 'Tulvern', 'Al Marrun', 'Penzo Jr', 'Dravić', "O'Farran"];
const entries: NameEntry[] = Array.from({ length: 400 }, (_, i) => ({
  names: [`${FIRST[i % 8]} ${LAST[(i >> 3) % 8]}${i >= 64 ? String.fromCharCode(97 + (i % 26), 97 + ((i >> 2) % 26)) : ''}`],
  aliases: i % 3 === 0 ? [`${LAST[(i >> 3) % 8]} ${FIRST[i % 8]}`, `ტამას ${i % 2 ? 'ვარნიკი' : 'ოსკარელი'}`] : [],
}));
const texts = entries.flatMap(({ names: [name] }) => [name, name.split(' ').at(-1)!, name.slice(1), name.replace('r', 'rr'), name.split(' ').reverse().join(' ')]);

describe('names read ahead', () => {
  it('are read exactly as those read at the first question', async () => {
    const [ahead, asked] = [nameList(entries, { people: true }), nameList(entries, { people: true })];
    expect(namesReady(ahead)).toBe(false);
    await prepareNames(ahead);
    expect(namesReady(ahead)).toBe(true);
    for (const text of texts) expect(readName(ahead, text, NAMES)).toEqual(readName(asked, text, NAMES));
    expect(ahead.index).toEqual(asked.index);
  });

  it('let others work meanwhile, and take no harm from a question asked too early', async () => {
    const list = nameList(entries, { people: true });
    let turns = 0;
    const beat = () => { turns += 1; if (list.index === undefined || turns < 2) setImmediate(beat); };
    setImmediate(beat);
    const work = prepareNames(list);
    const early = readName(list, 'Zorben Varnik', NAMES);
    const built = list.index;
    await work;
    expect(turns).toBeGreaterThan(1);
    expect(list.index).toBe(built);
    expect(readName(list, 'Zorben Varnik', NAMES)).toEqual(early);
  });

  it('of a board are read once for everybody, and kept for its own directory', async () => {
    const rows: TenableEntity[] = [['p1', 'Zorben Tulvern'], ['p2', 'Kelmo Galtero']].map(([eid, name]) => ({ eid, name, known: name.split(' ')[1], fame: 50, aliases: [], qualifier: null }));
    const [one, other] = [buildDirectory('player', 'r1', rows), buildDirectory('player', 'r2', rows)];
    const [ahead, asked] = [{}, {}];
    const eids = () => rows.map((row) => row.eid);
    expect(boardReady(one, ahead)).toBe(false);
    const work = prepareBoard(one, ahead, eids);
    expect(prepareBoard(one, ahead, eids)).toBe(work);
    // A new directory taking over meanwhile does not undo it.
    await Promise.all([work, prepareBoard(other, ahead, eids)]);
    expect(boardReady(one, ahead)).toBe(true);
    expect(boardReady(other, ahead)).toBe(true);
    const unread = (): never => { throw new Error('unread'); };
    expect(() => readOnBoard(one, asked, eids, 'Zorben Tulvernn', unread)).toThrow('unread');
    expect(readOnBoard(one, ahead, eids, 'Zorben Tulvernn', unread)).toBe('p1');
    expect(readOnBoard(one, ahead, eids, 'Zorben Tulvernn')).toBe('p1');
    expect(readOnBoard(one, asked, eids, 'Zorben Tulvernn')).toBe('p1');
  });

  it('of a board are asked for by a spelling listed for one man of it too', async () => {
    const people: UniversePlayer[] = [['p1', 'Zorben Tulvern', 45], ['p2', 'Kelmo Galtero', 60]].map(([pid, name, fame]) => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases: [] }) as UniversePlayer);
    const rows = people.map(({ pid, name, game, fame }): TenableEntity => ({ eid: pid, name, known: game, fame, aliases: [], qualifier: null }));
    const directory = buildDirectory('player', 'r1', rows);
    installFootballerNames(footballerNamesOf(buildUniverse('r1', people), null, { spellings: spellingsOf('v1', [{ pid: 'p1', spellings: [], in_place: ['zotu'] }]) }));
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!);
    const [ahead, asked] = [{}, {}];
    const eids = () => rows.map((row) => row.eid);
    const unread = (): never => { throw new Error('unread'); };
    const own = (board: object, text: string, hook?: () => never) => ownOfBoard(directory, board, eids, text, () => null, hook);
    expect(own(ahead, 'Galtero', unread)).toBeNull();
    expect(() => own(ahead, 'Zotu', unread)).toThrow('unread');
    await prepareBoard(directory, ahead, eids);
    expect(own(ahead, 'Zotu', unread)).toBe('p1');
    expect(own(asked, 'Zotu')).toBe('p1');
    installTeamNames('club', null);
  });
});

it('a revision worked out ahead is the one worked out at once', async () => {
  const list = () => Array.from({ length: 900 }, (_, i) => ({ id: `p${i}`, names: new Set(['b', 'a', `ტ${i}`]), at: new Date(i), none: undefined, clubs: [{ key: `c${i % 7}` }], image: null }));
  for (const [ahead, asked] of [[list(), list()], [[], []]]) {
    const [first, second] = [revisionOfLong(ahead), revisionOfLong(ahead)];
    expect(second).toBe(first);
    expect(await first).toBe(revisionOf(asked));
    expect(revisionOf(ahead)).toBe(revisionOf(asked));
  }
});

describe('a Darts answer', () => {
  it('asks for the names of its category only when nothing else settles it, picked or typed', async () => {
    const { category, coverage, directory } = await import('../darts501/fixture.js');
    const rules = await import('../../src/modules/darts501-daily/darts501-daily.rules.js');
    const { entriesOf } = await import('../../src/modules/darts501/darts501.rules.js');
    const day = { category: category('ahead'), directory, coverage };
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!);
    const unread = (): never => { throw new Error('unread'); };
    const say = (text: string, pick: string | null = null) => rules.say(rules.newState(), day, text, pick, unread).last;
    expect(say('Aro Bandel')).toMatchObject({ v: 'score', x: 180 });
    expect(say('Aro Bandel', 'p0')).toMatchObject({ v: 'score' });
    expect(() => say('Zzorgo Qwelt')).toThrow('unread');
    expect(() => say('Zzorgo Qwelt', 'no-such-id')).toThrow('unread');
    const entries = entriesOf(day.category);
    await prepareBoard(directory, entries, () => [...entries.keys()]);
    expect(say('Zzorgo Qwelt')).toEqual(rules.say(rules.newState(), { ...day, category: category('ahead') }, 'Zzorgo Qwelt', null).last);
    installTeamNames('club', null);
  });
});

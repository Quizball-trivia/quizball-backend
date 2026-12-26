import { describe, expect, it } from 'vitest';
import { entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { joined, sharedNames, withSharedNames } from '../../src/modules/footballers/footballers.same-man.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { judge as nameChain } from '../../src/modules/room/games/name-chain/name-chain.core.js';
import { buildDirectory, judge, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented footballers only: the repository is public. Voro Tamsel stands in the release twice.
const P = (pid: string, name: string, game: string, fame: number, aliases: string[] = []): UniversePlayer => ({ pid, name, game, fame, aliases });
const PLAYERS = [
  P('voro', 'Voro Tamsel', 'Tamsel', 60, ['Voro Tamsel Quindo']),
  P('twin', 'Tamsel Voro', 'Tamsel', 5, ['ვორო ტამსელი']),
  P('other', 'Ilo Tamsel', 'Tamsel', 50),
  P('kai', 'Kai Morrow', 'Morrow', 40),
];
const GROUPS = [['voro', 'twin']];

describe('records of one man', () => {
  it('links that share a record are one man', () => {
    expect(joined([['a', 'b'], ['c', 'd'], ['b', 'e'], ['e', 'c']]).map((ids) => ids.sort())).toEqual([['a', 'b', 'c', 'd', 'e']]);
    expect(joined([])).toEqual([]);
  });

  it('share their names and their fame, and nobody else changes', () => {
    const [voro, twin, other] = sharedNames(PLAYERS, GROUPS);
    expect(voro).toMatchObject({ name: 'Voro Tamsel', fame: 60, records: ['twin', 'voro'] });
    expect(voro.aliases).toEqual(['Voro Tamsel Quindo', 'Tamsel Voro', 'ვორო ტამსელი']);
    expect(twin).toMatchObject({ name: 'Tamsel Voro', fame: 60, records: ['twin', 'voro'] });
    expect(other).toEqual(PLAYERS[2]);
  });

  it('a link to a record the release does not hold does nothing', () => {
    expect(sharedNames(PLAYERS, [['voro', 'gone']])).toEqual(PLAYERS);
    expect(sharedNames(PLAYERS, [])).toBe(PLAYERS);
  });
});

describe('a footballer held twice in the games that read names', () => {
  const E = ({ pid, name, game, fame, aliases }: UniversePlayer): TenableEntity => ({ eid: pid, name, known: game, fame, aliases, qualifier: null });
  const ROWS = PLAYERS.map(E);
  const before = buildDirectory('player', 'rel', ROWS);
  const after = buildDirectory('player', 'rel', withSharedNames(ROWS, GROUPS, (row) => row.eid, (row) => [row.name, row.known]));
  const board = (directory: typeof after, eids: string[], covered = eids): Board =>
    ({ directory, coverage: new Set(covered), entries: entriesOf({ entries: eids.map((eid) => ({ eid, value: 40 })) }) });
  const dart = (b: Board, text: string, used: string[] = []) => readDart(b, new Set(used), 501, text, null);

  it('Darts scores him by any of his names, whichever record the board has', () => {
    expect(dart(board(before, ['voro'], ['voro', 'twin']), 'ვორო ტამსელი')).toMatchObject({ verdict: 'miss', eid: 'twin' });
    for (const listed of ['voro', 'twin']) for (const text of ['Voro Tamsel', 'Tamsel Voro', 'Voro Tamsel Quindo', 'ვორო ტამსელი']) {
      expect(dart(board(after, [listed]), text), `${listed} ${text}`).toMatchObject({ free: false, verdict: 'score', eid: listed, value: 40 });
    }
  });

  it('Darts scores him once', () => {
    expect(dart(board(after, ['voro']), 'Tamsel Voro', ['voro'])).toMatchObject({ free: true, verdict: 'repeat', eid: 'voro' });
    // Also in a category that holds both records.
    const both = board(after, ['voro', 'twin']);
    for (const thrown of ['voro', 'twin']) for (const text of ['Voro Tamsel', 'Tamsel Voro']) expect(dart(both, text, [thrown])).toMatchObject({ free: true, verdict: 'repeat' });
  });

  it('Name Chain takes him once, whichever record answered', () => {
    const universe = buildUniverse('rel', sharedNames(PLAYERS, GROUPS));
    for (const text of ['Voro Tamsel', 'Tamsel Voro']) {
      const { verdict, pid } = nameChain(universe, new Set(), 'V', text);
      expect(verdict, text).toBe('ok');
      for (const again of ['Voro Tamsel', 'Tamsel Voro']) expect(nameChain(universe, new Set([pid!]), 'V', again), again).toMatchObject({ verdict: 'repeat' });
    }
  });

  it('two men of one surname are still two men', () => {
    expect(after.identify('Tamsel')).toEqual({ kind: 'ambiguous' });
    expect(dart(board(after, ['kai'], ['kai', 'voro', 'other']), 'Ilo Tamsel')).toMatchObject({ verdict: 'miss', eid: 'other' });
  });

  it('Top 10 opens his line by either record, once', () => {
    for (const listed of ['voro', 'twin']) for (const text of ['Tamsel Voro', 'ვორო ტამსელი', 'Voro Tamsel Quindo']) {
      expect(judge(after, [listed, 'kai'], new Set(), text), `${listed} ${text}`).toEqual({ kind: 'right', slot: 0, eid: listed });
      expect(judge(after, [listed, 'kai'], new Set([0]), text), `${listed} ${text}`).toEqual({ kind: 'repeat', slot: 0, eid: listed });
    }
    expect(judge(after, ['voro', 'kai'], new Set(), 'Ilo Tamsel')).toEqual({ kind: 'wrong', eid: 'other' });
  });

  it('the shared name reader takes either record of him for the answer, and no other man', () => {
    const names = footballerNamesOf(buildUniverse('rel', sharedNames(PLAYERS, GROUPS)));
    const list = nameList([{ names: ['Voro Tamsel'], aliases: [], pid: 'voro' }, { names: ['Kai Morrow'], aliases: [], pid: 'kai' }], { people: true });
    for (const text of ['Tamsel Voro', 'ვორო ტამსელი', 'Voro Tamsel Quindo']) expect(readName(list, text, names), text).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(list, 'Ilo Tamsel', names).kind).not.toBe('one');
  });
});

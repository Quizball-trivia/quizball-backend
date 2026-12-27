import { describe, expect, it } from 'vitest';
import { entriesOf, finishes, outs, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { joined, sharedNames, withSharedNames } from '../../src/modules/footballers/footballers.same-man.js';
import { buildUniverse, eachOnce, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { nameList, nearestKnown, readName } from '../../src/modules/name-reader/name-reader.js';
import { resolvePassChainPlayer } from '../../src/modules/daily-challenges/pass-chain.resolve.js';
import { othersOf } from '../../src/modules/shared-player-daily/shared-player-daily.rules.js';
import { examplesOn, judge as nameChain, letterExhausted, pickStart, startBucket } from '../../src/modules/room/games/name-chain/name-chain.core.js';
import { applyCommand, INTRO_MS, startMatch, tick } from '../../src/modules/room/games/tenable/tenable.engine.js';
import * as top10 from '../../src/modules/tenable-daily/tenable-daily.rules.js';
import type { TenableList } from '../../src/modules/tenable/tenable.content.js';
import { allNamed, buildDirectory, judge, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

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
    expect(voro).toMatchObject({ name: 'Voro Tamsel', fame: 60, records: ['voro', 'twin'] });
    expect(voro.aliases).toEqual(['Voro Tamsel Quindo', 'Tamsel Voro', 'ვორო ტამსელი']);
    expect(twin).toMatchObject({ name: 'Tamsel Voro', fame: 60, records: ['voro', 'twin'] });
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

  it('Darts scores a spelling two Latin surnames share when the category has both of his records', () => {
    const rows = [['one', 'Uli Vargo', 'Ули Варго', 40], ['two', 'Uli Selmare', 'Ули Селмар', 4], ['out', 'Chi Selmar', 'Чи Селмар', 45]] as const;
    const build = (at: 1 | 2, script?: 'cyrillic') => buildDirectory('player', 'rel', withSharedNames(rows.map((r): TenableEntity => ({ eid: r[0], name: r[at], known: r[at].split(' ')[1], fame: r[3], aliases: [], qualifier: null })), [['one', 'two']], (row) => row.eid, (row) => [row.name, row.known]), script);
    const both = withRussian(build(1), build(2, 'cyrillic'));
    for (const listed of [['one'], ['two'], ['one', 'two']]) expect(dart(board(both, listed, ['one', 'two', 'out']), 'Селмар'), listed.join()).toMatchObject({ free: false, verdict: 'score', value: 40 });
  });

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

  it('is suggested once, and is one wrong answer whichever record is picked', () => {
    for (const query of ['tam', 'tamsel', 'vor']) {
      expect(after.suggest(query).filter(({ eid }) => GROUPS[0].includes(eid)), query).toHaveLength(1);
      expect(before.suggest(query).filter(({ eid }) => GROUPS[0].includes(eid)), query).toHaveLength(2);
    }
    for (const picked of ['voro', 'twin']) expect(judge(after, ['kai'], new Set(), 'Voro Tamsel', picked), picked).toEqual({ kind: 'wrong', eid: 'voro' });
    for (const picked of ['voro', 'twin']) expect(judge(after, ['twin'], new Set(), 'Voro Tamsel', picked), picked).toEqual({ kind: 'right', slot: 0, eid: 'twin' });
  });

  it('his second record is no rival for a misspelt name', () => {
    const known = [P('star', 'Quenvardo Brisk', 'Brisk', 90), P('same', 'Quenvardo Brisk', 'Brisk', 90), P('kai', 'Kai Morrow', 'Morrow', 40)];
    const read = (groups: string[][]) => nearestKnown(footballerNamesOf(buildUniverse('rel', sharedNames(known, groups))), 'Quenvarbo Brisk');
    expect(read([])).toBeNull();
    expect(['star', 'same']).toContain(read([['star', 'same']]));
  });

  it('his own surname wins over a better-known man only also called so, whichever record the board has', () => {
    const rows = [P('star', 'Quill', 'Quill', 40, ['Josk de Quill', 'de Quill']), P('deno', 'Deno', 'Deno', 20), P('deno-2', 'Deno de Quill', 'de Quill', 38)].map(E);
    const shared = buildDirectory('player', 'rel', withSharedNames(rows, [['deno', 'deno-2']], (row) => row.eid, (row) => [row.name, row.known]));
    for (const listed of ['deno', 'deno-2']) expect(dart(board(shared, ['star', listed], ['star', 'deno', 'deno-2']), 'de Quill'), listed).toMatchObject({ verdict: 'score', eid: listed });
  });

  it('Pass Chain knows him by the record it has', () => {
    const names = (groups: string[][]) => footballerNamesOf(buildUniverse('rel', sharedNames(PLAYERS, groups)));
    const row = { id: 'voro', normalized_aliases: ['voro tamsel'] };
    const pool = [row, { id: 'kai', normalized_aliases: ['kai morrow'] }];
    const read = (groups: string[][], text: string) => resolvePassChainPlayer(pool, text, {}, names(groups)).row;
    for (const text of ['Tamsel Voro', 'Voro Tamsel Quindo']) expect(read(GROUPS, text), text).toBe(row);
    expect(read(GROUPS, 'Ilo Tamsel')).toBeNull();
  });

  it('Played for Both shows and counts him once', () => {
    const universe = buildUniverse('rel', sharedNames(PLAYERS, GROUPS));
    expect(eachOnce(['kai', 'twin', 'voro', 'other', 'kai'], universe.player)).toEqual(['kai', 'twin', 'other']);
    const pair = { accepted: ['twin', 'kai', 'voro', 'other'], examples: 2 } as unknown as Parameters<typeof othersOf>[0];
    expect(othersOf(pair, 'voro', universe)).toEqual(['kai', 'other']);
    expect(othersOf(pair, null, universe)).toEqual(['twin', 'kai', 'other']);
  });

  it('a Top 10 list that names him twice pays for him once, and is complete without his second line', () => {
    const both = ['kai', 'twin', 'voro'];
    for (const picked of ['voro', 'twin', null]) for (const text of ['Voro Tamsel', 'Tamsel Voro']) {
      expect(judge(after, both, new Set([0]), text, picked), `${picked} ${text}`).toMatchObject({ kind: 'right' });
      for (const slot of [1, 2]) expect(judge(after, both, new Set([slot]), text, picked), `${picked} ${text}`).toEqual({ kind: 'repeat', slot, eid: both[slot] });
      expect(judge(before, both, new Set([1]), 'Voro Tamsel', 'voro')).toMatchObject({ kind: 'right', slot: 2 });
    }
    expect(allNamed(after, both, new Set([0, 1]))).toBe(true);
    expect(allNamed(before, both, new Set([0, 1]))).toBe(false);
    expect(allNamed(after, both, new Set([1, 2]))).toBe(false);
  });

  const LIST = (...eids: string[]) => ({ id: 'l', kind: 'player', release: 'rel', slots: eids.map((eid) => ({ eid, figure: { value: 1, unit: 'goals' } })) }) as unknown as TenableList;

  it('a Top 10 run saved with his other record never pays for the same wrong man again', () => {
    for (const kept of ['voro', 'twin']) for (const text of ['Voro Tamsel', 'Tamsel Voro', 'Voro Tamsel Quindo']) {
      const saved = { ...top10.newState(), w: [kept], l: 2, k: 1 };
      expect(top10.say(saved, LIST('kai'), after, text, null), `${kept} ${text}`).toMatchObject({ l: 2, w: [kept], done: false, last: { kind: 'repeatWrong' } });
    }
    expect(top10.say({ ...top10.newState(), w: ['voro'], l: 2, k: 1 }, LIST('kai'), after, 'Ilo Tamsel', null)).toMatchObject({ l: 1 });
  });

  it('a name that cost a life as his namesake’s never costs another now that it means him', () => {
    const rows = [P('bruno', 'Brun Vasko', 'Vasko', 90), P('marko', 'Marko Silvan', 'Silvan', 5), P('name', 'Marko Silvan', 'Silvan', 40), P('kai', 'Kai Morrow', 'Morrow', 40)].map(E);
    const of = (groups: string[][]) => buildDirectory('player', 'rel', withSharedNames(rows, groups, (row) => row.eid, (row) => [row.name, row.known]));
    const paid = top10.say(top10.newState(), LIST('kai'), of([]), 'Marko Silvan', null);
    expect(paid).toMatchObject({ w: ['name'], l: 2 });
    const joinedNow = of([['bruno', 'marko']]);
    expect(top10.say(paid, LIST('kai'), joinedNow, 'Marko Silvan', null)).toMatchObject({ w: ['name'], l: 2, last: { kind: 'repeatWrong' } });
    expect(top10.say(paid, LIST('kai'), joinedNow, 'Brun Vasko', null)).toMatchObject({ l: 1 });
    // Chosen from the suggestions he is himself, whoever the name cost a life for.
    expect(top10.say(paid, LIST('kai'), joinedNow, 'Marko Silvan', 'marko')).toMatchObject({ l: 1, last: { kind: 'wrong' } });
  });

  it('a name that found his namesake costs nothing when it is said again now that it means him', () => {
    const rows = [P('bruno', 'Brun Vasko', 'Vasko', 90), P('marko', 'Marko Silvan', 'Silvan', 5), P('name', 'Marko Silvan', 'Silvan', 40), P('kai', 'Kai Morrow', 'Morrow', 40)].map(E);
    const joinedNow = buildDirectory('player', 'rel', withSharedNames(rows, [['bruno', 'marko']], (row) => row.eid, (row) => [row.name, row.known]));
    const list = LIST('kai', 'name');
    const saved = { ...top10.newState(), f: ['name'], k: 1 };
    expect(top10.say(saved, list, joinedNow, 'Marko Silvan', null)).toMatchObject({ l: 3, w: [], last: { kind: 'repeat', eid: 'name' } });
    expect(top10.say(saved, list, joinedNow, 'Marko Silvan', 'marko')).toMatchObject({ l: 2 });
    expect(top10.say(saved, list, joinedNow, 'Brun Vasko', null)).toMatchObject({ l: 2 });
    const content = { pack: { lists: [list, list, list], seed: 0 }, directories: [joinedNow, joinedNow, joinedNow] } as unknown as Parameters<typeof startMatch>[1];
    const s = { ...tick(startMatch(2, content, 0), INTRO_MS), claimed: [null, 0] };
    expect(applyCommand(s, content, s.turn, { type: 'answer', epoch: s.epoch, attempt: s.attempts, text: 'Marko Silvan' }, INTRO_MS + 1).state).toMatchObject({ phase: 'turn', turn: s.turn, lives: s.lives, last: { kind: 'repeat' } });
  });

  it('a line that also stands for his other record leaves nobody to name on his own line', () => {
    const slots = [{ eid: 'kai', also: ['twin'] }, { eid: 'voro' }];
    expect(judge(after, slots, new Set([0]), 'Voro Tamsel')).toMatchObject({ kind: 'repeat', slot: 0 });
    expect(allNamed(after, slots, new Set([0]))).toBe(true);
    expect(allNamed(before, slots, new Set([0]))).toBe(false);
    expect(allNamed(after, slots, new Set([1]))).toBe(false);
  });

  it('a Top 10 run saved with both his records keeps both points', () => {
    const saved = { ...top10.newState(), f: ['voro', 'twin'], k: 2 };
    expect(top10.say(saved, LIST('kai', 'twin', 'voro'), after, 'Tamsel Voro', null)).toMatchObject({ f: ['voro', 'twin'], l: 3, last: { kind: 'repeat' } });
    const end = top10.say(saved, LIST('kai', 'twin', 'voro'), after, 'Kai Morrow', null);
    expect(end).toMatchObject({ done: true, end: 'complete' });
    expect(top10.completion(end)).toEqual({ score: 3, stat: 3 });
  });

  it('a Top 10 table ends a list that names him twice once everybody is named', () => {
    const list = { ...LIST('kai', 'twin', 'voro'), id: 'a' };
    const content = { pack: { lists: [list, list, list], seed: 0 }, directories: [after, after, after] } as unknown as Parameters<typeof startMatch>[1];
    let s = tick(startMatch(2, content, 0), INTRO_MS);
    // The engine's board has ten lines; this list has three.
    s = { ...s, claimed: s.claimed.slice(0, 3) };
    for (const text of ['Tamsel Voro', 'Kai Morrow']) {
      expect(s.phase).toBe('turn');
      s = applyCommand(s, content, s.turn, { type: 'answer', epoch: s.epoch, attempt: s.attempts, text }, INTRO_MS + 1).state;
    }
    expect(s).toMatchObject({ phase: 'listEnd', listEnd: 'complete' });
    expect(s.found.reduce((sum, n) => sum + n, 0)).toBe(2);
  });

  it('a list saved with only his second line open is complete at the next answer, and costs nothing', () => {
    const list = LIST('kai', 'twin', 'voro');
    for (const text of ['Tamsel Voro', 'Ilo Tamsel', 'xyz']) {
      const daily = top10.say({ ...top10.newState(), f: ['kai', 'voro'], k: 2 }, list, after, text, null);
      expect(daily, text).toMatchObject({ done: true, end: 'complete', l: 3, f: ['kai', 'voro'] });
      const content = { pack: { lists: [list, list, list], seed: 0 }, directories: [after, after, after] } as unknown as Parameters<typeof startMatch>[1];
      const s = { ...tick(startMatch(2, content, 0), INTRO_MS), claimed: [0, null, 1] };
      const next = applyCommand(s, content, s.turn, { type: 'answer', epoch: s.epoch, attempt: s.attempts, text }, INTRO_MS + 1).state;
      expect(next, text).toMatchObject({ phase: 'listEnd', listEnd: 'complete', lives: s.lives });
    }
  });

  it('Darts shows him as a way out once, and never when he is thrown', () => {
    const { entries } = board(after, ['voro', 'twin', 'kai']);
    expect(outs(after, entries, new Set(), 40)).toBe(2);
    expect(finishes(after, entries, new Set(), 40, 3).map(({ eid }) => eid)).toEqual(['kai', 'twin']);
    for (const thrown of ['voro', 'twin']) {
      expect(outs(after, entries, new Set([thrown]), 40)).toBe(1);
      expect(finishes(after, entries, new Set([thrown]), 40, 3)).toEqual([{ eid: 'kai', value: 40 }]);
    }
    expect(outs(before, entries, new Set(['voro']), 40)).toBe(2);
  });

  it('a misspelt name is read as him on a board that has both his records', () => {
    const rows = [P('star', 'Quenvardo Briskolani', 'Briskolani', 60), P('same', 'Quenvardo Briskolani', 'Briskolani', 5), P('kai', 'Kai Morrow', 'Morrow', 40)];
    const shared = sharedNames(rows, [['star', 'same']]);
    const directory = buildDirectory('player', 'rel', shared.map((row) => ({ ...E(row), records: row.records })));
    installFootballerNames(footballerNamesOf(buildUniverse('rel', shared)));
    try {
      const solo: Board = { ...board(directory, ['kai', 'same', 'star']), solo: true };
      expect(dart(solo, 'Quenvardo Briskolni')).toMatchObject({ verdict: 'score', eid: 'same' });
      expect(dart(solo, 'Quenvardo Briskolni', ['star'])).toMatchObject({ free: true });
      expect(judge(directory, ['kai', 'same', 'star'], new Set(), 'Quenvardo Briskolni')).toMatchObject({ kind: 'right' });
      expect(judge(directory, ['kai', 'same', 'star'], new Set([2]), 'Quenvardo Briskolni').kind).not.toBe('right');
    } finally {
      installFootballerNames(null);
    }
  });

  it('Name Chain never opens with a name only his own other record could answer', () => {
    const twice = [P('lone', 'Dag Ulmex', 'Ulmex', 60), P('lone-2', 'Xaro Ulmek', 'Ulmek', 5)];
    const free = P('free', 'Bo Tamun', 'Tamun', 50);
    const universe = (groups: string[][]) => buildUniverse('rel', sharedNames([...twice, free, P('next', 'Nilo', 'Nilo', 1)], groups));
    const starts = (groups: string[][]) => new Set([0, 0.3, 0.6, 0.99].map((random) => pickStart(universe(groups), new Set(), startBucket('lone'), random)));
    expect(starts([])).toContain('lone');
    expect(starts([['lone', 'lone-2']])).not.toContain('lone');
    expect(letterExhausted(universe([['lone', 'lone-2']]), new Set(['lone']), 'X')).toBe(true);
  });

  it('Name Chain shows him once among the examples', () => {
    const universe = buildUniverse('rel', sharedNames([...PLAYERS, P('vik', 'Vik Tamsel', 'Tamsel', 3)], GROUPS));
    const shown = examplesOn(universe, new Set(), 'T', 4);
    expect(shown.filter((name) => ['Voro Tamsel', 'Tamsel Voro'].includes(name))).toHaveLength(1);
    expect(shown).toEqual(expect.arrayContaining(['Ilo Tamsel', 'Vik Tamsel']));
  });
});

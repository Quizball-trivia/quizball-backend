import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolvePassChainPlayer } from '../../src/modules/daily-challenges/pass-chain.resolve.js';
import { isPartOfName, listedSpelling } from '../../src/modules/name-reader/listed-spelling.js';
import { compact, normalizeAnswer } from '../../src/modules/name-reader/name-text.js';
import { fuzzyMatchesAnswer } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { isAcceptedGuess } from '../../src/modules/pistas/pistas.normalize.js';
import { judge as chain } from '../../src/modules/room/games/name-chain/name-chain.core.js';
import { resolveSquadSpinAnswer } from '../../src/modules/squad-spin/squad-spin.resolver.js';
import { matchAnswer, type UltimoCategory } from '../../src/modules/ultimo/ultimo.match.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { buildDirectory, judge, teamNamesOf, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { footballGridNameUniverse, normalizeFootballGridAnswer, resolveFootballGridAnswer } from '../../src/modules/football-grid/football-grid.answer-resolver.js';
import type { FootballGridAliasRecord } from '../../src/modules/football-grid/football-grid.types.js';

// Invented people, clubs and texts only: the repository is public.
const man = (pid: string, name: string, fame: number): UniversePlayer => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases: [] });
const ROWS = [man('star', 'Olo Brandvik', 95), man('mine', 'Olo Varnik', 45), man('dov', 'Pim Dovarel', 70), man('other', 'Teo Olo', 30), man('alone', 'Olo', 80)];
const universe = buildUniverse('rel', ROWS);
const LIST = [{ pid: 'mine', spellings: [], in_place: ['olo', 'olik', 'zu'] }];
const names = footballerNamesOf(universe, null, { spellings: spellingsOf('v1', LIST) });
const plain = footballerNamesOf(universe, null, { spellings: spellingsOf('v0', [{ pid: 'dov', spellings: ['dovinho'] }]) });
const whole = (list: ReturnType<typeof nameList>, text: string, by = names) => readName(list, text, by, { whole: true });
const listOf = (...pids: string[]) => nameList(pids.map((pid) => ({ pid, names: [universe.player(pid)!.name] })), { people: true });
const people = (kind: 'player' | 'manager', rows: Array<[string, string, number]>) =>
  buildDirectory(kind, 'rel', rows.map(([eid, name, fame]): TenableEntity => ({ eid, name, known: name.split(' ').at(-1)!, fame, aliases: [], qualifier: null })));

const CLUBS = teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere Rovers', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!;
const listed = (rows: Array<{ pid: string; spellings: string[]; in_place: string[] }>) => footballerNamesOf(universe, null, { spellings: spellingsOf('v2', rows) });

describe('a text that means a footballer only in his own question', () => {
  beforeEach(() => installTeamNames('club', CLUBS));
  afterEach(() => { installFootballerNames(null); installTeamNames('club', null); });

  it('is him on a whole list he is on, and only there', () => {
    expect(whole(listOf('mine', 'dov'), 'olik')).toMatchObject({ kind: 'one', index: 0 });
    expect(whole(listOf('dov'), 'olik').kind).toBe('unknown');
    expect(whole(listOf('mine', 'dov'), 'olik', plain).kind).toBe('unknown');
    // Whoever reads against part of the question's men does not get it.
    expect(readName(listOf('mine', 'dov'), 'olik', names).kind).toBe('unknown');
  });

  it('is never read where the reader says anything at all: the surname is missing, several, somebody else', () => {
    for (const list of [listOf('mine', 'dov'), listOf('mine', 'star'), listOf('mine', 'other')]) expect(whole(list, 'Olo')).toEqual(readName(list, 'Olo', plain));
  });

  it('is only the text as it stands: a slip of it is nothing, nor two letters, nor while it is being typed', () => {
    for (const text of ['olikk', 'zu', 'z u', 'Z-U']) expect(whole(listOf('mine', 'dov'), text).kind, text).toBe('unknown');
    expect(readName(listOf('mine', 'dov'), 'olik', names, { typing: true, whole: true }).kind).toBe('unknown');
  });

  it('Played for Both reads it, Name Chain only what is his everywhere', () => {
    installFootballerNames(names);
    expect(universe.pickAmong('olik', ['mine', 'dov'])).toBe('mine');
    expect(universe.pickAmong('olik', ['dov'])).toBeNull();
    expect(universe.understood('olik')).toEqual([]);
    installFootballerNames(plain);
    expect(universe.understood('dovinho')).toEqual(['dov']);
  });

  it('Darts scores him in the category, and reads the text as before where he is not in it', () => {
    const directory = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    const board = (eid: string, covered = ROWS.map((r) => r.pid)): Board => ({ directory, coverage: new Set(covered), entries: entriesOf({ entries: [{ eid, value: 20 }] }) });
    const read = (b: Board, used: string[] = [], text = 'olik') => readDart(b, new Set(used), 501, text, null);
    installFootballerNames(plain);
    const before = read(board('mine'), [], 'Olo');
    expect(read(board('mine'))).toMatchObject({ free: true });
    installFootballerNames(names);
    expect(read(board('mine'))).toMatchObject({ free: false, eid: 'mine', value: 20 });
    expect(read(board('dov'))).toMatchObject({ free: true });
    expect(read(board('mine'), ['mine'])).toMatchObject({ free: true });
    expect(read(board('mine', ['dov']))).toMatchObject({ free: true });
    expect(read(board('mine'), [], 'Olo')).toEqual(before);
  });

  it('is nobody when it is another man\'s everywhere, or a club\'s or a country\'s own name; Darts waits for the clubs', () => {
    const directory = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    const board: Board = { directory, coverage: new Set(ROWS.map((r) => r.pid)), entries: entriesOf({ entries: [{ eid: 'mine', value: 20 }] }) };
    const read = (text: string) => readDart(board, new Set(), 501, text, null);
    const list = listed([{ pid: 'mine', spellings: [], in_place: ['olik', 'xyzo', 'peru', 'oddmere', 'fc oddmere', 'oddmere fc'] }, { pid: 'dov', spellings: ['xyzo'], in_place: [] }]);
    installFootballerNames(list);
    for (const text of ['xyzo', 'peru', 'Oddmere']) {
      expect(whole(listOf('mine', 'dov'), text, list), text).not.toMatchObject({ kind: 'one', index: 0 });
      expect(read(text), text).not.toMatchObject({ eid: 'mine' });
      expect(judge(directory, ['mine'], new Set(), text), text).not.toMatchObject({ kind: 'right' });
    }
    // His only here for two men, one of whom has it everywhere: it is that one's.
    const two = listed([{ pid: 'mine', spellings: [], in_place: ['olik', 'xyzo'] }, { pid: 'dov', spellings: ['xyzo'], in_place: ['xyzo'] }]);
    installFootballerNames(two);
    expect(judge(directory, ['mine'], new Set(), 'xyzo')).not.toMatchObject({ kind: 'right' });
    installFootballerNames(list);
    // Spaces say no more than the plain text.
    for (const text of ['pe ru', 'odd mere', 'p e r u', 'fcoddmere', 'OddmereFC', 'FC Oddmere']) {
      expect(read(text), text).not.toMatchObject({ eid: 'mine' });
      expect(judge(directory, ['mine'], new Set(), text), text).not.toMatchObject({ kind: 'right' });
    }
    expect(read('olik')).toMatchObject({ eid: 'mine', value: 20 });
    installTeamNames('club', null);
    expect(read('olik')).toMatchObject({ free: true, verdict: 'unknown' });
  });

  it('a list takes it for a footballer and for a coach', () => {
    installFootballerNames(names);
    const players = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    expect(judge(players, ['dov', 'mine'], new Set(), 'olik')).toMatchObject({ kind: 'right', eid: 'mine' });
    expect(judge(players, ['dov', 'mine'], new Set([1]), 'olik').kind).toBe('unknown');
    const coaches = people('manager', [['m1', 'Olo Varnik', 60], ['m2', 'Pim Dovarel', 50]]);
    expect(judge(coaches, ['m1', 'm2'], new Set(), 'olik')).toMatchObject({ kind: 'right', eid: 'm1' });
    // Known to the list by an alias alone, that two footballers have: nobody.
    const alias = buildDirectory('manager', 'rel', [{ eid: 'm3', name: 'Coach Nobody', known: 'Coach Nobody', fame: 60, aliases: ['Olo Varnik'], qualifier: null }]);
    expect(judge(alias, ['m3'], new Set(), 'olik')).not.toMatchObject({ kind: 'right' });
    // Two footballers have the coach's name: whose text it is cannot be told.
    const twins = buildUniverse('rel', [...ROWS, man('twin', 'Olo Varnik', 30)]);
    installFootballerNames(footballerNamesOf(twins, null, { spellings: spellingsOf('v3', [...LIST, { pid: 'twin', spellings: [], in_place: ['varnolo'] }]) }));
    for (const text of ['olik', 'varnolo']) expect(judge(coaches, ['m1', 'm2'], new Set(), text), text).not.toMatchObject({ kind: 'right' });
  });

  it('is never another man\'s whole name, however many words it has', () => {
    const long = buildUniverse('rel', [...ROWS, man('long', 'Pim Jo De La Dovarel', 20)]);
    const by = footballerNamesOf(long, null, { spellings: spellingsOf('v4', [{ pid: 'mine', spellings: [], in_place: ['pim jo de la dovarel'] }]) });
    installFootballerNames(by);
    expect(resolveSquadSpinAnswer('Pim Jo De La Dovarel', [], [{ id: 'mine', name_en: 'Olo Varnik' }], by).playerId ?? null).toBeNull();
  });

  it('Tic Tac Toe takes it for a right answer, and changes nothing about a text that names somebody', () => {
    const { say } = square();
    expect(say(['g-mine', 'g-dov'], 'olik', plain).outcome).toBe('wrong');
    expect(say(['g-mine', 'g-dov'], 'olik')).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(say(['g-mine', 'g-dov'], 'olik', names, ['g-mine']).outcome).toBe('already_used');
    expect(say(['g-dov'], 'olik').outcome).toBe('wrong');
    expect(say(['g-mine', 'g-star'], 'Olo')).toEqual(say(['g-mine', 'g-star'], 'Olo', plain));
  });

  it('Tic Tac Toe credits only who is called so: not a nickname, not one of two of that name, not while a script is still loading', () => {
    expect(square(ROWS, { dov: ['Olo Varnik'] }).say(['g-dov'], 'olik').outcome).toBe('wrong');
    expect(square(ROWS, { dov: ['Olo Varnik'] }).say(['g-dov', 'g-mine'], 'olik')).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(square([...ROWS, man('twin', 'Olo Varnik', 20)]).say(['g-mine'], 'olik').outcome).toBe('wrong');
    // Somebody of that name beyond the board, and names of the world that never loaded.
    expect(square(ROWS, {}, { complete: true, also: 'olo varnik' }).say(['g-mine'], 'olik').outcome).toBe('wrong');
    expect(square(ROWS, {}, { complete: false }).say(['g-mine'], 'olik').outcome).toBe('wrong');
    const zurf = '\u0632\u0648\u0631\u0641';
    const arabic = listed([{ pid: 'mine', spellings: [], in_place: [zurf] }]);
    expect(square().say(['g-mine'], zurf, { ...arabic, arabic: () => true }).outcome).toBe('correct');
    expect(square().say(['g-mine'], zurf, { ...arabic, arabic: () => false }).outcome).toBe('wrong');
  });
});

/** A square of Tic Tac Toe over the invented men of ROWS. */
function square(rows = ROWS, nicknames: Record<string, string[]> = {}, beyond: { complete: boolean; also?: string } = { complete: true }) {
  const all = rows.map((r) => ({ playerId: `g-${r.pid}`, nameEn: r.name, nameKa: null }));
  const grid = footballGridNameUniverse([new Map(all.map(({ playerId, nameEn }): [string, FootballGridAliasRecord[]] => [playerId, [nameEn, ...(nicknames[playerId.slice(2)] ?? [])].map((alias, i) => ({
    id: `a${i}:${playerId}`, playerId, alias, normalizedAlias: normalizeFootballGridAnswer(alias), locale: 'en', acceptancePolicy: 'exact',
  }))]))], {
    holders: (key) => (key === beyond.also ? [{ playerId: 'g-far', raw: key }] : []), complete: () => beyond.complete,
  });
  const say = (valid: string[], submittedText: string, by = names, usedPlayerIds: string[] = []) => resolveFootballGridAnswer({
    submittedText, aliases: [], validPlayerIds: valid, boardPlayerIds: valid, usedPlayerIds, universe: grid, names: by,
    validPlayerNames: all.filter((p) => valid.includes(p.playerId)), boardPlayerNames: all, renown: new Map(rows.map((r) => [`g-${r.pid}`, r.fame])),
  });
  return { say };
}

describe('the one rule for a listed spelling', () => {
  beforeEach(() => installTeamNames('club', CLUBS));
  afterEach(() => installTeamNames('club', null));
  const ask = (given: string, said: Record<string, boolean> = {}, called: string[] = [], mine = ['him']) => listedSpelling(names, given, { from: 'inPlace', unread: (text) => said[text] ?? true, mine: () => mine, called: (key) => (key === 'olik' ? called : ['nobody asked for this form'])});
  it('asks for one form only, and the game must make nothing of the text nor of that form', () => {
    for (const text of ['olik', 'O. LIK', 'ol-ik', ' o l i k ']) expect(ask(text), text).toBe('him');
    expect(ask('ol ik', { 'ol ik': false })).toBeNull();
    expect(ask('ol ik', { olik: false })).toBeNull();
    expect(ask('olik', {}, ['him'])).toBe('him');
    expect(ask('olik', {}, ['him', 'another'])).toBeNull();
    expect(ask('olik', {}, [], ['him', 'another'])).toBeNull();
    expect(ask('olik', {}, [], [])).toBeNull();
    // Two letters, and all of another footballer's name.
    for (const text of ['zu', 'z u', 'olo', 'o lo']) expect(ask(text), text).toBeNull();
  });
});

describe('a listed spelling, in every game', () => {
  beforeEach(() => installTeamNames('club', CLUBS));
  afterEach(() => installTeamNames('club', null));
  afterEach(() => installFootballerNames(null));

  // Forty invented men, some with a first name or a surname in common, and a list that has for some of them a nickname, a
  // first name, a surname, two letters, a text two of them share, and another man's whole name.
  const FIRST = ['Olo', 'Pim', 'Teo', 'Rubo', 'Vik', 'Saro', 'Jobo', 'Zevo'];
  const LAST = ['Brandvik', 'Dovarel', 'Varnik', 'Kellerman', 'Oskarel', 'Velmar', 'Galtero', 'Orsal', 'Tavik', 'Malek'];
  const men = Array.from({ length: 40 }, (_, i) => man(`p${i}`, `${FIRST[(i * 3) % 8]} ${LAST[(i + Math.floor(i / 10)) % 10]}`, 95 - 2 * i));
  const texts = (m: UniversePlayer, i: number): string[] => [
    `qu${'abcdefghij'[i % 10]}x${'lmno'[Math.floor(i / 10)]}`, ...(i % 3 === 0 ? [m.name.split(' ')[0]!] : []), ...(i % 5 === 0 ? [m.name.split(' ')[1]!] : []),
    ...(i % 4 === 0 ? [`z${'abcdefghij'[i / 4]}`] : []), ...(i % 7 < 2 ? [`wuxo${Math.floor(i / 7)}b`] : []), ...(i % 9 === 0 ? [men[(i + 1) % 40]!.name] : []),
    ...(i % 6 === 0 ? [`${m.name}a`, `${m.name.split(' ')[1]}aa`] : []),
  ];
  const world = buildUniverse('rel', men);
  const without = footballerNamesOf(world, null, { spellings: spellingsOf('v0', []) });
  const lists = (['spellings', 'in_place'] as const).map((column) => [column, footballerNamesOf(world, null, {
    spellings: spellingsOf(column, men.map((m, i) => ({ pid: m.pid, spellings: [], [column]: texts(m, i) }))),
  })] as const);
  const spaced = (text: string): string[] => {
    const letters = [...text.replace(/ /g, '')];
    return [' ', '-', '. ', ' - '].flatMap((sign) => [1, 2, letters.length - 1].map((at) => letters.slice(0, at).join('') + sign + letters.slice(at).join('')))
      .concat(letters.join(' '), letters.join('.'), text.toUpperCase(), ` ${text} `);
  };
  const some = [0, 1, 6, 9, 12, 15, 18, 27, 30, 36];
  const pids = some.map((i) => men[i]!.pid);
  const directory = people('player', men.map((m) => [m.pid, m.name, m.fame]));
  const board: Board = { directory, coverage: new Set(men.map((m) => m.pid)), entries: entriesOf({ entries: pids.map((eid) => ({ eid, value: 20 })) }) };
  const { say } = square(men);
  const category = { id: 'c', answers: some.map((i) => ({ id: men[i]!.pid, display: { en: men[i]!.name }, aliases: [] })) } as unknown as UltimoCategory;
  const spin = some.map((i) => ({ id: men[i]!.pid, name_en: men[i]!.name }));
  const pool = men.map((m) => ({ id: m.pid, normalized_aliases: [m.name.toLowerCase()] }));
  const answer = (at: number | null) => (at === null ? null : pids[at]!);
  type By = typeof names;
  const games: Record<string, (text: string, by: By) => string | null> = {
    'Tic Tac Toe': (text, by) => say(pids.map((pid) => `g-${pid}`), text, by).playerId?.slice(2) ?? null,
    'Tic Tac Toe, one used': (text, by) => { const read = say(pids.map((pid) => `g-${pid}`), text, by, [`g-${pids[2]}`]); return read.outcome === 'correct' ? read.playerId!.slice(2) : null; },
    'Top 10': (text) => { const said = judge(directory, pids, new Set(), text); return said.kind === 'right' ? said.eid : null; },
    'Top 10, one found': (text) => { const said = judge(directory, pids, new Set([2]), text); return said.kind === 'right' ? said.eid : null; },
    Darts: (text) => { const said = readDart(board, new Set(), 501, text, null); return !said.free && said.value !== null ? said.eid : null; },
    'Darts, one used': (text) => { const said = readDart(board, new Set([pids[2]!]), 501, text, null); return !said.free && said.value !== null ? said.eid : null; },
    'Played for Both': (text) => world.pickAmong(text, pids),
    'Último': (text, by) => { const said = matchAnswer(category, text, by); return said.kind === 'answer' ? answer(said.index) : null; },
    'Squad Spin': (text, by) => resolveSquadSpinAnswer(text, [], spin, by).playerId,
    'Football Clues': (text, by) => (isAcceptedGuess([men[0]!.name], text, by) ? men[0]!.pid : null),
    'Career Path': (text) => (fuzzyMatchesAnswer(text, [men[0]!.name]) ? men[0]!.pid : null),
    'Pass Chain': (text, by) => resolvePassChainPlayer(pool, text, { links: (row) => pids.includes(row.id) }, by).row?.id ?? null,
    'Pass Chain, one used': (text, by) => resolvePassChainPlayer(pool, text, { links: (row) => pids.includes(row.id), used: (row) => row.id === pids[2] }, by).row?.id ?? null,
    ...Object.fromEntries(['O', 'P', 'T'].map((letter) => [`Name Chain on ${letter}`, (text: string) => { const said = chain(world, new Set(), letter, text); return said.verdict === 'ok' ? said.pid : null; }])),
  };
  const all = [...new Set(men.flatMap(texts))];

  it.each(Object.keys(games))('%s: signs and spaces say no more than the plain text, and the list never overrules what the game reads', (game) => {
    const read = games[game]!;
    const ask = (text: string, by: By) => { installFootballerNames(by); return read(text, by); };
    let helped = 0;
    // (What is his everywhere is read by the shared reader itself, as before this rule; Name Chain has it from here.)
    const [column, by] = lists[game.startsWith('Name Chain') ? 0 : 1]!;
    for (const text of all) {
      const key = compact(normalizeAnswer(text));
      const holders = men.filter((m, i) => texts(m, i).some((t) => compact(normalizeAnswer(t)) === key));
      const plainOf = ask(key, by);
      for (const typed of [text, key, ...spaced(text)]) {
        const said = ask(typed, by);
        const before = ask(typed, without);
        const at = `${column} "${typed}"`;
        if (said === before) continue;
        // Only the list can have said it: then for the plain text too, with nobody else it could be, and of three letters.
        expect(before, at).toBeNull();
        expect(said, at).toBe(plainOf);
        expect(ask(key, without), at).toBeNull();
        expect(holders.map((m) => m.pid), at).toContain(said);
        expect(key.length, at).toBeGreaterThanOrEqual(3);
        expect(men.filter((m) => m.pid !== said && pids.includes(m.pid) && isPartOfName(m.name, key)), at).toEqual([]);
        if (column === 'in_place') expect(holders.filter((m) => pids.includes(m.pid)), at).toHaveLength(1);
        helped += 1;
      }
    }
    // One hidden footballer, a pool of all: no list of right answers, so nothing is his only there.
    if (/Clues|Career|Pass Chain/.test(game)) expect(helped).toBe(0);
    else expect(helped).toBeGreaterThan(0);
  });

  it('what a game says without a list it says with one: which one, the surname, somebody else, already used', () => {
    const verdicts: Record<string, (text: string, by: By) => unknown> = {
      'Pass Chain': (text, by) => resolvePassChainPlayer(pool, text, { links: (row) => pids.includes(row.id) }, by),
      'Top 10': (text) => judge(directory, pids, new Set([1]), text),
      Darts: (text) => readDart(board, new Set([pids[1]!]), 501, text, null),
      'Name Chain': (text) => chain(world, new Set([pids[1]!]), 'O', text),
      'a list': (text, by) => readName(nameList(some.map((i) => ({ pid: men[i]!.pid, names: [men[i]!.name] })), { people: true }), text, by, { whole: true }),
    };
    const nothing = (said: unknown): boolean => { const v = said as Record<string, unknown>; return v.verdict === 'unknown' || v.kind === 'unknown' || (v.row === null && v.why === null); };
    const [, inPlace] = lists[1]!;
    for (const [game, read] of Object.entries(verdicts)) for (const m of men) for (const plainText of [...m.name.split(' '), m.name]) for (const text of [plainText, ...spaced(plainText)]) {
      installFootballerNames(without);
      const before = read(text, without);
      installFootballerNames(inPlace);
      if (!nothing(before)) expect(read(text, inPlace), `${game} "${text}"`).toEqual(before);
    }
  });

  it('Pass Chain asks for the surname though one of the two is used, and Name Chain keeps whom it read', () => {
    const two = [man('a', 'Jobo Tavik', 90), man('b', 'Jobo Tashan', 80), man('c', 'Doro Silvan', 88), man('d', 'Tilo Silvan', 90)];
    const small = buildUniverse('rel', two);
    const by = footballerNamesOf(small, null, { spellings: spellingsOf('v', [{ pid: 'a', spellings: [], in_place: ['jobo'] }, { pid: 'd', spellings: ['silvann'] }]) });
    const bare = footballerNamesOf(small, null, { spellings: spellingsOf('v', []) });
    const rows = two.map((m) => ({ id: m.pid, normalized_aliases: [m.name.toLowerCase()] }));
    for (const text of ['jobo', 'jo bo', 'j.o.b.o']) {
      const step = { links: () => true, used: (row: { id: string }) => row.id === 'b' };
      expect(resolvePassChainPlayer(rows, text, step, by), text).toEqual(resolvePassChainPlayer(rows, text, step, bare));
      installFootballerNames(by);
      expect(chain(small, new Set(), 'J', text).verdict, text).toBe('unknown');
    }
    expect(chain(small, new Set(), 'D', 'Silvann')).toEqual({ verdict: 'ok', pid: 'c' });
  });
});

describe('a slip of a club', () => {
  const club = (eid: string, name: string, aliases: string[] = []): TenableEntity => ({ eid, name, known: name, fame: 50, aliases, qualifier: null });
  const all = buildDirectory('club', 'rel', [club('ma', 'Marvenal', ['The Quills']), club('mo', 'Marvenol'), club('do', 'Dostrova'), club('qu', 'Quellhaven FC', ['Quellhavon'])]);
  const list = nameList(['Marvenal', 'Dostrova', 'Quellhaven'].map((name) => ({ names: [name] })));
  const read = (text: string) => { const r = readName(list, text, plain); return r.kind === 'one' ? r.index : null; };
  beforeEach(() => installTeamNames('club', teamNamesOf(all)[0]!));
  afterEach(() => installTeamNames('club', null));

  it('is never another real club, however near its name is', () => {
    expect(read('Marvenol')).toBeNull();
    expect(read('FC Marvenol')).toBeNull();
    installTeamNames('club', null);
    expect(read('Marvenol')).toBe(0);
  });
  it('is still that club when nobody is called so, and its own other name always is', () => {
    expect(read('Marvenla')).toBe(0);
    expect(read('Dostorva')).toBe(1);
    expect(read('Quellhavon')).toBe(2);
  });
});


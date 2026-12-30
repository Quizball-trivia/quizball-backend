import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolvePassChainPlayer } from '../../src/modules/daily-challenges/pass-chain.resolve.js';
import { isPartOfName, listedInPlace, listedSpelling } from '../../src/modules/name-reader/listed-spelling.js';
import { compact, normalizeAnswer } from '../../src/modules/name-reader/name-text.js';
import { fuzzyMatchesAnswer, matchesName, matchesUnseenName } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { readCountdown } from '../../src/modules/daily-challenges/verified/countdown.read.js';
import { namesFootballer } from '../../src/modules/name-reader/accepted-answer.js';
import { idxOf } from '../../src/modules/room/games/football-treble/football-treble.room.js';
import { readGuess } from '../../src/modules/room/games/football-treble/engine/board.rules.js';
import { countdownMatchV2, matchAnswerV2 } from '../../src/realtime/possession-answer-matching.js';
import { isAcceptedGuess } from '../../src/modules/pistas/pistas.normalize.js';
import { judge as chain } from '../../src/modules/room/games/name-chain/name-chain.core.js';
import { resolveSquadSpinAnswer } from '../../src/modules/squad-spin/squad-spin.resolver.js';
import { matchAnswer, type UltimoCategory } from '../../src/modules/ultimo/ultimo.match.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildRussianIndex, buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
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

  it('is him whoever off the list is called so: by first name, by surname, or by all of his name', () => {
    expect(readName(listOf('mine', 'dov'), 'Olo', plain).kind).not.toBe('one');
    expect(whole(listOf('mine', 'dov'), 'Olo')).toMatchObject({ kind: 'one', index: 0 });
    // Also when it is listed as another man's everywhere.
    const his = listed([{ pid: 'mine', spellings: [], in_place: ['xyzo'] }, { pid: 'dov', spellings: ['xyzo'], in_place: [] }]);
    expect(whole(listOf('mine', 'star'), 'xyzo', his)).toMatchObject({ kind: 'one', index: 0 });
  });

  it('is nobody new when another man of the list is called so, by first name, surname or all of his name, or has it everywhere', () => {
    for (const other of ['star', 'other', 'alone']) {
      for (const list of [listOf('mine', other), listOf(other, 'mine', 'dov')]) expect(whole(list, 'Olo'), other).toEqual(readName(list, 'Olo', plain));
    }
    const his = listed([{ pid: 'mine', spellings: [], in_place: ['xyzo', 'zyxo'] }, { pid: 'dov', spellings: ['xyzo'], in_place: ['zyxo'] }]);
    for (const text of ['xyzo', 'zyxo']) expect(whole(listOf('mine', 'dov'), text, his), text).not.toMatchObject({ kind: 'one', index: 0 });
  });

  it('is nobody new when the other man is called so only in the release, or only by the sound of his Latin name', () => {
    const more = buildUniverse('rel', [...ROWS, { ...man('nick', 'Saro Velmar', 60), aliases: ['Quillo'] }]);
    const by = footballerNamesOf(more, null, { spellings: spellingsOf('v5', [{ pid: 'mine', spellings: [], in_place: ['quillo'] }]) });
    const two = nameList([{ names: ['Olo Varnik'] }, { names: ['Saro Velmar'] }], { people: true });
    expect(whole(two, 'quillo', by)).not.toMatchObject({ index: 0 });
    expect(whole(nameList([{ names: ['Olo Varnik'] }, { names: ['Pim Dovarel'] }], { people: true }), 'quillo', by)).toMatchObject({ kind: 'one', index: 0 });
  });

  it('is nobody new when the release alone says so: in a middle word of an alias, in his Russian name, or in the spelling list beside a star of that name', () => {
    const rows = [...ROWS, { ...man('quarno', 'Saro Velmar', 60), aliases: ['Saro Quarno Velmar'] }, man('star2', 'Wuxo', 99)];
    const world = buildUniverse('rel', rows);
    const russian = buildRussianIndex('ru', [man('quarno', 'Саро Жужело', 60)]);
    const by = footballerNamesOf(world, null, { russian: () => russian, spellings: spellingsOf('v8', [{ pid: 'mine', spellings: [], in_place: ['quarno', 'жужело', 'wuxo'] }, { pid: 'quarno', spellings: ['wuxo'], in_place: [] }]) });
    const two = (pid: string) => nameList([{ pid: 'mine', names: ['Olo Varnik'] }, { pid, names: [world.player(pid)!.name] }], { people: true });
    for (const text of ['quarno', 'Жужело', 'wuxo']) {
      expect(whole(two('dov'), text, by), text).toMatchObject({ kind: 'one', index: 0 });
      expect(whole(two('quarno'), text, by), text).not.toMatchObject({ kind: 'one', index: 0 });
    }
  });

  // "Olo" and "Tavik" as they are written by ear.
  const SCRIPTS = { Georgian: ['ოლო', 'ტავიკი'], Russian: ['оло', 'тавик'], Greek: ['ολο', 'ταβικ'], Arabic: ['اولو', 'تافيك'] } as const;
  it.each(Object.entries(SCRIPTS))('%s: his where nobody else of the list is called so, though they are written in Latin letters only', (_, texts) => {
    const by = { ...listed([{ pid: 'mine', spellings: [], in_place: [...texts] }]), arabic: () => true, russian: () => true };
    const read = (list: ReturnType<typeof nameList>, text: string) => whole(list, text, by);
    // The same after a text that mixes two alphabets, whichever a server reads first.
    const mixed = { ...listed([{ pid: 'mine', spellings: [], in_place: [...texts, `o${texts[0]}`] }]), arabic: () => true, russian: () => true };
    const list = listOf('mine', 'star');
    whole(list, `o${texts[0]}`, mixed);
    expect(whole(list, texts[0], mixed)).toEqual(whole(listOf('mine', 'star'), texts[0], mixed));
    const tavik = nameList([{ pid: 'mine', names: ['Olo Varnik'] }, { names: ['Zevo Tavik'] }], { people: true });
    expect(read(listOf('mine', 'dov'), texts[0])).toMatchObject({ kind: 'one', index: 0 });
    expect(read(listOf('mine', 'dov'), texts[1])).toMatchObject({ kind: 'one', index: 0 });
    for (const other of ['star', 'other', 'alone']) expect(read(listOf('mine', other), texts[0]), other).not.toMatchObject({ index: 0 });
    expect(read(tavik, texts[1])).not.toMatchObject({ index: 0 });
  });

  it('waits for the names of its script and for the clubs, so that every server says the same', () => {
    const texts = { arabic: SCRIPTS.Arabic[0], russian: SCRIPTS.Russian[0], greek: SCRIPTS.Greek[0] };
    const by = listed([{ pid: 'mine', spellings: [], in_place: [...Object.values(texts), 'olik'] }]);
    const said = (names: Partial<typeof by>, text: string) => whole(listOf('mine', 'dov'), text, { ...by, arabic: () => true, russian: () => true, ...names });
    for (const text of Object.values(texts)) expect(said({}, text), text).toMatchObject({ kind: 'one', index: 0 });
    expect(said({ arabic: () => false }, texts.arabic)).not.toHaveProperty('how');
    expect(said({ russian: () => false }, texts.russian)).not.toHaveProperty('how');
    expect(said({ pending: (text) => text === texts.greek }, texts.greek)).not.toHaveProperty('how');
    expect(said({ russian: () => false, arabic: () => false }, 'olik')).toMatchObject({ kind: 'one', index: 0 });
    installTeamNames('club', null);
    expect(said({}, 'olik')).not.toHaveProperty('how');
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

  it('Played for Both and Squad Spin take it though another right answer is called so: whoever is meant, it is right', () => {
    installFootballerNames(plain);
    const [bare, spin] = [universe.pickAmong('Olo', ['mine', 'star']), (by: typeof names) => resolveSquadSpinAnswer('Olo', [], [{ id: 'mine', name_en: 'Olo Varnik' }, { id: 'other', name_en: 'Teo Olo' }], by).playerId];
    installFootballerNames(names);
    // Only a first name, or one the surname of which is missing.
    expect(bare).toBeNull();
    expect(universe.pickAmong('Olo', ['mine', 'dov'])).toBe('mine');
    expect(universe.pickAmong('Olo', ['star', 'mine'])).toBe('mine');
    expect(universe.pickAmong('Olo', ['dov'])).toBeNull();
    expect(spin(names)).toBe(spin(plain));
    const star = (by: typeof names) => resolveSquadSpinAnswer('Olo', [], [{ id: 'star', name_en: 'Olo Brandvik' }, { id: 'mine', name_en: 'Olo Varnik' }], by).playerId;
    expect([star(plain), star(names)]).toEqual([null, 'mine']);
    const two = listed([{ pid: 'mine', spellings: [], in_place: ['xyzo'] }, { pid: 'dov', spellings: ['zzz'], in_place: ['xyzo'] }]);
    installFootballerNames(two);
    expect(universe.pickAmong('xyzo', ['mine', 'dov'])).toBe('dov');
  });

  it('Darts scores him in the category, and reads the text as before where he is not in it', () => {
    const directory = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    const board = (eid: string, covered = ROWS.map((r) => r.pid)): Board => ({ directory, coverage: new Set(covered), entries: entriesOf({ entries: [{ eid, value: 20 }] }) });
    const read = (b: Board, used: string[] = [], text = 'olik') => readDart(b, new Set(used), 501, text, null);
    installFootballerNames(plain);
    expect(read(board('mine'), [], 'Olo')).toMatchObject({ free: false, value: null });
    const both = { ...board('mine'), entries: entriesOf({ entries: [{ eid: 'mine', value: 20 }, { eid: 'other', value: 30 }] }) };
    const before = [read(both, [], 'Olo'), read(both, ['other'], 'Olo'), read(board('star'), [], 'Olo')];
    expect(read(board('mine'))).toMatchObject({ free: true });
    installFootballerNames(names);
    expect(read(board('mine'))).toMatchObject({ free: false, eid: 'mine', value: 20 });
    expect(read(board('dov'))).toMatchObject({ free: true });
    // A bad slip of another man of the category, which a room does not know by itself: it may be him.
    installFootballerNames(listed([{ pid: 'mine', spellings: [], in_place: ['dofarell'] }]));
    expect(read(board('mine'), [], 'dofarell')).toMatchObject({ eid: 'mine' });
    expect(read({ ...board('mine'), entries: entriesOf({ entries: [{ eid: 'mine', value: 20 }, { eid: 'dov', value: 30 }] }) }, [], 'dofarell')).not.toMatchObject({ eid: 'mine' });
    installFootballerNames(names);
    // Said again it is nobody else, and free.
    expect(read(board('mine'), ['mine'])).toEqual({ free: true, verdict: 'repeat', eid: 'mine' });
    expect(read(board('mine', ['dov']))).toMatchObject({ free: true });
    // It would have cost the dart as somebody who is not in the category; a man in it who is called so stops it, thrown or not.
    expect(read(board('mine'), [], 'Olo')).toMatchObject({ free: false, eid: 'mine', value: 20 });
    expect([read(both, [], 'Olo'), read(both, ['other'], 'Olo'), read(board('star'), [], 'Olo')]).toEqual(before);
    // Somebody outside the category thrown before does not take the text from him.
    expect(read(board('mine'), ['alone'], 'Olo')).toMatchObject({ free: false, eid: 'mine', value: 20 });
  });

  it('Darts waits where the text may mean a known man whose numbers we lack, and counts him as if his name were typed', () => {
    const rows = [...ROWS, man('known', 'Xyzo', 60), man('hardly', 'Quazo', 5)];
    const directory = people('player', rows.map((r) => [r.pid, r.name, r.fame]));
    const by = footballerNamesOf(buildUniverse('rel', rows), null, { spellings: spellingsOf('v6', [{ pid: 'mine', spellings: [], in_place: ['xyzo', 'quazo', 'olik'] }]) });
    installFootballerNames(by);
    const read = (text: string, value: number, coverage = ['mine'], remaining = 501) =>
      readDart({ directory, coverage: new Set(coverage), entries: entriesOf({ entries: [{ eid: 'mine', value }] }) }, new Set(), remaining, text, null);
    expect(read('Xyzo', 20)).toEqual({ free: true, verdict: 'uncovered', eid: 'known' });
    for (const text of ['X-yzo', 'x y z o']) expect(read(text, 20), text).not.toMatchObject({ eid: 'mine' });
    expect(read('Quazo', 20)).toMatchObject({ free: false, eid: 'mine', value: 20 });
    // As typed it is a man outside the category whose numbers we have, in one word the one whose we lack.
    const apart = [...rows, man('apart', 'Xy Zo', 60)];
    const there: Board = { directory: people('player', apart.map((r) => [r.pid, r.name, r.fame])), coverage: new Set(['mine', 'apart']), entries: entriesOf({ entries: [{ eid: 'mine', value: 20 }] }) };
    installFootballerNames(footballerNamesOf(buildUniverse('rel', apart), null, { spellings: spellingsOf('v6', [{ pid: 'mine', spellings: [], in_place: ['xyzo', 'quazo', 'olik'] }]) }));
    expect(readDart(there, new Set(), 20, 'Xy-zo', null)).not.toMatchObject({ eid: 'mine' });
    installFootballerNames(by);
    // With his numbers he is known not to be in the category.
    expect(read('Xyzo', 20, ['mine', 'known'])).toMatchObject({ free: false, eid: 'mine', value: 20 });
    // Too much for a dart, and more than is left.
    for (const [value, remaining] of [[200, 501], [60, 20]] as const) expect(read('olik', value, ['mine'], remaining)).toEqual(read('Olo Varnik', value, ['mine'], remaining));
  });

  it('is nobody when it is a club\'s or a country\'s own name, or for two men of the question; Darts waits for the clubs', () => {
    const directory = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    const board: Board = { directory, coverage: new Set(ROWS.map((r) => r.pid)), entries: entriesOf({ entries: [{ eid: 'mine', value: 20 }, { eid: 'dov', value: 30 }] }) };
    const read = (text: string) => readDart(board, new Set(), 501, text, null);
    const list = listed([{ pid: 'mine', spellings: [], in_place: ['olik', 'xyzo', 'peru', 'oddmere', 'fc oddmere', 'oddmere fc'] }, { pid: 'dov', spellings: ['xyzo'], in_place: [] }]);
    installFootballerNames(list);
    for (const text of ['xyzo', 'peru', 'Oddmere']) {
      expect(whole(listOf('mine', 'dov'), text, list), text).not.toMatchObject({ kind: 'one', index: 0 });
      expect(read(text), text).not.toMatchObject({ eid: 'mine' });
      expect(judge(directory, ['mine', 'dov'], new Set(), text), text).not.toMatchObject({ eid: 'mine' });
    }
    // His only here for two men of the question, one of whom has it everywhere: it is that one's.
    const two = listed([{ pid: 'mine', spellings: [], in_place: ['olik', 'xyzo'] }, { pid: 'dov', spellings: ['xyzo'], in_place: ['xyzo'] }]);
    installFootballerNames(two);
    expect(judge(directory, ['mine', 'dov'], new Set(), 'xyzo')).not.toMatchObject({ eid: 'mine' });
    installFootballerNames(list);
    // Spaces say no more than the plain text.
    for (const text of ['pe ru', 'odd mere', 'p e r u', 'fcoddmere', 'OddmereFC', 'FC Oddmere']) {
      expect(read(text), text).not.toMatchObject({ eid: 'mine' });
      expect(judge(directory, ['mine', 'dov'], new Set(), text), text).not.toMatchObject({ eid: 'mine' });
    }
    expect(read('olik')).toMatchObject({ eid: 'mine', value: 20 });
    installTeamNames('club', null);
    expect(read('olik')).toMatchObject({ free: true, verdict: 'unknown' });
  });

  it('a list takes it for a footballer and for a coach', () => {
    installFootballerNames(names);
    const players = people('player', ROWS.map((r) => [r.pid, r.name, r.fame]));
    expect(judge(players, ['dov', 'mine'], new Set(), 'olik')).toMatchObject({ kind: 'right', eid: 'mine' });
    expect(judge(players, ['dov', 'mine'], new Set([1]), 'olik')).toEqual({ kind: 'repeat', slot: 1, eid: 'mine' });
    // It would cost a life as somebody off the list; a man on the list who is called so stops it, found or not.
    expect(judge(players, ['dov', 'mine'], new Set(), 'Olo')).toMatchObject({ kind: 'right', eid: 'mine' });
    expect(judge(players, ['dov', 'mine'], new Set(), 'Olo', null, new Set(['alone']))).toMatchObject({ kind: 'right', eid: 'mine' });
    expect(judge(players, ['dov', 'mine'], new Set(), 'Olo', 'alone')).toEqual({ kind: 'wrong', eid: 'alone' });
    installFootballerNames(plain);
    expect(judge(players, ['dov', 'mine'], new Set(), 'Olo')).toEqual({ kind: 'wrong', eid: 'alone' });
    const before = [new Set<number>(), new Set([0]), new Set([1])].map((found) => judge(players, ['other', 'mine'], found, 'Olo'));
    installFootballerNames(names);
    expect([new Set<number>(), new Set([0]), new Set([1])].map((found) => judge(players, ['other', 'mine'], found, 'Olo'))).toEqual(before);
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

  it('is not him where a man of that whole name is an answer too, however many words it has', () => {
    const long = buildUniverse('rel', [...ROWS, man('long', 'Pim Jo De La Dovarel', 20)]);
    const by = footballerNamesOf(long, null, { spellings: spellingsOf('v4', [{ pid: 'mine', spellings: [], in_place: ['pim jo de la dovarel'] }]) });
    installFootballerNames(by);
    const at = (...men: Array<[string, string]>) => { const read = whole(nameList(men.map(([pid, name]) => ({ pid, names: [name] })), { people: true }), 'Pim Jo De La Dovarel', by); return read.kind === 'one' ? men[read.index]![0] : null; };
    expect(at(['mine', 'Olo Varnik'], ['long', 'Pim Jo De La Dovarel'])).toBe('long');
    // Listed by a shorter name.
    expect(at(['mine', 'Olo Varnik'], ['long', 'Pim Dovarel'])).not.toBe('mine');
    expect(at(['mine', 'Olo Varnik'], ['star', 'Olo Brandvik'])).toBe('mine');
  });

  it('Tic Tac Toe takes it for a right answer, and changes nothing about a text that names somebody', () => {
    const { say } = square();
    expect(say(['g-mine', 'g-dov'], 'olik', plain).outcome).toBe('wrong');
    expect(say(['g-mine', 'g-dov'], 'olik')).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(say(['g-mine', 'g-dov'], 'olik', names, ['g-mine']).outcome).toBe('already_used');
    expect(say(['g-dov'], 'olik').outcome).toBe('wrong');
    // Known outside the square: it was refused as his.
    expect(say(['g-mine', 'g-dov'], 'Olo', plain).outcome).toBe('wrong');
    expect(say(['g-mine', 'g-dov'], 'Olo')).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(say(['g-mine', 'g-alone'], 'Olo')).toEqual(say(['g-mine', 'g-alone'], 'Olo', plain));
    // One who has it everywhere is played already: he may be meant again, so more is asked for.
    const shared = listed([{ pid: 'mine', spellings: [], in_place: ['xyzo'] }, { pid: 'dov', spellings: ['xyzo'], in_place: [] }]);
    expect(say(['g-mine', 'g-star'], 'xyzo', shared)).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(say(['g-mine', 'g-dov'], 'xyzo', shared, ['g-dov']).outcome).not.toBe('correct');
    // Also when a famous man outside the square has the name.
    const famous = listed([{ pid: 'mine', spellings: [], in_place: ['olo'] }, { pid: 'dov', spellings: ['olo'], in_place: [] }]);
    expect(say(['g-mine', 'g-dov'], 'Olo', famous, ['g-dov']).outcome).not.toBe('correct');
  });

  it('Tic Tac Toe: another right answer of that name does not stop it, one who is played already asks for more', () => {
    const { say } = square();
    expect(say(['g-star', 'g-mine'], 'Olo')).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(say(['g-star', 'g-mine'], 'Olo', names, ['g-star']).outcome).toBe('ambiguous');
    expect(say(['g-star', 'g-mine'], 'Olo', names, ['g-star', 'g-mine']).outcome).toBe('already_used');
    // Played, but not right for this square: he cannot be meant.
    expect(say(['g-mine'], 'Olo', names, ['g-star'])).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    const georgian = listed([{ pid: 'mine', spellings: [], in_place: ['ოლო'] }]);
    expect(say(['g-star', 'g-mine'], 'ოლო', georgian, ['g-star']).outcome).toBe('ambiguous');
  });

  it('Tic Tac Toe knows him by the id the release has for him, whoever has the same name', () => {
    const rows = [...ROWS, man('twin', 'Olo Varnik', 20)];
    const ids = { ...names, inPlace: (text: string) => names.inPlace!(text).map((pid) => `g-${pid}`), player: (pid: string) => { const his = names.player!(pid.replace(/^g-/, '')); return his && { ...his, pid }; } };
    expect(square(rows).say(['g-mine'], 'olik', ids)).toMatchObject({ outcome: 'correct', playerId: 'g-mine' });
    expect(square(rows).say(['g-twin'], 'olik', ids).outcome).toBe('wrong');
  });

  it('a game with one right answer takes it for him alone, and says nothing else of it than without the list', () => {
    const [him, another] = [['Olo Varnik'], ['Pim Dovarel']];
    const right: Record<string, (accepted: string[], text: string, by: typeof names) => boolean> = {
      'Football Clues': (accepted, text, by) => isAcceptedGuess(accepted, text, by),
      'Career Path': (accepted, text, by) => fuzzyMatchesAnswer(text, accepted, { names: by }),
      'Card Detective': (accepted, text, by) => matchesName(text, accepted, by),
      'Kick Off': (accepted, text, by) => matchAnswerV2(text, accepted, by) !== null,
    };
    for (const [game, read] of Object.entries(right)) for (const text of game === 'Kick Off' ? ['olik'] : ['olik', 'Olo']) {
      expect(read(him, text, plain), `${game} "${text}"`).toBe(false);
      expect(read(him, text, names), `${game} "${text}"`).toBe(true);
      expect(read(another, text, names), `${game} "${text}"`).toBe(false);
    }
    // One of several answers is not the only man it can mean.
    expect(namesFootballer('olik', him, names)).toBe(true);
    expect(namesFootballer('olik', him, names, { only: false })).toBe(false);
    installFootballerNames(listed([{ pid: 'mine', spellings: [], in_place: ['junior'] }]));
    const list = { kind: 'countdown', answerGroups: [him, ['Zevo Quillon Junior']].map((acceptedAnswers, i) => ({ id: `k${i}`, display: {}, acceptedAnswers })) };
    expect(countdownMatchV2(list as never, 'Junior', new Set())?.id).not.toBe('k0');
  });

  it('of two men with the same whole name it is only the one the hidden answer is of', () => {
    const by = footballerNamesOf(buildUniverse('rel', [...ROWS.map((r) => (r.pid === 'mine' ? { ...r, aliases: ['Olo', 'Varnik'] } : r)), { ...man('twin', 'Olo Varnik', 44), aliases: ['Olo Varnik Junior'] }]), null, { spellings: spellingsOf('v8', [{ pid: 'mine', spellings: [], in_place: ['olik'] }, { pid: 'twin', spellings: [], in_place: ['zuk'] }]) });
    const read = (text: string, ...accepted: string[]) => [namesFootballer(text, accepted, by), isAcceptedGuess(accepted, text, by)];
    expect(read('zuk', 'Olo Varnik', 'Olo Varnik Junior')).toEqual([true, true]);
    expect(read('olik', 'Olo Varnik', 'Olo Varnik Junior')).toEqual([false, false]);
    // A shorter name says nothing of who he is, whoever the release has it for.
    for (const short of [['Olo'], ['Varnik'], ['Olo', 'Varnik']]) expect([read('olik', 'Olo Varnik', 'Olo Varnik Junior', ...short), read('zuk', 'Olo Varnik', 'Olo Varnik Junior', ...short)], short.join()).toEqual([[false, false], [true, true]]);
    // Without a name in Latin letters nobody is told apart, loaded or not.
    for (const text of ['zuk', 'olik']) expect(read(text, 'Оло Варник', 'Оло Варник Джуниор'), text).toEqual([false, false]);
    // Which of the two cannot be told.
    for (const text of ['zuk', 'olik']) expect(read(text, 'Olo Varnik'), text).toEqual([false, false]);
  });

  it('Who Am I does not take it when a clue has said it', () => {
    const by = listed([{ pid: 'mine', spellings: [], in_place: ['zuk', 'olik'] }]);
    const read = (text: string, ...clues: string[]) => matchesUnseenName(text, ['Olo Varnik'], 'Olo Varnik', clues, { names: by });
    for (const text of ['Zuk', 'Olik']) {
      expect(read(text, 'He won three cups'), text).toBe(true);
      expect(read(text, `They call him ${text}`), text).toBe(false);
      // However it is written: the list knows one form only.
      for (const same of [text.toLowerCase(), `${text[0]}-${text.slice(1)}`, text.split('').join(' ')]) expect(read(same, `They call him ${text}`), same).toBe(false);
    }
  });

  it('Who Am I does not take it either when the clue bends it or says it in other letters', () => {
    const by = listed([{ pid: 'mine', spellings: [], in_place: ['heron', 'ჰერონ', 'олик'] }]);
    const read = (text: string, clue: string) => matchesUnseenName(text, ['Olo Varnik'], 'Olo Varnik', [clue], { names: by });
    for (const [text, clue] of [['ჰე-რონ', 'მას ჰერონს ეძახიან'], ['He-ron', 'მას ჰერონს ეძახიან'], ['О-лик', 'Его называли Оликом'], ['олик', 'Его называли Оликом']] as const) expect(read(text, clue), text).toBe(false);
    expect(read('He-ron', 'He won three cups')).toBe(true);
  });

  it('Countdown takes it, but not while it starts another answer, and never for one that is found', () => {
    const groups = [['Olo Varnik'], ['Pim Dovarel'], ['Zevo Quillon']].map((acceptedAnswers, i) => ({ id: `a${i}`, acceptedAnswers }));
    const by = footballerNamesOf(buildUniverse('rel', [...ROWS, man('q', 'Zevo Quillon', 40)]), null, { spellings: spellingsOf('v7', [{ pid: 'mine', spellings: [], in_place: ['olik', 'quill', 'qui'] }]) });
    expect(readCountdown('olik', groups, [], plain)).toBeNull();
    expect(readCountdown('olik', groups, [], by)).toBe('a0');
    expect(readCountdown('olik', groups, ['a0'], by)).toBeNull();
    expect(readCountdown('oli', groups, [], by)).toBeNull();
    expect(readCountdown('quill', groups, [], by)).toBe('a2');
    expect(readCountdown('quill', groups, ['a2'], by)).toBeNull();
    // Two answers start so: which one is not said yet.
    const two = [...groups, { id: 'a3', acceptedAnswers: ['Saro Quillan'] }];
    for (const text of ['qui', 'quill']) expect(readCountdown(text, two, [], by), text).toBeNull();
    // A list of clubs has no footballer in it.
    expect(readCountdown('olik', ['Oddmere Rovers', 'Real Vellmora'].map((name, i) => ({ id: `c${i}`, acceptedAnswers: [name] })), [], by)).toBeNull();
  });

  it('Football Treble takes it on a card of footballers, where nobody else on the card is called so', () => {
    installFootballerNames(names);
    const card = (id: string, ...men: string[]) => ({ id, kind: 'list' as const, prompt: {} as never, need: 1, accepted: men.map((name) => [name]) });
    const cards = [card('one', 'Pim Dovarel', 'Olo Varnik'), card('two', 'Olo Brandvik', 'Olo Varnik'), card('none', 'Pim Dovarel', 'Teo Olo')];
    const idx = idxOf({ leagues: [], players: [], scouting: [], challenges: cards });
    expect(cards.map((c) => readGuess(idx, c, 'olik'))).toEqual([1, 1, null]);
    const first = cards.map((c) => readGuess(idx, c, 'Olo'));
    expect(first[0]).toBe(1);
    installFootballerNames(plain);
    expect(cards.slice(1).map((c) => readGuess(idx, c, 'Olo'))).toEqual(first.slice(1));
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
  it('everywhere: asks for one form only, and the game must make nothing of the text nor of that form', () => {
    const everywhere = listed([{ pid: 'mine', spellings: ['olo', 'olik', 'zu'], in_place: [] }]);
    const ask = (given: string, said: Record<string, boolean> = {}, called: string[] = [], mine = ['him']) => listedSpelling(everywhere, given, { unread: (text) => said[text] ?? true, mine: () => mine, called: (key) => (key === 'olik' ? called : ['nobody asked for this form']) });
    for (const text of ['olik', 'O. LIK', 'ol-ik', ' o l i k ']) expect(ask(text), text).toBe('him');
    expect(ask('ol ik', { 'ol ik': false })).toBeNull();
    expect(ask('ol ik', { olik: false })).toBeNull();
    expect(ask('olik', {}, ['him'])).toBe('him');
    expect(ask('olik', {}, ['him', 'another'])).toBeNull();
    expect(ask('olik', {}, [], ['him', 'another'])).toBeNull();
    expect(ask('olik', {}, [], [])).toBeNull();
    // Two letters, and all of another footballer's name.
    for (const text of ['zu', 'z u', 'olo', 'o lo']) expect(ask(text), text).toBeNull();
    // What is his only in his own question is nobody's here.
    expect(listedSpelling(names, 'olik', { unread: () => true, mine: () => ['him'], called: () => [] })).toBeNull();
  });
  it('in place: asks for one form only, and only another man of the question stops it', () => {
    const ask = (given: string, others: string[] | null = [], mine = ['him']) => listedInPlace(names, given, { mine: () => mine, ...(others ? { others: (key: string) => (['olik', 'olo'].includes(key) ? others : ['nobody asked for this form']) } : {}) });
    for (const text of ['olik', 'O. LIK', 'ol-ik', ' o l i k ', 'olo', 'O lo']) {
      expect(ask(text), text).toEqual(['him']);
      expect(ask(text, ['him']), text).toEqual(['him']);
      expect(ask(text, ['him', 'another']), text).toEqual([]);
      expect(ask(text, [], ['him', 'another']), text).toEqual([]);
      expect(ask(text, null, ['him', 'another']), text).toEqual(['him', 'another']);
      expect(ask(text, [], []), text).toEqual([]);
    }
    for (const text of ['zu', 'z u', 'olikk', 'dovinho']) expect(ask(text), text).toEqual([]);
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
    const right = /Clues|Career/.test(game) ? [men[0]!.pid] : /Name Chain/.test(game) ? men.map((m) => m.pid) : pids;
    // Whoever is meant is right: only one played already stops it.
    const anyone = /Tic Tac Toe|Both|Spin/.test(game);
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
        // (Or the game knows the plain text by itself.)
        expect([null, said], at).toContain(ask(key, without));
        expect(holders.map((m) => m.pid), at).toContain(said);
        expect(key.length, at).toBeGreaterThanOrEqual(3);
        expect(right, at).toContain(said);
        if (!anyone) expect(men.filter((m) => m.pid !== said && right.includes(m.pid) && isPartOfName(m.name, key)), at).toEqual([]);
        if (column === 'in_place' && !anyone) expect(holders.filter((m) => right.includes(m.pid)), at).toHaveLength(1);
        helped += 1;
      }
    }
    // A pool of all: no list of right answers, so nothing is his only there.
    if (/Pass Chain/.test(game)) expect(helped).toBe(0);
    else expect(helped).toBeGreaterThan(0);
  });

  it('what a game says without a list it says with one, unless the text is listed for one man of the question and no other of it is called so', () => {
    const verdicts: Record<string, (text: string, by: By) => unknown> = {
      'Pass Chain': (text, by) => resolvePassChainPlayer(pool, text, { links: (row) => pids.includes(row.id) }, by),
      'Top 10': (text) => judge(directory, pids, new Set([1]), text),
      Darts: (text) => readDart(board, new Set([pids[1]!]), 501, text, null),
      'Name Chain': (text) => chain(world, new Set([pids[1]!]), 'O', text),
      'a list': (text, by) => readName(nameList(some.map((i) => ({ pid: men[i]!.pid, names: [men[i]!.name] })), { people: true }), text, by, { whole: true }),
    };
    const [, inPlace] = lists[1]!;
    let changed = 0;
    for (const [game, read] of Object.entries(verdicts)) for (const m of men) for (const plainText of [...m.name.split(' '), m.name]) for (const text of [plainText, ...spaced(plainText)]) {
      const at = `${game} "${text}"`;
      installFootballerNames(without);
      const before = read(text, without);
      installFootballerNames(inPlace);
      const said = read(text, inPlace) as { eid?: string; index?: number };
      if (JSON.stringify(said) === JSON.stringify(before)) continue;
      changed += 1;
      expect(game, at).not.toMatch(/Chain/);
      const key = compact(normalizeAnswer(text));
      const listedFor = men.filter((o, i) => pids.includes(o.pid) && texts(o, i).some((t) => compact(normalizeAnswer(t)) === key));
      expect(listedFor.map((o) => o.pid), at).toEqual([said.eid ?? pids[said.index!]]);
      expect(men.filter((o) => o !== listedFor[0] && pids.includes(o.pid) && isPartOfName(o.name, key)), at).toEqual([]);
    }
    expect(changed).toBeGreaterThan(0);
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


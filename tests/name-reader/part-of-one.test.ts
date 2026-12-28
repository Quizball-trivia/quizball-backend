import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FOOTBALLER_NAMES_LOADING, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { installTeamNames, teamWords } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, judge, loadTeamNames, teamNamesOf, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { matchAnswer, matchOpenAnswer, type UltimoCategory } from '../../src/modules/ultimo/ultimo.match.js';
import * as rules from '../../src/modules/ultimo/ultimo.rules.js';

// Invented clubs and countries only: the repository is public.
const E = (eid: string, name: string, aliases: string[] = [], fame = 50): TenableEntity => ({ eid, name, known: name, fame, aliases, qualifier: null });
const CLUBS = [
  E('ar', 'Astor Rovers FC', ['Astor', 'ასტორ როვერსი']), E('dr', 'Dalvia Rovers', ['დალვია როვერსი']), E('kr', 'Kelm Rovers'),
  E('rd', 'Real Dalvia', ['რეალ დალვია']), E('rl', 'Real Lissandra'), E('vel', 'FC Vellmora', ['ველმორა']), E('rv', 'Real Vellmora', ['რეალ ველმორა']), E('vn', 'Vellmora del Norte', ['ველმორა ნორტე']), E('hav', 'Haverin F.C.'), E('hs', 'Haverin Saints'),
  E('pin', 'Club Atlético Pinares'), E('pn', 'Pinares del Norte'), E('sil', 'Silmar City', ['The Mills']),
];
const RUSSIAN: Record<string, string> = { ar: 'Астор Роверс', dr: 'Далвия Роверс', kr: 'Кельм Роверс', rd: 'Реал Далвия', rl: 'Реал Лиссандра', vel: 'Велмора', rv: 'Реал Велмора', vn: 'Велмора дель Норте', hav: 'Хаверин', hs: 'Хаверин Сейнтс', pin: 'Пинарес', pn: 'Пинарес дель Норте', sil: 'Силмар Сити' };
const clubs = withRussian(buildDirectory('club', 'rel', CLUBS), buildDirectory('club', 'rel', CLUBS.map((c) => ({ ...c, name: RUSSIAN[c.eid], known: RUSSIAN[c.eid], aliases: [] })), 'cyrillic'));
const nations = buildDirectory('nation', 'rel', [E('ves', 'Vestria'), E('nv', 'North Vestria'), E('vs', 'Vestria del Sur'), E('ur', 'United Rovers Islands')]);
const on = (list: string[], text: string, found: number[] = [], paid?: Set<string>) => {
  const verdict = judge(clubs, list, new Set(found), text, null, paid);
  return verdict.kind === 'right' ? verdict.eid : verdict.kind;
};

describe('a word of a team\'s name on a fixed list', () => {
  it('is enough when exactly one open answer has it', () => {
    expect(on(['rd', 'vel', 'sil'], 'Real')).toBe('rd');
    expect(on(['rd', 'vel', 'sil'], 'silmar')).toBe('sil');
    expect(on(['rd', 'rl', 'sil'], 'Real')).toBe('unknown');
    expect(on(['rd', 'rl', 'sil'], 'Real', [0])).toBe('rl');
    expect(on(['rd', 'rl', 'sil'], 'Real', [0, 1])).toBe('unknown');
    expect(on(['ar', 'sil'], 'rovers')).toBe('ar');
    expect(on(['vel', 'sil'], 'real')).toBe('unknown');
  });

  it('counts with a club\'s abbreviation beside it, in Georgian with or without the ending, and in Russian', () => {
    expect(on(['rd', 'sil'], 'Real FC')).toBe('rd');
    expect(on(['rd', 'sil'], 'რეალი')).toBe('rd');
    expect(on(['rd', 'sil'], 'რეალ')).toBe('rd');
    expect(on(['rd', 'sil'], 'Реал')).toBe('rd');
    expect(on(['rd', 'rl'], 'Реал')).toBe('unknown');
  });

  it('never for words that say nothing, a part of a word, or a misspelt one', () => {
    for (const text of ['FC', 'club', 'AC', 'sc', 'football club', 'atletico', 'del', 'ea', 'rea', 'reel']) expect(on(['ar', 'vel', 'pin', 'pn', 'rd'], text)).not.toMatch(/^(ar|vel|pin|pn|rd)$/);
  });

  it('never for a word that is all of another team\'s name, listed or not', () => {
    expect(on(['vn', 'sil'], 'Vellmora')).toBe('wrong');
    expect(on(['vn', 'sil'], 'ველმორა')).toBe('wrong');
    expect(on(['vn', 'sil'], 'Велмора')).toBe('wrong');
    expect(on(['vel', 'vn'], 'Vellmora')).toBe('vel');
    expect(on(['vel', 'vn'], 'Vellmora', [0])).not.toBe('vn');
    expect(on(['hs', 'sil'], 'Haverin')).not.toBe('hs');
    // Everybody calls Club Atlético Pinares just that.
    expect(on(['pn', 'sil'], 'Pinares')).not.toBe('pn');
    expect(judge(nations, ['vs'], new Set(), 'Vestria').kind).toBe('wrong');
    expect(judge(nations, ['nv'], new Set(), 'North')).toMatchObject({ kind: 'right', eid: 'nv' });
  });

  it('an answer that also stands for another team has that one\'s words too', () => {
    const also = judge(nations, [{ eid: 'ves', also: ['ur'] }, 'nv'], new Set(), 'Rovers Islands');
    expect(also).toMatchObject({ kind: 'right', eid: 'ves' });
  });

  it('a wrong already paid for stays that wrong', () => {
    expect(on(['pn', 'sil'], 'Astor')).toBe('wrong');
    expect(on(['pn', 'sil'], 'Astor', [], new Set(['ar']))).toBe('wrong');
  });

  it('"Club Atlético Pinares" is Pinares, "Atlético Pinares" keeps its word', () => {
    expect(teamWords('Club Atlético Pinares')).toEqual(['pinares']);
    expect(teamWords('A.F.C. Haverin')).toEqual(['haverin']);
    expect(teamWords('Atlético Pinares')).toEqual(['atletico', 'pinares']);
  });
});

describe('what a better known team goes by', () => {
  const FAMOUS = [
    E('im', 'Orvan Milvara', ['Orvan', 'ორვანი'], 100), E('ip', 'Orvan Palmeda', ['ორვან პალმედა'], 64), E('mx', 'Milvara Rovers', [], 98),
    E('rk', 'Real Kestrin', ['Kestrin', 'Real'], 100), E('ak', 'Atlético Kestrin', [], 100), E('rs', 'Real Sovia', ['La Real'], 80),
    E('du', 'Dravos United', ['United'], 100), E('lu', 'Lomas United', ['United'], 86), E('ob', 'Obrin City', [], 60), E('sm', 'Palmeda Kelm', ['Obrin'], 20),
    E('vf', 'Verrin FC', [], 90), E('cv', 'CD Verrin', [], 30), E('fa', 'Kelm Albion', ['Falcons'], 80), E('fw', 'Falcons Wanderers', [], 100),
  ];
  const RU: Record<string, string> = { im: 'Орван Милвара', ip: 'Орван Палмеда' };
  const famous = withRussian(buildDirectory('club', 'f', FAMOUS), buildDirectory('club', 'f', FAMOUS.map((c) => ({ ...c, name: RU[c.eid] ?? c.name, known: RU[c.eid] ?? c.known, aliases: c.eid === 'im' ? ['Орван'] : [] })), 'cyrillic'));
  const said = (list: string[], text: string, found: number[] = []) => { const v = judge(famous, list, new Set(found), text); return v.kind === 'right' ? v.eid : v.kind; };
  const same = (n: string) => ({ es: n, en: n, ka: n, tr: n });
  const category = (...names: Array<[string, string[]?]>): UltimoCategory => ({ id: 'c', difficulty: 'easy', title: same('Lista inventada'), hint: same('Inventada'), answers: names.map(([n, aliases = []], i) => ({ id: `a${i}`, display: same(n), aliases })) });
  beforeEach(() => installTeamNames('club', teamNamesOf(famous)[0]));
  afterEach(() => installTeamNames('club', null));

  it('is that team, not a word of a lesser known one, in any script', () => {
    for (const text of ['Orvan', 'FC Orvan', 'el Orvan', 'ორვანი', 'ორვან', 'Орван']) {
      expect(said(['ip', 'ob'], text), text).toBe('wrong');
      expect(said(['im', 'ip'], text, [0]), text).toBe('repeat');
      expect(matchOpenAnswer(category(['Orvan Palmeda'], ['Obrin City']), text, []), text).toEqual({ kind: 'none' });
    }
    expect(said(['ip', 'ob'], 'Palmeda')).toBe('ip');
  });

  it('nor is an answer already said, by an alias only the list has', () => {
    const list = category(['Milvara Rovers', ['Kelmo']], ['Kelmo Atlantis'], ['Obrin City'], ['Lomas United'], ['Dravos United']);
    expect(matchOpenAnswer(list, 'Kelmo', [0])).toEqual({ kind: 'answer', index: 0 });
    expect(matchOpenAnswer(list, 'Atlantis', [0])).toEqual({ kind: 'answer', index: 1 });
  });

  it('once an answer is found, what it goes by is that one again', () => {
    expect(said(['sm', 'ob'], 'Obrin')).toBe('sm');
    expect(said(['sm', 'ob'], 'Obrin', [0])).toBe('repeat');
    const spaced = category(['Milvara Rovers', ['Red Bull']], ['Redbull Wanderers'], ['Obrin City'], ['Dravos United']);
    expect(matchOpenAnswer(spaced, 'Redbull', [0])).toEqual({ kind: 'answer', index: 0 });
    const article = category(['Al Doria'], ['Aldoria FC'], ['Obrin City'], ['Dravos United'], ['Lomas United'], ['Real Sovia']);
    expect(matchOpenAnswer(article, 'Aldoria', [0])).not.toEqual({ kind: 'answer', index: 1 });
  });

  it('a nickname is nobody else\'s word, however well known', () => {
    expect(said(['fw', 'ob'], 'Falcons')).not.toBe('fw');
    expect(matchOpenAnswer(category(['Falcons Wanderers'], ['Obrin City']), 'Falcons', [])).toEqual({ kind: 'none' });
  });

  it('an alias with its article is that team, not a better known one with the word', () => {
    expect(said(['rk', 'ob'], 'La Real')).not.toBe('rk');
    expect(said(['rk', 'rs'], 'La Real')).toBe('rs');
    expect(said(['rk', 'ob'], 'Real')).toBe('rk');
    expect(matchOpenAnswer(category(['Real Kestrin'], ['Obrin City']), 'La Real', [])).toEqual({ kind: 'none' });
  });

  it('stays a word of a team as well known, and of each of several that go by it', () => {
    expect(said(['ak', 'ob'], 'Kestrin')).toBe('ak');
    expect(said(['rk', 'ak'], 'Kestrin', [0])).toBe('ak');
    expect(said(['rs', 'ob'], 'Real')).toBe('wrong');
    expect(said(['rk', 'rs'], 'Real', [1])).toBe('rk');
    expect(said(['du', 'lu'], 'United', [0])).toBe('lu');
  });

  it('a hardly known team\'s alias takes no word from anybody', () => {
    expect(matchOpenAnswer(category(['Obrin City'], ['Lomas United']), 'Obrin', [])).toEqual({ kind: 'answer', index: 0 });
  });

  it('the answer\'s own whole name is not another team\'s', () => {
    expect(matchOpenAnswer(category(['Verrin FC'], ['Obrin City']), 'Verrin', [])).toEqual({ kind: 'answer', index: 0 });
    expect(matchOpenAnswer(category(['Verrin (ITA)', ['Verrin FC']], ['Obrin City']), 'Verrin', [])).toEqual({ kind: 'answer', index: 0 });
    expect(matchOpenAnswer(category(['Verrin FC'], ['Obrin City']), 'CD Verrin', [])).toEqual({ kind: 'none' });
    // Two go by "Falcons": the entry is only the one named so.
    installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [E('o', 'Verrin', ['Falcons'], 100), E('ov', 'Verrin Rovers', ['Falcons'], 50), E('oc', 'Obrin City')]))[0]);
    expect(matchOpenAnswer(category(['Verrin Rovers (ITA)', ['Verrin Rovers', 'Falcons']], ['Obrin City']), 'Verrin', [])).toEqual({ kind: 'none' });
    expect(matchOpenAnswer(category(['Verrin Wanderers'], ['Obrin City'], ['Lomas United']), 'Verrin', [])).toEqual({ kind: 'none' });
  });

  it('a name cut off after its article is unfinished', () => {
    const list = category(['Verrin FC'], ['Verrin del Norte'], ['Obrin City']);
    expect(matchOpenAnswer(list, 'Verrin del', [1])).toEqual({ kind: 'none' });
  });

  it('is read in steps, so a large release does not hold up the games', async () => {
    const large = buildDirectory('club', 'l', Array.from({ length: 900 }, (_, i) => E(`c${i}`, `Orvan ${i} Kelm`, [`Kelmo ${i}`], i % 100)));
    let turns = 0;
    let loading = true;
    const count = () => { turns += 1; if (loading) setImmediate(count); };
    setImmediate(count);
    const names = await loadTeamNames(large);
    loading = false;
    expect(turns).toBeGreaterThan(5);
    expect(teamNamesOf(large)[0]).toBe(names);
  });
});

describe('the same in Último en pie', () => {
  const same = (n: string) => ({ es: n, en: n, ka: n, tr: n });
  const answers = (...names: Array<[string, string[]?]>) => names.map(([name, aliases = []], i) => ({ id: `a${i}`, display: same(name), aliases }));
  const category = (list: UltimoCategory['answers']): UltimoCategory => ({ id: 'c', difficulty: 'easy', title: same('Lista inventada'), hint: same('Inventada'), answers: list });
  const c = category(answers(['Astor Rovers'], ['Dalvia Rovers'], ['Real Dalvia'], ['Real Vellmora'], ['Silmar City'], ['Vestria (selección)', ['Vestria']], ['Pinares del Norte'], ['Kelm Rovers']));
  beforeEach(() => { installTeamNames('club', teamNamesOf(clubs)[0]); installTeamNames('nation', teamNamesOf(nations)[0]); });
  afterEach(() => { installTeamNames('club', null); installTeamNames('nation', null); });

  it('the one still to be said', () => {
    expect(matchOpenAnswer(c, 'rovers', []).kind).toBe('ambiguous');
    expect(matchOpenAnswer(c, 'rovers', [0, 7])).toEqual({ kind: 'answer', index: 1 });
    expect(matchOpenAnswer(c, 'Silmar', [])).toEqual({ kind: 'answer', index: 4 });
    expect(matchAnswer(c, 'Silmar')).toEqual({ kind: 'none' });
    expect(matchOpenAnswer(c, 'Real Dalvia', [2])).toEqual({ kind: 'answer', index: 2 });
    expect(matchOpenAnswer(c, 'pinares', [])).toEqual({ kind: 'none' });
  });

  it('a national team among clubs is not what a word of its name means', () => {
    const mixed = category([...c.answers.slice(0, 5), { id: 'x', display: same('United Rovers Islands'), aliases: [] }]);
    expect(matchOpenAnswer(mixed, 'united', [])).toEqual({ kind: 'none' });
  });

  it('not on a list of people, nor before the clubs are loaded', () => {
    const people = category(answers(['Tomas Varnik'], ['Pim Farran'], ['Olo Gaspo'], ['Real Brava']));
    expect(matchOpenAnswer(people, 'tomas', [])).toEqual({ kind: 'none' });
    // Half of them are called like a club.
    installFootballerNames({ holders: (text) => (/^(tomas vellmora|pim astor|olo gaspo|real brava)$/i.test(text) ? [text] : []) });
    expect(matchOpenAnswer(category(answers(['Tomas Vellmora', ['Vellmora']], ['Pim Astor', ['Astor']], ['Olo Gaspo'], ['Real Brava'])), 'olo', []).kind).toBe('none');
    installFootballerNames(FOOTBALLER_NAMES_LOADING);
    expect(matchOpenAnswer(c, 'Silmar', []).kind).toBe('none');
    installFootballerNames(null);
    installTeamNames('club', null);
    expect(matchOpenAnswer(c, 'Silmar', [])).toEqual({ kind: 'none' });
  });

  it('a country is not a word of a club, nor a national team\'s name', () => {
    expect(matchOpenAnswer(category([...c.answers.slice(0, 5), { id: 'x', display: same('North Vestria Wanderers'), aliases: [] }]), 'North Vestria', [])).toEqual({ kind: 'none' });
  });

  it('a national team\'s name is no word of a club on Top 10 either', () => {
    const more = buildDirectory('club', 'rel2', [E('w', 'North Vestria Wanderers'), E('sil', 'Silmar City')]);
    expect(judge(more, ['w', 'sil'], new Set(), 'North Vestria').kind).not.toBe('right');
    expect(judge(more, ['w', 'sil'], new Set(), 'North')).toMatchObject({ kind: 'right', eid: 'w' });
  });

  it('a run credits it and goes on', () => {
    const s = rules.begin(rules.newState(), 0);
    const first = rules.answer(s, c, 'Silmar', 1_000);
    expect(first).toMatchObject({ result: 'ok', index: 4 });
    expect(rules.answer(first.state, c, 'Silmar', 2_000).result).toBe('wrong');
  });
});

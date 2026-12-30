import { describe, expect, it } from 'vitest';
import '../setup.js';

const { decideDoubt, placeOf, sameDoubt, sameFault, sameValue, smallNumber } = await import('../../src/modules/harness/harness.doubts.js');
const { agreed, dayTrouble } = await import('../../src/modules/harness/harness.doubts.fix.js');
const { bankWhole, dayWhole, showWhole, skyWhole, wholeText } = await import('../../src/modules/harness/harness.doubts.items.js');
const { dayOfItem, hasBegun, whyPerson, wordOf } = await import('../../src/modules/harness/harness.doubts.words.js');
const { dayView } = await import('../../src/modules/harness/harness.content-map.js');
const { GAME_SHELVES, questionLines } = await import('../../src/modules/harness/harness.game-shelves.js');
const { READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');

type Verdict = 'fine' | 'wrong' | 'unsure';
const codex = (verdict: Verdict, over: object = {}) => ({ agent: 'doubt-checker-codex', model: 'gpt-6.3-astra', verdict, fault: verdict === 'wrong' ? 'answer' : 'none', was: '', now: verdict === 'wrong' ? '1903' : '', out: [], add: [], links: [{ url: 'https://moon.example', says: '', opened: true, proves: verdict === 'wrong' }], ...over });
const claude = (verdict: Verdict, over: object = {}) => ({ ...codex(verdict, over), agent: 'doubt-checker-claude', model: 'claude-opus-5-6' });
const to = (a: ReturnType<typeof codex>, b: ReturnType<typeof codex>, round = 1) => decideDoubt([a, b], round).to;

describe('what follows from two opinions', () => {
  it('closes what both call fine and puts right what both call wrong', () => {
    expect(to(codex('fine'), claude('fine'))).toBe('fine');
    expect(to(codex('wrong'), claude('wrong'))).toBe('wrong');
    expect(to(codex('fine'), claude('fine'), 2)).toBe('fine');
  });
  it('asks once more when they do not agree or cannot say, and then a person', () => {
    for (const [a, b] of [['fine', 'wrong'], ['unsure', 'fine'], ['unsure', 'unsure'], ['wrong', 'unsure']] as Array<[Verdict, Verdict]>) {
      expect(to(codex(a), claude(b))).toBe('again');
      expect(to(codex(a), claude(b), 2)).toBe('person');
    }
  });
  it('never counts one model twice, and takes nothing out on the word of one maker', () => {
    expect(to(codex('fine', { model: 'claude-opus-5-6' }), claude('fine'))).toBe('retry');
    expect(to(codex('fine', { model: 'claude-sonnet-5-6' }), claude('fine'))).toBe('fine');
    expect(to(codex('wrong', { model: 'claude-sonnet-5-6' }), claude('wrong'))).toBe('retry');
  });
  it('two who call it wrong have agreed only when they name one mistake', () => {
    const missing = (add: string[]) => ({ fault: 'missing', now: '', add });
    expect(to(codex('wrong', missing(['Pell Vexor'])), claude('wrong', missing(['Dru Ool'])))).toBe('again');
    expect(to(codex('wrong', missing(['Pell Vexor'])), claude('wrong', missing(['Dru Ool'])), 2)).toBe('person');
    expect(to(codex('wrong', missing(['Pell Vexor', 'Zib'])), claude('wrong', missing(['Dru Ool', 'Véxor'])))).toBe('wrong');
    expect(to(codex('wrong', { out: ['Pell'] }), claude('wrong', { out: ['Dru'] }))).toBe('again');
    expect(sameFault(codex('wrong', { add: ['—'], fault: 'missing' }), claude('wrong', { add: ['Pell'], fault: 'missing' }))).toBe(false);
    // Both take one name off, and would put another in its place.
    expect(to(codex('wrong', { out: ['Pell'], now: 'Dru' }), claude('wrong', { out: ['Pell'], now: 'Zib' }))).toBe('again');
    // What no page can prove goes to a person at once.
    for (const now of ['3', '2-1', '-3 goals']) expect(to(codex('wrong', { now }), claude('wrong', { now }))).toBe('person');
    // The same kind of mistake is not the same mistake: the right value has to be one, and one that cannot be compared is not.
    expect(to(codex('wrong', { now: '1904' }), claude('wrong'))).toBe('again');
    expect(to(codex('wrong', { now: '' }), claude('wrong'))).toBe('again');
    expect(to(codex('wrong', { now: '' }), claude('wrong', { now: '' }), 2)).toBe('person');
    expect(sameFault(codex('wrong', { fault: 'text' }), claude('wrong', { fault: 'answer' }))).toBe(true);
    expect(sameFault(codex('wrong', { was: '1901' }), claude('wrong', { was: '1899' }))).toBe(false);
    expect(sameFault(codex('wrong', { was: 'in 1901' }), claude('wrong', { was: '1901' }))).toBe(true);
  });
  it('takes nothing out while one of them has no page that a program could open and that says so', () => {
    const closed = { links: [{ url: 'https://moon.example', says: '', opened: false, proves: false }] };
    expect(to(codex('wrong', closed), claude('wrong'))).toBe('again');
    expect(decideDoubt([codex('wrong', closed), claude('wrong')], 2)).toMatchObject({ to: 'person', note: expect.stringContaining('open a page') });
    expect(to(codex('fine', closed), claude('fine', closed))).toBe('fine');
  });
  it('knows a number no page can prove', () => {
    for (const v of ['3', '3 goals', '2–1', '+1200', '2031 final 2-1', '-3']) expect(smallNumber(v), v).toBe(true);
    for (const v of ['1903', '36,412', '14 May 2031', 'May 14, 2031', 'Vantorre', '']) expect(smallNumber(v), v).toBe(false);
  });
  it('compares names and numbers', () => {
    for (const [a, b] of [['Vantorre', 'Emil Vantorre'], ['Ødegur', 'Odegur'], ['36,000', '36 000'], ['14 May 2031', 'may 14, 2031'], ['2–1', '2-1']] as const) expect(sameValue(a, b), `${a} / ${b}`).toBe(true);
    for (const [a, b] of [['Emil Vantorre', 'Jon Vantorre'], ['1903', '1904'], ['2-1', '2'], ['', ''], ['1903', 'nineteen'], ['—', 'Pell'], ['2–1', '1–2'], ['Vantorre 2031', 'Oolman 2031'], ['10 goals', '10 assists'], ['2022 winner', '2022 winner runner-up'], ['2031 123', '2031123']] as const) expect(sameValue(a, b), `${a} / ${b}`).toBe(false);
  });
});

describe('one doubt or another', () => {
  it('knows only the same words', () => {
    expect(sameDoubt('Moon Rovers were founded in 1903, not 1901', 'moon rovers  were founded in 1903, not 1901 ')).toBe(true);
    expect(sameDoubt('The change was -3 goals', 'The change was +3 goals')).toBe(false);
    expect(sameDoubt('Moon Rovers were founded in 1903, not 1901', 'Founded in 1901? Moon Rovers were founded in 1903')).toBe(false);
    expect(sameDoubt('Pell Vexor is missing from the list', 'Dru Oolman is missing from the list')).toBe(false);
  });
});

describe('what a program may change', () => {
  const now = new Date('2030-03-10T12:00:00Z');
  it('has a word on every list that is read: a program, or why a person', () => {
    const lists = [...new Set(READ_PLACES.map((p) => `${p.game}:${p.shelf}`))].map((k) => k.split(':') as [string, string]);
    expect(lists.length).toBeGreaterThan(10);
    for (const [game, shelf] of lists) {
      expect(GAME_SHELVES[game], `${game}:${shelf}`).toContain(shelf);
      const why = whyPerson(game, shelf);
      if (why) expect(why).toMatch(/^[A-Z].*\.$/);
    }
    const free = lists.filter(([g, s]) => !whyPerson(g, s)).filter(([, s]) => s === 'days').map(([g]) => g).sort();
    expect(free).toEqual(['buscaminas', 'card-detective', 'conexiones', 'shared-player', 'tenable']);
    expect(whyPerson('orshabatoba', 'show')).toMatch(/approved by a person/);
    expect(whyPerson('moon', 'moons')).toMatch(/by hand/);
    expect([whyPerson('sky-shot', 'sky'), whyPerson('ranked', 'goals')].every(Boolean)).toBe(true);
  });
  it('never a day that was played, is played, or is asked tomorrow', () => {
    expect(dayTrouble('2030-03-09', now)?.state).toBe('late');
    expect(dayTrouble('2030-03-10', now)?.state).toBe('late');
    expect(dayTrouble('2030-03-11', now)?.state).toBe('person');
    expect(dayTrouble('2030-03-20', now)).toBeNull();
    // 22:00 in London is already the next day in Tbilisi.
    expect(hasBegun('2030-03-11', new Date('2030-03-10T21:00:00Z'))).toBe(true);
    expect(dayOfItem('days', '2030-03-11:2')).toBe('2030-03-11');
    expect(dayOfItem('sky', '2030-03-11')).toBe('');
  });
  it('takes only names both gave in the round that counts', () => {
    const o = (round: number, out: string[]) => ({ round, out, add: [] }) as never;
    expect(agreed([o(1, ['Pell']), o(1, ['Dru']), o(2, ['Vexór', 'Dru']), o(2, ['vexor', 'Pell'])], 2, 'out')).toEqual(['Vexór']);
    expect(agreed([o(1, ['Pell'])], 1, 'out')).toEqual([]);
  });
});

describe('the whole item', () => {
  it('cuts no list, and says how the game takes an answer', () => {
    const text = wholeText(bankWhole({ type: 'countdown_list', prompt: { en: 'Name a moon player' }, payload: { answer_groups: Array.from({ length: 300 }, (_, i) => ({ display: { en: `Vexor ${i}` } })) } }));
    expect(text).toContain('Vexor 299');
    expect(text).toContain('The list is closed');
  });
  it('cuts no long line either, of a question or of a day, while a page still does', () => {
    const long = `${'Vexor '.repeat(100)}end`;
    const bank = wholeText(bankWhole({ type: 'mcq_single', prompt: { en: long }, payload: { options: [{ text: { en: long }, is_correct: true }] } }));
    expect(bank.split('end')).toHaveLength(3);
    expect(questionLines('mcq_single', { options: [{ text: { en: long } }] })[0]!.text).toHaveLength(400);
    const clues = [{ answer: { display: { en: 'Pell' } }, clues: [{ text: { en: long } }] }];
    expect(dayWhole('pistas', clues, null, 0, new Map())?.lines).toEqual([long]);
    expect(dayView({ key: 'pistas', name: 'Who Am I?' }, '2030-03-11', { number: 1, payload: clues, stored_at: new Date(0) }).sections[0]!.lines[0]).toHaveLength(400);
  });
  it('says of a list whether it is complete', () => {
    const q = { question: { en: 'Name a crater' }, rule: 'Any crater', answers: [{ name: { en: 'Pell' } }] };
    expect(skyWhole(q).rules[0]).toMatch(/closed/);
    // True with the live answer check on and off.
    expect(skyWhole({ ...q, open: true }).rules[0]).toMatch(/not complete.*switched on, it decides.*switched off.*refused unless/);
  });
  it('gives a pair of a day with all its names, and nothing for one that is gone', () => {
    const names = new Map([['a', 'Pell'], ['b', 'Dru']]);
    const club = (id: string, name: string) => ({ id, name: { en: name } });
    const day = { pairs: [{ id: 'p', a: club('1', 'Moon Rovers'), b: club('2', 'Atlantis'), accepted: ['a', 'b'] }] };
    expect(dayWhole('shared-player', day, null, 0, names)?.lines).toEqual(['2 right answers: Pell, Dru']);
    expect(dayWhole('shared-player', day, null, 4, names)).toBeNull();
    expect(dayWhole('moon', day, null, 0, names)).toBeNull();
    expect(showWhole({ rounds: [] }, 0, 0)).toBeNull();
  });
  it('says which other name a place of a Top 10 takes', () => {
    const list = { kind: 'nation', title: { en: 'Moon Cup' }, slots: [{ eid: 'm:1', also: ['m:2'], figure: { value: 7 } }] };
    expect(dayWhole('tenable', list, null, 0, new Map([['m:1', 'New Atlantis'], ['m:2', 'Atlantis']]))?.lines[0]).toBe('1. New Atlantis (7), also right: Atlantis');
  });
  it('tells the AIs which game it is', () => {
    const at = (game: string, shelf: string) => placeOf({ game, shelf, item_id: 'x', tags: [] });
    expect(at('squad-spin', 'spins').about.length).toBeGreaterThan(0);
    expect(at('moon', 'moons')).toEqual({ name: 'moon', about: '' });
  });
});

it('shows HQ only links that open a page', () => {
  const link = (url: string) => ({ url, says: '' });
  const w = wordOf({ id: 'x', state: 'person', round: 1, doubt: 'd', note: '', decided_by: null, updated_at: '2030-01-01T00:00:00Z', game: 'daily-challenges', shelf: 'types', item_id: 'x', type: 'countdown_list', opinions: [{ ...claude('fine'), round: 1, at: '', why: '', right: '', was: '', now: '', links: [link('https://moon.example/a'), link('javascript:alert(1)')].map((l) => ({ ...l, opened: true, proves: true })) }] });
  expect(w.opinions[0]!.links).toEqual([link('https://moon.example/a')]);
  expect([w.canOut, w.canUndo]).toEqual([true, false]);
});

it('offers a person only what a program can do, and no undo of a day that is near', () => {
  const now = new Date('2030-03-10T08:00:00Z');
  const word = (over: object) => wordOf({ id: 'x', state: 'person', round: 1, doubt: 'd', note: '', decided_by: null, updated_at: now, opinions: [], game: 'tenable', shelf: 'days', item_id: '2030-03-12:0', type: null, ...over }, now);
  expect(word({}).canOut).toBe(true);
  expect(word({ game: 'orshabatoba', shelf: 'show' }).canOut).toBe(false);
  expect(word({ game: 'daily-challenges', shelf: 'types', item_id: 'x', type: 'missing_xi' }).canOut).toBe(false);
  // The same days as for every other change.
  for (const day of ['2030-03-09', '2030-03-10', '2030-03-11', '2030-03-12', '2030-03-20']) expect(word({ state: 'fixed', item_id: `${day}:0` }).canUndo).toBe(dayTrouble(day, now) === null);
});

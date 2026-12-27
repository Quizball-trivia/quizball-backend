import { describe, expect, it } from 'vitest';
import '../setup.js';

const { decideDoubt, placeOf, sameDoubt, sameFault } = await import('../../src/modules/harness/harness.doubts.js');
const { agreed, dayTrouble, whyPerson } = await import('../../src/modules/harness/harness.doubts.fix.js');
const { bankWhole, dayOfItem, dayWhole, hasBegun, showWhole, skyWhole, spinWhole, wholeText } = await import('../../src/modules/harness/harness.doubts.items.js');
const { wordOf } = await import('../../src/modules/harness/harness.doubts.words.js');
const { GAME_SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');

type Verdict = 'fine' | 'wrong' | 'unsure';
const codex = (verdict: Verdict, over: object = {}) => ({ agent: 'doubt-checker-codex', model: 'gpt-6.3-astra', verdict, fault: verdict === 'wrong' ? 'answer' : 'none', out: [], add: [], ...over });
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
  it('two who call it wrong for different reasons have not agreed', () => {
    const missing = (add: string[]) => ({ fault: 'missing', add });
    expect(to(codex('wrong', missing(['Pell Vexor'])), claude('wrong', missing(['Dru Ool'])))).toBe('again');
    expect(to(codex('wrong', missing(['Pell Vexor'])), claude('wrong', missing(['Dru Ool'])), 2)).toBe('person');
    expect(to(codex('wrong', missing(['Pell Vexor', 'Zib'])), claude('wrong', missing(['Dru Ool', 'Véxor'])))).toBe('wrong');
    expect(to(codex('wrong', { out: ['Pell'] }), claude('wrong', { out: ['Dru'] }))).toBe('again');
    expect(sameFault(codex('wrong', { out: ['Pell'] }), claude('wrong'))).toBe(true);
    expect(sameFault(codex('wrong', { fault: 'text' }), claude('wrong', { fault: 'answer' }))).toBe(false);
    expect(sameFault(codex('wrong', { fault: 'text', out: ['Pell'] }), claude('wrong', { fault: 'answer', out: ['pell'] }))).toBe(true);
    expect(sameFault(codex('wrong', { add: ['—'] , fault: 'missing' }), claude('wrong', { add: ['Pell'], fault: 'missing' }))).toBe(false);
  });
});

describe('one doubt or another', () => {
  it('knows the same doubt in other words', () => {
    expect(sameDoubt('Moon Rovers were founded in 1903, not 1901', 'Moon Rovers were founded in 1903, not 1901')).toBe(true);
    expect(sameDoubt('Moon Rovers were founded in 1903, not 1901', 'Founded in 1901? Moon Rovers were founded in 1903')).toBe(true);
    expect(sameDoubt('Pell Vexor is missing from the list', 'The list lacks Pell Vexor')).toBe(true);
  });
  it('and tells two doubts about one item apart', () => {
    expect(sameDoubt('Pell Vexor is missing from the list', 'Dru Oolman is missing from the list')).toBe(false);
    expect(sameDoubt('Moon Rovers were founded in 1903, not 1901', 'Pell Vexor never played for Moon Rovers')).toBe(false);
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
    expect(free).toEqual(['buscaminas', 'conexiones', 'shared-player', 'tenable']);
    expect(whyPerson('orshabatoba', 'show')).toMatch(/approved by a person/);
    expect(whyPerson('moon', 'moons')).toMatch(/by hand/);
  });
  it('never a day that was played, is played, or is asked tomorrow', () => {
    expect(dayTrouble('2030-03-09', now)?.state).toBe('late');
    expect(dayTrouble('2030-03-10', now)?.state).toBe('late');
    expect(dayTrouble('2030-03-11', now)?.state).toBe('person');
    expect(dayTrouble('2030-03-20', now)).toBeNull();
    // 22:00 in London is already the next day in Tbilisi.
    expect(hasBegun('2030-03-11', new Date('2030-03-10T21:00:00Z'))).toBe(true);
    expect(dayOfItem('days', '2030-03-11:2')).toBe('2030-03-11');
    expect(dayOfItem('spins', '2030-03-11')).toBe('');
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
    expect(wholeText(spinWhole({ criteria: ['Moon Rovers', 'Atlantis'], position: 'GK', answers: ['Pell', 'Dru'] }))).toMatch(/^Moon Rovers \+ Atlantis \+ goalkeeper\n {3}2 right answers: Pell, Dru\nHow the game takes it:/);
  });
  it('says of a list whether it is complete', () => {
    const q = { question: { en: 'Name a crater' }, rule: 'Any crater', answers: [{ name: { en: 'Pell' } }] };
    expect(skyWhole(q).rules[0]).toMatch(/closed/);
    expect(skyWhole({ ...q, open: true }).rules[0]).toMatch(/not complete/);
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
  const w = wordOf({ id: 'x', state: 'person', round: 1, doubt: 'd', note: '', decided_by: null, updated_at: '2030-01-01T00:00:00Z', canOut: true, opinions: [{ ...claude('fine'), round: 1, at: '', why: '', right: '', links: [link('https://moon.example/a'), link('javascript:alert(1)')] }] });
  expect(w.opinions[0]!.links).toEqual([link('https://moon.example/a')]);
  expect([w.canOut, w.canUndo]).toEqual([true, false]);
});

import { describe, expect, it } from 'vitest';
import { withSharedNames } from '../../src/modules/footballers/footballers.same-man.js';
import { buildDirectory, judge, withArabic, withGreek, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented footballers only: the repository is public.
const MEN: Array<[eid: string, fame: number, latin: string, russian: string, greek: string, arabic: string]> = [
  // One spelling for two Latin surnames, nobody far better known.
  ['gio', 42, 'Gio Rellyn', 'Джо Реллин', 'Τζο Ρέλιν', 'جيو ريلين'], ['pav', 30, 'Pavo Rellin', 'Паво Реллин', 'Πάβο Ρέλιν', 'بافو ريلين'],
  // One spelling, and Stan is far better known than the others.
  ['sta', 90, 'Stan Dorveck', 'Стан Дорвек', 'Σταν Ντόρβεκ', 'ستان دورفيك'], ['dov', 15, 'Oto Dorveck', 'Ото Дорвек', 'Ότο Ντόρβεκ', 'أوتو دورفيك'],
  ['dor', 20, 'Ivo Dorvek', 'Иво Дорвек', 'Ίβο Ντόρβεκ', 'إيفو دورفيك'],
  // One Latin surname in two spellings a letter apart; and a neighbour with another surname.
  ['uli', 100, 'Uli Selmare', 'Ули Селмар', 'Ούλι Σέλμαρ', 'أولي سيلمار'], ['chi', 1, 'Chi Selmare', 'Чи Селмаре', 'Τσι Σέλμαρε', 'تشي سيلماري'],
  ['alk', 80, 'Alk Tervan', 'Алк Терван', 'Αλκ Τέρβαν', 'ألك تيرفان'], ['isa', 4, 'Isa Tervahn', 'Иса Тервани', 'Ίσα Τέρβανι', 'إيسا تيرفاني'],
  ['kai', 40, 'Kai Morrow', 'Кай Морроу', 'Κάι Μόροου', 'كاي مورو'],
];
const row = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name.split(' ')[1], fame, aliases, qualifier: null });
const georgian: Record<string, string> = { gio: 'ჯო რელინი', pav: 'პავო რელინი', uli: 'ული სელმარი', chi: 'ჩი სელმარე' };
const latin = buildDirectory('player', 'rel', MEN.map((m) => row(m[0], m[2], m[1], georgian[m[0]] ? [georgian[m[0]]] : [])));
const side = (at: 3 | 4 | 5, script: 'cyrillic' | 'greek' | 'arabic') => buildDirectory('player', 'rel', MEN.map((m) => row(m[0], m[at], m[1])), script);
const dir = withArabic(withGreek(withRussian(latin, side(3, 'cyrillic')), side(4, 'greek')), side(5, 'arabic'));
type Man = [eid: string, fame: number, latin: string, russian: string, greek: string, arabic: string, byFirstName?: true];
const scripts = (men: Man[], sameMan: string[][] = []) => {
  const build = (at: 2 | 3 | 4 | 5, script: 'latin' | 'cyrillic' | 'greek' | 'arabic') => buildDirectory('player', 'rel',
    withSharedNames(men.map((m) => ({ ...row(m[0], m[at], m[1]), known: m[at].split(' ')[m[6] ? 0 : m[at].split(' ').length - 1] })), sameMan, (man) => man.eid, (man) => [man.name, man.known]), script);
  return withArabic(withGreek(withRussian(build(2, 'latin'), build(3, 'cyrillic')), build(4, 'greek')), build(5, 'arabic'));
};
const whole = (eid: string, at: number) => String(MEN.find((m) => m[0] === eid)![at]);
const short = (eid: string, at: number) => whole(eid, at).split(' ')[1];
const say = (list: string[], text: string, found: number[] = [], paid?: string[]) => judge(dir, list, new Set(found), text, null, paid && new Set(paid));

describe.each([['Russian', 3], ['Greek', 4], ['Arabic', 5]] as const)('a shared short name typed in %s letters on a list', (_, at) => {
  it('is its one holder on the list, whatever Latin surname the others have', () => {
    expect(dir.identify(short('gio', at))).toEqual({ kind: 'ambiguous' });
    expect(say(['gio', 'kai'], short('gio', at))).toEqual({ kind: 'right', slot: 0, eid: 'gio' });
    expect(say(['kai', 'pav'], short('gio', at))).toEqual({ kind: 'right', slot: 1, eid: 'pav' });
  });

  it('still asks when two on the list have it, or nobody', () => {
    expect(say(['gio', 'pav'], short('gio', at))).toEqual({ kind: 'ambiguous' });
    expect(say(['kai'], short('gio', at))).toEqual({ kind: 'ambiguous' });
    expect(say(['dov', 'dor'], short('sta', at))).toEqual({ kind: 'ambiguous' });
  });

  it('a far better known man off the list asks when his Latin surname is another one, and gives way when it is the same', () => {
    expect(say(['dor'], short('sta', at))).toEqual({ kind: 'ambiguous' });
    expect(say(['dov'], short('sta', at))).toEqual({ kind: 'right', slot: 0, eid: 'dov' });
    expect(say(['sta', 'dor'], short('sta', at))).toEqual({ kind: 'right', slot: 0, eid: 'sta' });
    expect(say(['kai'], short('sta', at))).toEqual({ kind: 'wrong', eid: 'sta' });
  });

  it('a hardly known holder one letter from a star of the list is the star with one Latin surname, a question with another', () => {
    expect(say(['uli', 'kai'], short('chi', at))).toEqual({ kind: 'right', slot: 0, eid: 'uli' });
    expect(say(['alk'], short('isa', at))).toEqual({ kind: 'ambiguous' });
    expect(say(['kai'], short('chi', at))).toEqual({ kind: 'wrong', eid: 'chi' });
    expect(say(['chi'], short('uli', at))).toEqual({ kind: 'wrong', eid: 'uli' });
  });

  it('a whole name is never another man\'s', () => {
    for (const [eid] of MEN) {
      const others = MEN.map((m) => m[0]).filter((other) => other !== eid);
      expect(say(others, whole(eid, at))).toEqual({ kind: 'wrong', eid });
    }
  });

  it('a man the release holds twice is one holder, whichever of his records the list has', () => {
    // His two records have two Latin spellings, and another man is written the same way in this script.
    const men: Man[] = [['one', 60, 'Voro Tamsell', 'Воро Тамсел', 'Βόρο Τάμσελ', 'فورو تامسيل'], ['two', 3, 'Voro Tamsel', 'Воро Тамсел', 'Βόρο Τάμσελ', 'فورو تامسيل'],
      ['kai', 40, 'Kai Morrow', 'Кай Морроу', 'Κάι Μόροου', 'كاي مورو'], ['ilo', 50, 'Ilo Tamzel', 'Ило Тамсел', 'Ίλο Τάμσελ', 'إيلو تامسيل']];
    const twice = scripts(men, [['one', 'two']]);
    const typed = { 3: 'Тамсел', 4: 'Τάμσελ', 5: 'تامسيل' }[at];
    for (const listed of ['one', 'two']) {
      expect(judge(twice, ['kai', listed], new Set(), typed)).toEqual({ kind: 'right', slot: 1, eid: listed });
      // Found already: said again, by the name that found him.
      expect(judge(twice, ['kai', listed], new Set([1]), typed)).toEqual({ kind: 'repeat', slot: 1, eid: listed });
      expect(judge(twice, [listed, 'ilo'], new Set(), typed)).toEqual({ kind: 'ambiguous' });
    }
    // A list that names both of his records: one man, so nothing to ask.
    expect(judge(twice, ['one', 'two'], new Set(), typed)).toEqual({ kind: 'right', slot: 0, eid: 'one' });
  });

  it('of two records with two surnames, the one written so counts', () => {
    const [selmar, selmare, selmur, vargo] = { 3: ['Селмар', 'Селмаре', 'Селмур', 'Варго'], 4: ['Σέλμαρ', 'Σέλμαρε', 'Σέλμουρ', 'Βάργκο'], 5: ['سيلمار', 'سيلماري', 'سيلمور', 'فارغو'] }[at] as string[];
    const man = (eid: string, fame: number, first: string, surname: string, written: string): Man => [eid, fame, `${first} ${surname}`, `Ули ${written}`, `Ούλι ${written}`, `أولي ${written}`];
    // One letter away, and it is the hardly known record that is written so: his surname there is not the outsider's.
    const near = (outsider: string) => scripts([man('one', 90, 'Uli', 'Selmar', selmur), man('two', 4, 'Uli', 'Selmare', selmar), man('out', 1, 'Chi', outsider, selmare)], [['one', 'two']]);
    expect(judge(near('Selmar'), ['one', 'two'], new Set(), selmare)).toEqual({ kind: 'ambiguous' });
    expect(judge(near('Selmare'), ['one', 'two'], new Set(), selmare)).toMatchObject({ kind: 'right' });
    // Written the same, and the better known man off the list has the surname of that very record.
    const exact = scripts([man('one', 15, 'Uli', 'Vargo', vargo), man('two', 4, 'Uli', 'Selmare', selmar), man('out', 90, 'Chi', 'Selmare', selmar)], [['one', 'two']]);
    for (const listed of ['one', 'two']) expect(judge(exact, [listed], new Set(), selmar)).toEqual({ kind: 'right', slot: 0, eid: listed });
  });

  it('a first or known name two men share is not a shared surname', () => {
    // Listed: a star. Off the list: a hardly known man one letter away. Both go by their first name.
    const both = scripts([['sva', 90, 'Bruvo Silmar', 'Бруво Силмар', 'Μπρούβο Σίλμαρ', 'بروفو سيلمار', true], ['sve', 1, 'Bruvo Silmer', 'Бруво Силмер', 'Μπρούβο Σίλμερ', 'بروفو سيلمير', true]]);
    const typed = { 3: 'Силмер', 4: 'Σίλμερ', 5: 'سيلمير' }[at];
    expect(judge(both, ['sva'], new Set(), typed)).toEqual({ kind: 'ambiguous' });
    // One spelling for two surnames, the far better known man off the list.
    const alike = scripts([['big', 90, 'Bruvo Dorveck', 'Бруво Дорвек', 'Μπρούβο Ντόρβεκ', 'بروفو دورفيك', true], ['own', 10, 'Bruvo Dorvek', 'Бруво Дорвек', 'Μπρούβο Ντόρβεκ', 'بروفو دورفيك', true]]);
    expect(judge(alike, ['own'], new Set(), { 3: 'Дорвек', 4: 'Ντόρβεκ', 5: 'دورفيك' }[at])).toEqual({ kind: 'ambiguous' });
    // By the known name itself the listed one is meant, as in Latin.
    expect(judge(alike, ['own'], new Set(), 'Bruvo')).toEqual({ kind: 'right', slot: 0, eid: 'own' });
    expect(judge(alike, ['own'], new Set(), { 3: 'Бруво', 4: 'Μπρούβο', 5: 'بروفو' }[at])).toEqual({ kind: 'right', slot: 0, eid: 'own' });
  });

  it('men of one word are read by it', () => {
    const one = scripts([['zam', 90, 'Zambru', 'Замбру', 'Ζαμπρού', 'زامبرو'], ['zab', 5, 'Ari Zambru', 'Ари Замбрю', 'Άρι Ζαμπρό', 'آري زامبري']]);
    expect(judge(one, ['zam'], new Set(), { 3: 'Замбрю', 4: 'Ζαμπρό', 5: 'زامبري' }[at])).toEqual({ kind: 'right', slot: 0, eid: 'zam' });
  });

  it('a whole name two men share is the one on the list, also typed surname first', () => {
    const twins = scripts([['old', 90, 'Alo Vestrin', 'Ало Вестрин', 'Άλο Βέστριν', 'ألو فسترين'], ['new', 10, 'Alo Vestrin', 'Ало Вестрин', 'Άλο Βέστριν', 'ألو فسترين']]);
    const name = { 3: 'Ало Вестрин', 4: 'Άλο Βέστριν', 5: 'ألو فسترين' }[at];
    for (const typed of [name, name.split(' ').reverse().join(' '), name.replace(' ', '')]) expect(judge(twins, ['new'], new Set(), typed), typed).toEqual({ kind: 'right', slot: 0, eid: 'new' });
  });

  it('a first name on the list does not hold back the only man with that surname', () => {
    const first = scripts([['gio', 42, 'Gio Rellyn', 'Джо Реллин', 'Τζο Ρέλιν', 'جيو ريلين'], ['pav', 30, 'Pavo Rellin', 'Паво Реллин', 'Πάβο Ρέλιν', 'بافو ريلين'], ['cos', 40, 'Rellin Costan', 'Реллин Костан', 'Ρέλιν Κόσταν', 'ريلين كوستان']]);
    const typed = { 3: 'Реллин', 4: 'Ρέλιν', 5: 'ريلين' }[at];
    expect(judge(first, ['cos', 'gio'], new Set(), typed)).toEqual({ kind: 'right', slot: 1, eid: 'gio' });
    expect(judge(first, ['gio', 'pav', 'cos'], new Set(), typed)).toEqual({ kind: 'ambiguous' });
  });

  it('a man found by the name is said again; a typo of him, and somebody else still open, are not', () => {
    expect(say(['dov'], short('sta', at), [0])).toEqual({ kind: 'repeat', slot: 0, eid: 'dov' });
    expect(say(['gio', 'pav'], short('gio', at), [0, 1]).kind).not.toBe('wrong');
    expect(say(['dov', 'dor'], short('sta', at), [0])).not.toMatchObject({ kind: 'repeat' });
    expect(say(['uli'], short('chi', at), [0])).toEqual({ kind: 'wrong', eid: 'chi' });
    expect(say(['dov'], short('sta', at), [], ['sta'])).toEqual({ kind: 'wrong', eid: 'sta' });
  });
});

it('Latin and Georgian texts are read as without the other scripts', () => {
  const ids = MEN.map((m) => m[0]);
  const texts = [...MEN.flatMap((m) => [m[2], m[2].split(' ')[1]]), ...Object.values(georgian).flatMap((name) => [name, name.split(' ')[1]])];
  for (const list of [ids, ...ids.map((eid) => [eid]), ...ids.map((eid) => ids.filter((other) => other !== eid)), ['gio', 'pav'], ['dov', 'dor']]) {
    for (const text of texts) expect(judge(dir, list, new Set(), text), text).toEqual(judge(latin, list, new Set(), text));
  }
});

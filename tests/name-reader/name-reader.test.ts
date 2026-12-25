import { describe, expect, it } from 'vitest';
import { nameList, nearestKnown, readName, slipsFrom, withoutFirstNames, type Reading } from '../../src/modules/name-reader/name-reader.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { buildRussianIndex, buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { readCountdown } from '../../src/modules/daily-challenges/verified/countdown.read.js';

// Invented names only (the repository is public).
const man = (pid: string, name: string, fame: number, aliases: string[] = []): UniversePlayer => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases });
const UNIVERSE = buildUniverse('reader', [
  man('varnik', 'Tomas Varnik', 80, ['ტომას ვარნიკი']), man('varnak', 'Olo Varnak', 60), man('varnok', 'Piet Varnok', 4),
  man('farran', 'Pim van Farran', 70), man('dule', 'Bako Dule', 60), man('teo1', 'Teo Brava', 60), man('teo2', 'Teo Marsk', 55),
  man('ollan', 'Zorvik Ollan', 90), man('marrol', 'Rodo Marrol', 60), man('rimarrol', 'Rimarrol', 95), man('kestrel', 'Juno Kestrelma', 50),
]);
const NAMES = footballerNamesOf(UNIVERSE);
const PIDS = ['varnik', 'farran', 'dule', 'teo1', 'ollan', 'marrol', 'kestrel'];
const LIST = nameList(PIDS.map((pid) => ({ names: [UNIVERSE.player(pid)!.name], aliases: UNIVERSE.player(pid)!.aliases, pid })), { people: true });
const read = (text: string, names: typeof NAMES | null = NAMES): Reading => readName(LIST, text, names);
const who = (text: string): string => { const said = read(text); return said.kind === 'one' ? PIDS[said.index] : said.kind; };

describe('the shared name reader', () => {
  it('cleans a text: case, accents, joined words, word order, particles, Georgian', () => {
    for (const text of ['TOMAS VARNIK', 'tomasvarnik', 'Varnik Tomas', 'Vàrnik', '  varnik. ', 'ტომას ვარნიკი', 'ვარნიკი', 'T. Varnik']) expect(who(text), text).toBe('varnik');
    for (const text of ['van Farran', 'farran', 'vanfarran', 'Pim Farran']) expect(who(text), text).toBe('farran');
  });

  it('reads "Jr" and "Junior" as one word', () => {
    const list = nameList([{ names: ['Kelvo Junior'] }, { names: ['Pavo Zelko Jr.'] }], { people: true });
    expect(readName(list, 'kelvo jr', null)).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(list, 'Pavo Zelko Junior', null)).toMatchObject({ kind: 'one', index: 1 });
  });

  it('drops an alias that is only a first name, not a Georgian surname written first', () => {
    expect(withoutFirstNames(['Tomas Varnik', 'Varnik'], ['tomas', 'ვარნიკ', 'ვარნიკ ტომას', 'ტომას ვარნიკი', 'ტომას'])).toEqual(['ვარნიკ', 'ვარნიკ ტომას', 'ტომას ვარნიკი']);
  });

  it('forgives slips by length, a swap of neighbours as one', () => {
    expect(who('vanrik')).not.toBe('dule');
    expect(who('Kestrelam')).toBe('kestrel');
    expect(who('Kesterlma')).toBe('kestrel');
    expect(who('Kstrelmaa')).toBe('kestrel');
    expect(who('Kxxrelma')).toBe('unknown');
    // Four letters: one slip, the first letter kept, and nobody else as near.
    expect(who('Dula')).toBe('dule');
    expect(who('Bule')).toBe('unknown');
  });

  it('forgives a missed or swapped first letter of a word in a whole name, not another one in its place', () => {
    const dule = (text: string): string => { const said = readName(nameList([{ names: ['Bako Dule'], pid: 'dule' }], { people: true }), text, NAMES); return said.kind; };
    for (const text of ['Bako ule', 'Bako uDle']) expect(dule(text), text).toBe('one');
    for (const text of ['Bako Vule', 'Bako Vula']) expect(dule(text), text).not.toBe('one');
  });

  it('reads a double letter written once, though it is somebody\'s first name, only for a well-known man of the list', () => {
    const names = footballerNamesOf(buildUniverse('double', [man('merrol', 'Rodo Merrol', 60), man('merol', 'Merol Zanko', 90), man('vallor', 'Teo Vallor', 18), man('valor', 'Valor Pinsk', 30), man('zellan', 'Teo Zellan', 30), man('zelan', 'Zelan Pinsk', 95)]));
    const reads = (pid: string, name: string, text: string): string => readName(nameList([{ names: [name], pid }], { people: true }), text, names).kind;
    expect(reads('merrol', 'Rodo Merrol', 'Merol')).toBe('one');
    expect(reads('vallor', 'Teo Vallor', 'Valor')).toBe('unknown');
    expect(reads('zellan', 'Teo Zellan', 'Zelan')).toBe('unknown');
    const both = nameList([{ names: ['Rodo Merrol'], pid: 'merrol' }, { names: ['Merol Zanko'], pid: 'merol' }], { people: true });
    expect(readName(both, 'Merol', names)).toMatchObject({ kind: 'one', index: 1 });
  });

  it('forgives a first letter written for another of the same sound, in every alphabet, never one of another sound', () => {
    const reads = (name: string, text: string): string => readName(nameList([{ names: [name] }], { people: true }), text, null).kind;
    for (const [name, text] of [['Cato Bravel', 'Kato Bravel'], ['Olo Vask', 'Olo Wask'], ['Olo Zelk', 'Olo Selk'], ['ქატო ბრაველი', 'კატო ბრაველი'], ['Χάτο Μπράβελ', 'Κάτο Μπράβελ'], ['Гато Бравел', 'Хато Бравел']]) expect(reads(name, text), text).toBe('one');
    for (const [name, text] of [['Cato Bravel', 'Mato Bravel'], ['Olo Vask', 'Olo Task'], ['ქატო ბრაველი', 'მატო ბრაველი'], ['Cato Bravel', 'Katu Bravel']]) expect(reads(name, text), text).not.toBe('one');
  });

  it('takes another form of the first name when the surname is right', () => {
    const reads = (text: string): string => readName(nameList([{ names: ['Zorben Varnik'] }], { people: true }), text, null).kind;
    for (const text of ['Zorn Varnik', 'Zoban Varnik']) expect(reads(text), text).toBe('one');
    for (const text of ['Zarn Varnik', 'Zoban Varnak']) expect(reads(text), text).not.toBe('one');
  });

  it('never takes another well-known footballer\'s name for a slip, but a little-known one hides nobody', () => {
    expect(who('Varnak')).toBe('other');
    expect(who('Rimarrol')).toBe('unknown');
    expect(who('Varnok')).toBe('varnik');
  });

  it('a surname of two words is not all of a listed man\'s name, though the release calls his namesake just that', () => {
    const pim: UniversePlayer = { pid: 'pim', name: 'Pim de Farran', game: 'de Farran', fame: 34, aliases: [] };
    const roald: UniversePlayer = { pid: 'roald', name: 'Roald de Farran', game: 'de Farran', fame: 26, aliases: [] };
    const names = footballerNamesOf(buildUniverse('brothers', [pim, roald]));
    const list = nameList([{ names: [], aliases: ['pim de farran', 'de farran', 'farran'] }], { people: true });
    expect(readName(list, 'Roald de Farran', names).kind).not.toBe('one');
    for (const text of ['Pim de Farran', 'de Farran', 'Pim Farran']) expect(readName(list, text, names).kind, text).toBe('one');
  });

  it('the release\'s own spelling of a listed man is his, in an alphabet where the list writes him another way', () => {
    const russian = buildRussianIndex('ru', [man('varnik', 'Томаш Варник', 80), man('teo1', 'Тео Брава', 60)]);
    const names = footballerNamesOf(UNIVERSE, null, { russian: () => russian });
    const list = nameList([{ names: [], aliases: ['Tomas Varnik', 'Varnik', 'Тамас Варнык'] }], { people: true });
    for (const text of ['Томаш Варник', 'Томош Варник']) expect(readName(list, text, names).kind, text).toBe('one');
    expect(readName(list, 'Тео Брава', names).kind).not.toBe('one');
  });

  it('a first name goes with any of his surnames, and may open with a letter of the same sound', () => {
    const list = nameList([{ names: ['Wando Varnick'], aliases: ['Zornik'] }, { names: ['Olo Marrol'] }], { people: true });
    for (const text of ['Wando Zornik', 'Vandow Varnick']) expect(readName(list, text, null), text).toMatchObject({ kind: 'one', index: 0 });
    for (const text of ['Olo Zornik', 'Bandow Varnick']) expect(readName(list, text, null).kind, text).not.toBe('one');
  });

  it('a middle name is not a relative\'s first name', () => {
    const names = footballerNamesOf(buildUniverse('relatives', [man('aldo', 'Aldo Varnel', 50, ['Aldo Morko Petrel Varnel']), man('morko', 'Morko Varnel', 7)]));
    const list = nameList([{ names: ['Aldo Varnel'], aliases: ['Aldo Morko Petrel Varnel'], pid: 'aldo' }], { people: true });
    expect(['unknown', 'other']).toContain(readName(list, 'Morko Varnel', names).kind);
  });

  it('a surname alone in an alphabet is not all of his name: a namesake written out there is himself', () => {
    const both = buildUniverse('namesakes', [man('one', 'Kristo Rellan', 100, ['კრისტო რელანი']), man('two', 'Rellan', 100, ['რელანი'])]);
    const list = nameList([{ names: ['Nazo Rellan', 'Rellan'], aliases: ['რელანი'] }, { names: ['Kristo Rellan'], aliases: [] }], { people: true });
    expect(readName(list, 'კრისტო რელანი', footballerNamesOf(both))).toMatchObject({ kind: 'one', index: 1 });
  });

  it('a listed man the release does not know is not his namesake', () => {
    const names = footballerNamesOf(buildUniverse('stranger', [man('kristo', 'Kristo Rellan', 60)]));
    const list = nameList([{ names: ['Nazo Rellan', 'Rellan'] }], { people: true });
    const short = nameList([{ names: ['Rellan'], aliases: ['Nazo Rellan'] }], { people: true });
    for (const text of ['Kristo Rellan', 'Kristo Relan']) for (const shown of [list, short]) expect(['unknown', 'other'], text).toContain(readName(shown, text, names).kind);
  });

  it('a shorter whole name of his still says who he is, though a longer one is somebody else\'s', () => {
    const names = footballerNamesOf(buildUniverse('longer', [man('tomas', 'Tomas Varnik', 60, ['Tomasz Varnik']), man('luis', 'Luis Tomas Varnik', 2)]));
    expect(readName(nameList([{ names: [], aliases: ['Tomas Varnik', 'Luis Tomas Varnik'] }], { people: true }), 'Tomasz Varnik', names).kind).toBe('one');
  });

  it('brothers whose first names open alike are two men', () => {
    const names = footballerNamesOf(buildUniverse('brothers', [man('jope', 'Jope Varnik', 45), man('joro', 'Joro Varnik', 3)]));
    expect(readName(nameList([{ names: ['Jope Varnik'], pid: 'jope' }], { people: true }), 'Joro Varnik', names).kind).toBe('other');
  });

  it('two slips from a listed name do not make him another man people have heard of', () => {
    const names = footballerNamesOf(buildUniverse('father', [man('son', 'Manuel Rellok', 45), man('father', 'Miguel Rellok', 15), man('nobody', 'Mamuel Rellok', 3)]));
    const list = nameList([{ names: ['Manuel Rellok'], pid: 'son' }], { people: true });
    expect(readName(list, 'Miguel Rellok', names).kind).toBe('other');
    expect(readName(list, 'Mamuel Rellok', names).kind).toBe('one');
  });

  it('takes no word that is only a particle, and a first name only from the man everybody means by it', () => {
    expect(who('van')).toBe('unknown');
    expect(who('Teo')).toBe('first_name');
    expect(who('Zorvik')).toBe('ollan');
  });

  it('reads the first of two surnames, but no second first name and nobody everybody knows by it', () => {
    const named = [man('two', 'Ruvo Pelmas Orlen', 5), man('pelmas', 'Ivo Pelmas', 23), man('second', 'Ruvo Teo Lask', 5), man('great', 'Ruvo Varnik Lask', 5)];
    const names = footballerNamesOf(buildUniverse('two surnames', [...named, man('varnik', 'Tomas Varnik', 80), man('teo', 'Teo Brava', 60), man('teos', 'Olo Teo', 5)]));
    const listed = (text: string): unknown => { const said = readName(nameList(named.filter(({ pid }) => pid !== 'pelmas').map((p) => ({ names: [p.name], pid: p.pid })), { people: true }), text, names); return said.kind === 'one' ? said.index : said.kind; };
    for (const text of ['Pelmas', 'Ruvo Pelmas', 'Orlen']) expect(listed(text), text).toBe(0);
    for (const text of ['Teo', 'Ruvo Teo', 'Varnik', 'Ivo Pelmas']) expect(listed(text), text).not.toEqual(expect.any(Number));
  });

  it('says which listed names a text could be', () => {
    const twins = nameList([{ names: ['Aro Pelmas'] }, { names: ['Ivo Pelmas'] }], { people: true });
    expect(readName(twins, 'Pelmas', null)).toEqual({ kind: 'several', indexes: [0, 1], how: 'surname' });
    expect(readName(twins, 'Ivo Pelmas', null)).toMatchObject({ kind: 'one', index: 1, how: 'name' });
  });

  it('forgives no slip while the names it would have to check are loading', () => {
    expect(read('Varink', { ...NAMES, pending: () => true })).toEqual({ kind: 'loading' });
    expect(who('Varink')).toBe('varnik');
  });

  it('a list that is not of people: no part of a club name unless the list asks, and never a country for a slip', () => {
    const clubs = [{ names: ['Granit Rovers'] }, { names: ['Spania'] }];
    expect(readName(nameList(clubs, { people: false }), 'Granit', null).kind).toBe('unknown');
    expect(readName(nameList(clubs, { people: false, anyWords: true }), 'Granit', null)).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(nameList(clubs, { people: false }), 'Spain', null).kind).toBe('unknown');
  });

  it('counts doubled letters as one slip and keeps numbers apart', () => {
    expect(slipsFrom('zanetto', 'zannetto')).toEqual({ distance: 1, careful: false });
    expect(slipsFrom('club04', 'club05')).toBeNull();
  });

  it('reads a misspelt text without a list only as one man better known than anybody as near', () => {
    expect(nearestKnown(NAMES, 'Kestrelam')).toBe('kestrel');
    expect(nearestKnown(NAMES, 'Varnek')).toBeNull();
    expect(nearestKnown(NAMES, 'Dula')).toBeNull();
  });
});

describe('Countdown reads with it', () => {
  const groups = [
    { id: 'a', display: 'Rodo Marrol', acceptedAnswers: ['Rodo Marrol', 'Marrol'] },
    { id: 'b', display: 'Aro Pelmas', acceptedAnswers: ['Aro Pelmas'] },
    { id: 'c', display: 'Ivo Pelmas', acceptedAnswers: ['Ivo Pelmas'] },
    { id: 'd', display: 'Tomas Varnik', acceptedAnswers: ['Tomas Varnik'] },
  ];
  it('refuses a more famous footballer whose name holds a listed one', () => {
    expect(readCountdown('Rimarrol', groups, [], NAMES)).toBeNull();
    expect(readCountdown('Marrol', groups, [], NAMES)).toBe('a');
  });
  it('credits nobody on a tie, unless only one of them is still open', () => {
    expect(readCountdown('Pelmas', groups, [], NAMES)).toBeNull();
    expect(readCountdown('Pelmas', groups, ['b'], NAMES)).toBe('c');
  });
  it('takes the start of a name from three letters, and a found answer once', () => {
    expect(readCountdown('Marr', groups, [], NAMES)).toBe('a');
    expect(readCountdown('Ma', groups, [], NAMES)).toBeNull();
    expect(readCountdown('Marrol', groups, ['a'], NAMES)).toBeNull();
  });
});

describe('a Latin name written in Georgian by ear', () => {
  const men = [man('hinguera', 'Zeno Hinguera', 60), man('quarimba', 'Riko Quarimba', 70), man('dzorbo', 'Edo Dzorbo', 55), man('luismo', 'Luismo', 12), man('dijkfan', 'Vir van Dijkfan', 80),
    man('perreta', 'Olo Perreta', 40), man('ferreta', 'Ugo Ferreta', 45, ['უგო ფერეტა']), man('moorend', 'Jon Moorend', 3), man('luismostar', 'Luismo Bastar', 90, ['Luismo', 'ლუისმო'])];
  const universe = buildUniverse('ear', men);
  const names = footballerNamesOf(universe);
  const heard = (text: string, ...pids: string[]): string => {
    const said = readName(nameList(pids.map((pid) => ({ names: [universe.player(pid)!.name, universe.player(pid)!.game], pid })), { people: true }), text, names);
    return said.kind === 'one' ? pids[said.index] : said.kind;
  };

  it('is read, letter by letter or as it sounds, joined or not', () => {
    for (const text of ['ჰინგუერა', 'ჰინგერა', 'ინგერა', 'ზენო ინგერა']) expect(heard(text, 'hinguera', 'dzorbo'), text).toBe('hinguera');
    for (const text of ['ქუარიმბა', 'კვარიმბა', 'კარიმბა', 'რიკო ქუარიმბა']) expect(heard(text, 'quarimba', 'dzorbo'), text).toBe('quarimba');
    for (const text of ['დზორბო', 'ძორბო', 'ედო ჯორბო']) expect(heard(text, 'quarimba', 'dzorbo'), text).toBe('dzorbo');
    for (const text of ['ვან დიკფანი', 'ვანდიკფანი', 'დიჯკფანი']) expect(heard(text, 'dijkfan', 'dzorbo'), text).toBe('dijkfan');
    for (const text of ['ჯონ მურენდი', 'მურენდი', 'მოორენდი']) expect(heard(text, 'moorend', 'dzorbo'), text).toBe('moorend');
  });

  it('is nobody else\'s: another man\'s own name, or one that sounds nearer', () => {
    expect(heard('ფერეტა', 'perreta')).not.toBe('perreta');
    expect(heard('უგო ფერეტა', 'perreta')).not.toBe('perreta');
    expect(heard('კარეტა', 'perreta')).not.toBe('perreta');
    expect(heard('ბასტარი', 'dzorbo', 'perreta')).not.toBe('dzorbo');
  });

  it('a man of one name is known by it, as in Latin, though a better known one shares it', () => {
    expect(heard('ლუისმო', 'luismo')).toBe('luismo');
    expect(heard('Luismo', 'luismo')).toBe('luismo');
  });

  it('a last letter that is heard is no silent one: another man\'s name is his', () => {
    const others = footballerNamesOf(buildUniverse('silent', [man('verras', 'Ilo Verras', 60), man('verra', 'Dan Verra', 80), man('zorkas', 'Ilo Zorkas', 60), man('zorka', 'Zorka Bellin', 90)]));
    const list = nameList([{ names: ['Ilo Verras'], pid: 'verras' }, { names: ['Ilo Zorkas'], pid: 'zorkas' }], { people: true });
    for (const text of ['ვერა', 'დან ვერა', 'ზორკა']) expect(['unknown', 'other', 'first_name'], text).toContain(readName(list, text, others).kind);
    expect(readName(list, 'ვერასი', others)).toMatchObject({ kind: 'one', index: 0 });
  });

  it('a man the release spells with one more name between is still himself', () => {
    const longer = footballerNamesOf(buildUniverse('between', [man('p', 'Rodo Anel Pinnel', 3, ['როდო პინელი'])]));
    expect(readName(nameList([{ names: ['Rodo Pinnel'] }], { people: true }), 'როდო პინელი', longer).kind).toBe('one');
  });

  it('a whole name written in Georgian is one man\'s, whoever shares a surname or both ends of it', () => {
    const refused = (listed: UniversePlayer, other: UniversePlayer, text: string) =>
      expect(['unknown', 'other'], text).toContain(readName(nameList([{ names: [listed.name], pid: listed.pid }], { people: true }), text, footballerNamesOf(buildUniverse('two men', [listed, other]))).kind);
    refused(man('niko', 'Niko Varnel', 70), man('neko', 'Neko Varnel', 60, ['ნეკო ვარნელი']), 'ნეკო ვარნელი');
    refused(man('marco', 'Rodo Marco Pinnel', 40), man('anel', 'Rodo Anel Pinnel', 90, ['როდო პინელი']), 'როდო პინელი');
    refused(man('carlo', 'Luto Carlo Perrano', 40), man('luto', 'Luto Perrano', 35, ['ლუტო პერანო']), 'ლუტო პერანო');
  });

  it('a whole name is not refused for men who only share its surname', () => {
    const family = footballerNamesOf(buildUniverse('family', [man('m', 'Mako Pinnel', 15, ['მაკო პინელი']), man('g', 'Gabo Pinnel', 8, ['გაბო პინელი'])]));
    expect(readName(nameList([{ names: ['Rodo Pinnel'] }], { people: true }), 'როდო პინელი', family).kind).toBe('one');
  });

  it('a name on file in Georgian is that man\'s, however little known he is', () => {
    const two = footballerNamesOf(buildUniverse('file', [man('marten', 'Sando Marten', 9), man('maren', 'Sando Maren', 9, ['სანდო მარენი'])]));
    expect(['unknown', 'other']).toContain(readName(nameList([{ names: ['Sando Marten'], pid: 'marten' }], { people: true }), 'სანდო მარენი', two).kind);
  });

  it('a man listed by a short name is not everybody who has it in a longer one', () => {
    const many = footballerNamesOf(buildUniverse('short', [man('one', 'Marvo', 28), man('two', 'Rodo Marvo', 26, ['Marvo', 'როდო მარვო', 'მარვო']), man('three', 'Bako Marvo', 14, ['Marvo', 'ბაკო მარვო', 'მარვო'])]));
    for (const names of [['Marvo'], ['Marvo', 'მარვო']]) {
      const list = nameList([{ names }, { names: ['Teo Brava'] }], { people: true });
      for (const text of ['Rodo Marvo', 'როდო მარვო', 'Bako Marvo', 'ბაკო მარვო']) expect(readName(list, text, many).kind, text).not.toBe('one');
      for (const text of ['Marvo', 'მარვო']) expect(readName(list, text, many), text).toMatchObject({ kind: 'one', index: 0 });
    }
  });

  it('all of a one-word name, just as it sounds, is his, though others have a surname like it', () => {
    const alike = footballerNamesOf(buildUniverse('alike', [man('one', 'Marvo', 28), man('two', 'Rodo Marvoo', 35, ['მარვო'])]));
    expect(readName(nameList([{ names: ['Marvo'] }], { people: true }), 'მარვო', alike).kind).toBe('one');
  });

  it('his middle name and surname are another man\'s whole name', () => {
    const two = footballerNamesOf(buildUniverse('middle', [man('long', 'Rodo Pinnel', 25), man('peto', 'Peto Pinnel', 11, ['პეტო პინელი'])]));
    const list = nameList([{ names: ['Rodo Pinnel'], aliases: ['Rodolf Peto Pinnel', 'პინელი'] }], { people: true });
    for (const text of ['Peto Pinnel', 'პეტო პინელი']) expect(readName(list, text, two).kind, text).not.toBe('one');
    expect(readName(list, 'Rodolf Pinnel', two).kind).toBe('one');
  });

  it('a man whose name only sounds alike is not him when it is written as his own', () => {
    const two = footballerNamesOf(buildUniverse('own', [man('fil', 'Fil Pinnel', 38), man('bili', 'Bili Pinnel', 11, ['ბილი პინელი'])]));
    expect(readName(nameList([{ names: ['Fil Pinnel'], aliases: ['პინელი'] }], { people: true }), 'ბილი პინელი', two).kind).not.toBe('one');
  });

  it('a man the release holds twice, once with the surname first, is one man', () => {
    const twice = footballerNamesOf(buildUniverse('twice', [man('a', 'Min-jo Varn', 90, ['Varn Min-jo', 'მინჯო ვარნი']), man('b', 'Varn Min-jo', 80)]));
    expect(readName(nameList([{ names: ['Varn Min-jo'] }], { people: true }), 'მინჯო ვარნი', twice).kind).toBe('one');
  });

  it('a one-word name takes another spelling or a slip, though it opens a longer name of his', () => {
    const star = footballerNamesOf(buildUniverse('star', [{ ...man('m', 'Marvinho Gaspo', 60), game: 'Marvinho' }, man('t', 'Tomas Varnik', 60), man('t2', 'Tomas Brelk', 70)]));
    const list = nameList([{ names: ['Marvinho'], aliases: ['Marvinyo Gaspo'] }, { names: ['Tomas Varnik'], aliases: ['Tomas'] }], { people: true });
    for (const text of ['Marvinyo', 'Marvniho']) expect(readName(list, text, star), text).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(list, 'Tomaz', star).kind).not.toBe('one');
  });

  it('a one-word name with a longer one beside it is that man, not the others called just that', () => {
    const marvos = footballerNamesOf(buildUniverse('marvos', [
      man('gaspo', 'Marvo Gaspo', 90, ['Marvo', 'მარვო გასპო']), man('one', 'Marvo', 10, ['Marvo Pinnel Trusk']), man('two', 'Marvo', 34, ['Marvo Ollan Brelk', 'მარვო ოლანი']),
    ]));
    const listed = (...aliases: string[]) => nameList([{ names: ['Marvo'], aliases }], { people: true });
    for (const text of ['Marvo', 'Gaspo', 'Marvo Gaspo', 'მარვო გასპო']) expect(readName(listed('Marvo Gaspo'), text, marvos).kind, text).toBe('one');
    for (const text of ['Marvo Pinnel Trusk', 'Marvo Ollan Brelk', 'მარვო ოლანი']) expect(readName(listed('Marvo Gaspo'), text, marvos).kind, text).not.toBe('one');
  });

  it('a nobody who shares the longer name does not take the famous man\'s place', () => {
    const two = footballerNamesOf(buildUniverse('nobody', [man('star', 'Marvo', 50, ['Marvo Gaspo Trusk', 'მარვო გასპო']), man('small', 'Marvo', 0, ['Marvo Gaspo'])]));
    expect(readName(nameList([{ names: ['Marvo'], aliases: ['Marvo Gaspo'] }], { people: true }), 'მარვო გასპო', two).kind).toBe('one');
  });

  it('no slip of a one-word name counts while the names it must be checked against are missing', () => {
    const list = nameList([{ names: ['مارفينيو'], aliases: ['مارفينهو غاسبو'] }], { people: true });
    expect(readName(list, 'مارفينهو', footballerNamesOf(universe)).kind).not.toBe('one');
  });

  it('a list that does not say which name it shows still knows him by his whole one', () => {
    const vans = footballerNamesOf(buildUniverse('vans', [man('pim', 'Pim van Dorsel', 30, ['ვან დორსელი', 'პიმ ვან დორსელი']), man('olo', 'Olo van Dorsel', 90, ['ვან დორსელი', 'ოლო ვან დორსელი'])]));
    const list = nameList([{ names: [], aliases: ['pim van dorsel', 'van dorsel', 'ვან დორსელი'] }], { people: true });
    expect(readName(list, 'პიმ ვან დორსელი', vans).kind).toBe('one');
    expect(readName(list, 'ოლო ვან დორსელი', vans).kind).not.toBe('one');
  });

  it('a surname-first name of somebody else is no slip, and a long run of one letter is no name', () => {
    const keans = footballerNamesOf(buildUniverse('turned', [man('roy', 'Roy Pinnel', 60), man('rob', 'Rop Pinnel', 50)]));
    const list = nameList([{ names: ['Roy Pinnel'], aliases: ['Pinnel Roy'], pid: 'roy' }], { people: true });
    expect(readName(list, 'Pinnel Rop', keans).kind).not.toBe('one');
    expect(readName(list, 'ა'.repeat(60), keans).kind).toBe('unknown');
  });

  it('is found among all footballers when nobody is spelt so', () => {
    expect(universe.understood('ჰინგერა')).toEqual(['hinguera']);
    expect(universe.understood('დზორბო')).toEqual(['dzorbo']);
    // Hardly anybody knows him: a sound alone is too many people.
    expect(universe.understood('მურენდი')).toEqual([]);
    expect(universe.understood('არვიცი')).toEqual([]);
  });
});

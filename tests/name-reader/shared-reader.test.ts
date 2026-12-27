import { describe, expect, it } from 'vitest';
import { namesFootballer } from '../../src/modules/name-reader/accepted-answer.js';
import { nameList, readName } from '../../src/modules/name-reader/name-reader.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildArabicIndex, buildGreekIndex, buildRussianIndex, buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { matchAnswerV2 } from '../../src/realtime/possession-answer-matching.js';
import { fuzzyMatchesAnswer } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';

// Invented names only (the repository is public).
const man = (pid: string, name: string, fame: number, aliases: string[] = []): UniversePlayer => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases });
const MEN = [
  man('kvern', 'Zoltik Kvernatskel', 90), man('schmar', 'Bastor Schmarveiger', 80), man('jorvin', 'Jubo Jorvingham', 85),
  man('quell', 'Oleg Quellbrook', 70), man('quellb', 'Pim Quellbrock', 45), man('varnik', 'Tomas Varnik', 80), man('varnak', 'Olo Varnak', 60),
  man('teddo', 'Teddo', 90), man('teddok', 'Teddok Olm', 40), man('dule', 'Bako Dule', 60), man('nobody', 'Kverna Tskeli', 3),
  man('moss', 'Arlan Moss', 50), man('moss2', 'Teo Moss', 30), man('vollen', 'Rud Vollen', 40), man('fullen', 'Rik Fullen', 60),
  man('junko', 'Junko Tavaka', 29), man('ao', 'Ao Tavaka', 32), man('pelim', 'Thorvik Pelim', 45, ['Thorvik']), man('zand', 'Thorvik Zand', 44),
  man('gusto', 'Gustavik Orlen', 90, ['Gustavik']), man('gusto2', 'Gustavik Prell', 21), man('sarkand', 'Sarkandor', 40), man('nadek', 'Ivo Nadek', 39), man('lon', 'Zed Amari Lon', 60), man('rilon', 'Ama Rilon', 11),
  man('dorin', 'Dorin Velmar', 28), man('jordan', 'Jordan Velmar', 46), man('selka', 'Branko Selkarov', 47), man('selko', 'Brusto Selkarov', 13), man('lesser', 'Ivo Prandtl', 15),
  man('zandro', 'Zandro Kelmar', 50), man('zandro2', 'Zandro', 4, ['Zandro Kelmar']), man('zandro3', 'Zandro Pellix', 100),
  man('orlan', 'Tavo Orlanski', 60), man('selb', 'Miko Selbrand', 50, ['Miko Selbrand Orlanski']), man('tervin', 'Aldo Tervin', 12), man('tarvin', 'Rado Tarvin', 67), man('xhav', 'Tomas Xhavolli', 50), man('xhav2', 'Olo Xhavolli', 45, ['ოლო ჯავოლი']), man('develk', 'Tomas de Velk', 80), man('develk2', 'Ruben de Velk', 12, ['დე ველკ']), man('varnok', 'Pir Varnok', 12), man('dorin2', 'Dorin van der Zelmar', 28), man('jordan2', 'Jordan van der Zelmar', 46),
];
const UNIVERSE = buildUniverse('shared', MEN);
const RUSSIAN = buildRussianIndex('ru-1', [man('varnik', 'Томас Варник', 80), man('varnak', 'Оло Варнак', 60)]);
const GREEK = buildGreekIndex('el-1', [man('varnik', 'Τόμας Βάρνικ', 80)]);
const ARABIC = buildArabicIndex('ar-1', [man('varnik', 'توماس فارنيك', 80)]);
const LIST = spellingsOf('sp-1', [
  { pid: 'kvern', spellings: ['zoltinho', 'კვერნა', 'кверна', 'kvernadona'] },
  { pid: 'varnik', spellings: ['the varnish', 'varnoush'] },
  { pid: 'dule', spellings: ['dulinho'] }, { pid: 'moss', spellings: ['dulinho'] }, { pid: 'sarkand', spellings: ['pelimba'] }, { pid: 'develk', spellings: ['დე ველკ'] },
]);
const NAMES = footballerNamesOf(UNIVERSE, GREEK, { russian: () => RUSSIAN, arabic: () => ARABIC, spellings: LIST });
const PLAIN = footballerNamesOf(UNIVERSE, GREEK, { russian: () => RUSSIAN, arabic: () => ARABIC });
const answer = (pid: string): string[] => { const name = UNIVERSE.player(pid)!.name; return [...new Set([name, name.split(' ').at(-1)!])]; };
const right = (text: string, pid: string, names = NAMES): boolean => namesFootballer(text, answer(pid), names);

describe('one footballer’s accepted names, read with every footballer’s', () => {
  it('a name typed by ear is his, in every alphabet', () => {
    for (const text of ['kvernackel', 'kvernatskeli', 'კვერნაცკელ', 'კვერნაცკელი', 'квернацкель', 'κβερνατσκελ', 'كفيرناتسكيل']) expect(right(text, 'kvern'), text).toBe(true);
    for (const text of ['shmarvaiger', 'შმარვაიგერი', 'шмарвайгер']) expect(right(text, 'schmar'), text).toBe(true);
    for (const text of ['jorvingem', 'ჯორვინგემი', 'джорвингем']) expect(right(text, 'jorvin'), text).toBe(true);
  });

  it('a badly misspelt long name is his while nobody else known is as near', () => {
    for (const text of ['Kverntaskl', 'Schmarvegier', 'Jorwinghan', 'Zoltik Kvernatzkl']) expect(right(text, 'kvern') || right(text, 'schmar') || right(text, 'jorvin'), text).toBe(true);
    for (const text of ['Quelbrock', 'Quellbroc']) expect(right(text, 'quell'), text).toBe(false);
    for (const text of ['Kvelbo', 'Smarge', 'Jorah']) for (const pid of ['kvern', 'schmar', 'jorvin']) expect(right(text, pid), text).toBe(false);
  });

  it('a title, a digit under the finger, the surname first and misspelt, his country beside it', () => {
    for (const text of ['sir Tomas Varnik', 'сэр Варник', 'Varnik7', 'Vamrik Tomas', 'Varnik Spain']) expect(right(text, 'varnik'), text).toBe(true);
    expect(right('Varnik Olo', 'varnik')).toBe(false);
  });

  it('a first name that is a country’s is not taken for his country', () => {
    expect(right('Velmar Jordan', 'dorin')).toBe(false);
    expect(right('Velmar Jordan', 'jordan')).toBe(true);
    expect(right('van der Zelmar Jordan', 'dorin2')).toBe(false);
    expect(right('Dorin Velmar Jordan', 'dorin')).toBe(true);
  });

  it('another known man’s name is never his, however it is typed', () => {
    for (const text of ['Varnak', 'Olo Varnak', 'Варнак', 'ვარნაკ', 'olovarnak']) expect(right(text, 'varnik'), text).toBe(false);
    expect(right('Vollen', 'fullen')).toBe(false);
    expect(right('Quellbrock', 'quell')).toBe(false);
  });

  it('a mother’s surname is not his when somebody known is called that', () => {
    const accepted = ['Miko Selbrand', 'Miko Selbrand Orlanski'];
    for (const text of ['Orlanski', 'ორლანსკი', 'Orlansky']) expect(namesFootballer(text, accepted, NAMES), text).toBe(false);
    for (const text of ['Selbrand', 'სელბრანდი', 'Selbrant', 'Miko Selbrand Orlansky']) expect(namesFootballer(text, accepted, NAMES), text).toBe(true);
    expect(right('Orlansky', 'orlan')).toBe(true);
    // Another spelling of his own surname is his, though a namesake is written so.
    expect(namesFootballer('Varnok', ['Tomas Varnik', 'Tomas Varnok'], NAMES)).toBe(true);
    expect(namesFootballer('Varnak', ['Tomas Varnik', 'Tomas Varnak'], NAMES)).toBe(false);
    // Nor is the surname they share, written in letters that sound unlike it, only the namesake's.
    expect(namesFootballer('ჯავოლი', ['Tomas Xhavolli', 'ტომას ჯავოლი'], NAMES)).toBe(true);
  });

  it('a letter alone before his surname is one of his', () => {
    for (const text of ['T. Varnik', 'T Varnyk', 'TVarnyk', 'Varnyk T', 'Varnik q', 'VArnyk']) expect(right(text, 'varnik'), text).toBe(true);
    for (const text of ['J. Varnik', 'J Varnyk', 'JVarnik']) expect(right(text, 'varnik'), text).toBe(false);
    // A list that gives his surname only: the release knows the rest, else any letter will do.
    const listed = (names: string[], pid?: string) => nameList([{ names, ...(pid ? { pid } : {}) }], { people: true });
    for (const text of ['T. Varnik', 'T Varnik', 'TVarnik']) for (const list of [listed(['Varnik'], 'varnik'), listed(['Varnik'])]) expect(readName(list, text, NAMES), text).toMatchObject({ kind: 'one' });
    expect(readName(listed(['Varnik'], 'varnik'), 'J. Varnik', NAMES).kind).not.toBe('one');
    expect(readName(listed(['Unlistov']), 'J. Unlistov', NAMES)).toMatchObject({ kind: 'one' });
    const junior = nameList([{ names: ['Unlistov'], aliases: ['Unlistov Junior'] }], { people: true });
    expect(readName(junior, 'P. Unlistov', NAMES)).toMatchObject({ kind: 'one' });
    // A finger on the wrong key is one in capitals too.
    for (const text of ['darnik', 'DArnik', 'DARNIK']) expect(right(text, 'varnik'), text).toBe(true);
    // A club's capitals are no initial.
    expect(readName(nameList([{ names: ['AC Melvan'] }], { people: false }), 'ACmelven', NAMES)).toMatchObject({ kind: 'one' });
  });

  it('a slip as near to a man everybody knows is not a little-known one’s', () => {
    expect(right('Tarvin', 'tervin')).toBe(false);
    expect(right('Turvin', 'tervin')).toBe(false);
    expect(right('Turvin', 'tarvin')).toBe(true);
    expect(right('Aldo Tervinn', 'tervin')).toBe(true);
  });

  it('a one-word name does not take a longer man’s, nor a surname his namesake’s first name', () => {
    expect(right('Tedo', 'teddo')).toBe(true);
    for (const text of ['Teddok', 'Teddok Olm']) expect(right(text, 'teddo'), text).toBe(false);
    expect(right('Moss', 'moss')).toBe(true);
    expect(right('Teo Moss', 'moss')).toBe(false);
  });

  it('a slip of a namesake is not his because the words were turned', () => {
    for (const text of ['Ao Tavka', 'Ao Tavaka', 'Tavka Ao']) expect(right(text, 'junko'), text).toBe(false);
    for (const text of ['Ao Tavka', 'Tavka Ao']) expect(right(text, 'ao'), text).toBe(true);
    expect(right('Tavka Junko', 'junko')).toBe(true);
    expect(namesFootballer('Selkarov Brusto', ['Branko Selkarov', 'Selkarov Branko', 'Selkarov'], NAMES)).toBe(false);
  });

  it('a first name alone is his only when nobody called that comes near him', () => {
    expect(right('Thorvik', 'pelim')).toBe(false);
    expect(right('Gustavik', 'gusto')).toBe(true);
    expect(right('Gustavik', 'gusto2')).toBe(false);
    expect(right('Zandro', 'zandro')).toBe(false);
  });

  const among = (text: string, pids: string[], names = NAMES): string | null => {
    const read = readName(nameList(pids.map((pid) => ({ names: answer(pid) })), { people: true }), text, names);
    return read.kind === 'one' ? pids[read.index] : null;
  };
  const alsoThorvik = (pid: string) => footballerNamesOf(UNIVERSE, GREEK, { spellings: spellingsOf('sp-6', [{ pid, spellings: ['thorvik'] }]) });

  it('two answers of a question called by the same word are nobody, whoever is better known', () => {
    expect(among('Thorvik', ['pelim', 'zand'])).toBeNull();
    const both = footballerNamesOf(buildUniverse('both', MEN.map((p) => (p.pid === 'zand' ? { ...p, aliases: ['Thorvik'] } : p))));
    expect(among('Thorvik', ['pelim', 'zand'], both)).toBeNull();
    expect(among('Thorvik', ['pelim', 'lesser'], alsoThorvik('lesser'))).toBeNull();
    // Written in the question without the word, he is still called so.
    const read = (other: { names: string[]; pid: string }) => readName(nameList([{ names: ['Thorvik Pelim'], pid: 'pelim' }, other], { people: true }), 'Thorvik', NAMES).kind;
    expect(read({ names: ['Zand'], pid: 'zand' })).not.toBe('one');
    expect(read({ names: ['Moss'], pid: 'moss' })).toBe('one');
  });

  it('a better-known man who has the word only from the spelling list stands in the way too', () => {
    expect(among('Thorvik', ['pelim', 'dule'], alsoThorvik('moss'))).toBeNull();
    expect(among('Thorvik', ['pelim', 'dule'], alsoThorvik('lesser'))).toBe('pelim');
  });

  it('a word he is known by counts among the answers of a question, when only one of them is called so and nobody better known is', () => {
    expect(among('Thorvik', ['pelim', 'moss'])).toBe('pelim');
    // Not on file as a name of his, or two in the question are called so, or a better-known man is.
    expect(among('Thorvik', ['zand', 'moss'])).toBeNull();
    expect(among('Thorvik', ['pelim', 'zand'])).toBeNull();

    expect(among('Zandro', ['zandro', 'moss'])).toBeNull();
    // The spelling list may give the word too, and only in a question.
    const said = footballerNamesOf(UNIVERSE, GREEK, { spellings: spellingsOf('sp-5', [{ pid: 'dorin', spellings: ['dorin'] }]) });
    expect(among('Dorin', ['dorin', 'moss'], PLAIN)).toBeNull();
    expect(among('Dorin', ['dorin', 'moss'], said)).toBe('dorin');
  });

  it('his own name with other spaces in it than somebody else’s', () => {
    expect(right('Amari Lon', 'lon')).toBe(true);
  });

  it('is nobody for an answer that is no footballer, a text that is empty or while the names are loading', () => {
    expect(namesFootballer('varnic rovers', ['Varnik Rovers'], NAMES)).toBe(false);
    for (const text of ['', ' ', '?', '7']) expect(right(text, 'varnik'), text).toBe(false);
    expect(namesFootballer('Varnyk', answer('varnik'), null)).toBe(false);
    expect(namesFootballer('Varnyk', answer('varnik'), { ...NAMES, pending: () => true })).toBe(false);
  });
});

describe('the spelling list', () => {
  it('a listed nickname or habitual misspelling is his in any game, spaces and accents ignored', () => {
    for (const text of ['zoltinho', 'Zoltinhó', 'კვერნა', 'Кверна', 'kverna dona']) {
      expect(right(text, 'kvern', PLAIN), `${text} without the list`).toBe(false);
      expect(right(text, 'kvern'), text).toBe(true);
    }
  });

  it('a surname with its particle stays his, though a lesser man has it too', () => {
    expect(right('დე ველკ', 'develk')).toBe(true);
  });

  it('a slip in a listed spelling opens the same', () => {
    expect(right('varnouch', 'varnik')).toBe(true);
    expect(right('zoltinno', 'kvern')).toBe(true);
    expect(right('moltinho', 'kvern')).toBe(false);
  });

  it('a spelling of two men names either where only one is an answer, and both where both are', () => {
    expect(right('dulinho', 'dule')).toBe(true);
    expect(right('dulinho', 'moss')).toBe(true);
    const both = nameList(['dule', 'moss'].map((pid) => ({ names: [UNIVERSE.player(pid)!.name], pid })), { people: true });
    expect(readName(both, 'dulinho', NAMES)).toMatchObject({ kind: 'several', indexes: [0, 1] });
  });

  it('a one-word footballer is read with it too, a country he is called like is not', () => {
    for (const text of ['Sarkandorr', 'pelimba']) expect(namesFootballer(text, ['Sarkandor'], NAMES), text).toBe(true);
    const namesake = footballerNamesOf(buildUniverse('land', [man('land', 'Portugal', 60)]), null, { spellings: spellingsOf('sp-3', [{ pid: 'land', spellings: ['pelimba'] }]) });
    expect(namesFootballer('pelimba', ['Portugal'], namesake)).toBe(false);
  });

  it('a spelling listed for somebody else is not taken by its sound, nor as a badly misspelt name', () => {
    const theirs = footballerNamesOf(UNIVERSE, GREEK, { spellings: spellingsOf('sp-4', [{ pid: 'dule', spellings: ['shmarvaiger', 'zoltik kvernatzkl'] }]) });
    expect(right('shmarvaiger', 'schmar', theirs)).toBe(false);
    expect(right('shmarvaiger', 'schmar')).toBe(true);
    expect(right('Zoltik Kvernatzkl', 'kvern', theirs)).toBe(false);
    expect(right('Zoltik Kvernatzkl', 'kvern')).toBe(true);
  });

  it('never gives away a household name that was listed for somebody else by mistake', () => {
    const wrong = footballerNamesOf(UNIVERSE, GREEK, { russian: () => RUSSIAN, arabic: () => ARABIC, spellings: spellingsOf('sp-2', [{ pid: 'varnik', spellings: ['olo varnak', 'varnak', 'ivo nadek', 'thorvik', 'ivo prandtl', 'ivo prandl', 'prandtl ivo'] }]) });
    for (const text of ['olo varnak', 'olovarnak', 'varnak', 'ivo nadek', 'Nadek Ivo', 'ivo prandtl', 'ivoprandtl', 'prandtl ivo']) expect(right(text, 'varnik', wrong), text).toBe(false);
  });
});

describe('the games read with it', () => {
  const texts: Array<[string, boolean]> = [['კვერნაცკელი', true], ['Kverntaskl', true], ['zoltinho', true], ['Varnak', false], ['Kvelbo', false]];

  it('Quiz Match and the daily games take what their own rules refuse, and say so', () => {
    for (const [text, taken] of texts) {
      expect(fuzzyMatchesAnswer(text, answer('kvern'), { names: NAMES }), text).toBe(taken);
      expect(matchAnswerV2(text, answer('kvern'), NAMES) !== null, text).toBe(taken);
    }
    expect(matchAnswerV2('კვერნაცკელი', answer('kvern'), null)).toBeNull();
    expect(matchAnswerV2('კვერნაცკელი', answer('kvern'), NAMES)?.kind).toBe('reader');
    expect(matchAnswerV2('Kvernatskel', answer('kvern'), NAMES)?.kind).not.toBe('reader');
  });

  it('Sky Shot takes them for the listed man, and never on a list that is not of people', () => {
    installFootballerNames(NAMES);
    try {
      const answers = ['varnak', 'kvern'].map((pid) => ({ name: { en: UNIVERSE.player(pid)!.name }, alt: [], tier: 1 }));
      const people = buildMatcher(answers as never, true);
      for (const [text, taken] of texts) if (text !== 'Varnak') expect(people.find(text), text).toBe(taken ? 1 : null);
      expect(people.find('Varnak')).toBe(0);
      expect(buildMatcher(answers as never, false).find('zoltinho')).toBeNull();
      expect(people.read('zoltinho')).toBe(1);
      expect(people.exact('zoltinho')).toBeNull();
      expect(buildMatcher(answers as never, false).read('Zoltik Kvernatskel')).toBeNull();
    } finally { installFootballerNames(null); }
  });

  it('Sky Shot reads no word a stored spelling adds to a name, nor another known man’s name as a slip', () => {
    installFootballerNames(NAMES);
    try {
      const people = buildMatcher([
        { name: { en: 'Tomas Varnik' }, alt: ['Tomas Varnik Rovers', 'TV'], tier: 1 }, { name: { en: 'Olo Varnat' }, alt: [], tier: 2 },
      ] as never, true);
      for (const text of ['Rovers', 'tivi', 'Varnak', 'Olo Varnak']) expect(people.find(text), text).toBeNull();
      expect(people.find('Tomas Varnik Rovers')).toBe(0);
      expect(people.find('Varnyk')).toBe(0);
    } finally { installFootballerNames(null); }
  });
});

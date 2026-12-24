/**
 * What a typed name may miss, and what it may not. The web and the backend each hold this table and test it with
 * their own copy of the matcher, so keep the two copies the same. Every name is invented.
 */
export const OLEG = ['Oleg Quellbrook', 'Oleg Tarvin Quellbrook', 'ოლეგ კველბრუკი', 'Квелбрук Олег', 'Олег Квелбрук'];
export const PARTICLES = ['Taro van Dremmel', 'ტარო ვან დრემელი'];
export const DEL = ['Sandro Del Mirano'];
export const MAC = ['Enzo Mac Orrin'];
export const JUNIOR = ['Velinho Júnior', 'Velinho Jr'];
export const APOSTROPHE = ["Sami Orti'o"];
export const LETTERS = ['Żelisław Bładyński', 'Mørten Skjølberg', 'Đorđe Veđak', 'Ümit Kılıçay', 'Jörg Weißhaupt'];
export const TURNED = ['Dremmel Taro van', 'Taro van Dremmel'];
export const SHORT = ['Demo Ba', 'Ze Rolberto', 'Ilo Sonn'];
export const NICKNAME = ['Quimbo', 'Adalberto Quimaro da Silveira'];

/** [typed, accepted answers, right, why] */
export const ANSWER_CASES: Array<[string, string[], boolean, string]> = [
  ['Oleg Quellbrook', OLEG, true, 'the whole name'],
  ['  oleg   QUELLBROOK ', OLEG, true, 'spaces and capitals'],
  ['Quellbrook', OLEG, true, 'the surname'],
  ['კველბრუკი', OLEG, true, 'the Georgian surname'],
  ['Квелбрук', OLEG, true, 'the Russian surname'],
  ['Quellbrook Oleg', OLEG, false, 'turned round, and no list turns it'],
  ['Tarvin Quellbrook', OLEG, true, 'the end of the long name'],
  ['Oleg Tarvin', OLEG, true, 'two of his names'],
  ['Quelbrook', OLEG, true, 'one letter left out'],
  ['Quellbroook', OLEG, true, 'one letter too many'],
  ['Quellbrok', OLEG, true, 'one letter of a double left out'],
  ['Qeullbrook', OLEG, true, 'neighbours swapped'],
  ['Qeullbrok', OLEG, true, 'a swap and a slip'],
  ['Qeulbrokk', OLEG, false, 'more than two slips'],
  ['OlegQuellbrook', OLEG, true, 'no space'],
  ['Oleg Quell brook', OLEG, true, 'a space too many'],
  ['Oelg Quellbrok', OLEG, true, 'slips in both names'],
  ['O. Quellbrook', OLEG, true, 'an initial and the surname'],
  ['Oleg', OLEG, false, 'a first name'],
  ['ოლეგ', OLEG, false, 'a Georgian first name'],
  ['Tarvin', OLEG, false, 'a middle name'],
  ['Olegg', OLEG, false, 'a slip in a first name'],
  ['brook', OLEG, false, 'a piece of a word'],
  ['Quell', OLEG, false, 'a piece of a word'],
  ['Q', OLEG, false, 'one letter'],
  ['', OLEG, false, 'nothing'],
  ['...', OLEG, false, 'no letters'],
  ['Oleg', [...OLEG, 'Oleg'], true, 'a first name the content lists'],

  ['Dremmel', PARTICLES, true, 'the surname without van'],
  ['van Dremmel', PARTICLES, true, 'the surname with van'],
  ['vandremmel', PARTICLES, true, 'joined words'],
  ['ვანდრემელი', PARTICLES, true, 'joined Georgian words'],
  ['ვან დრემელ', PARTICLES, true, 'no Georgian ending'],
  ['van Dremel', PARTICLES, true, 'a slip after van'],
  ['ven Dremmel', PARTICLES, true, 'a slip in van'],
  ['van', PARTICLES, false, 'only van'],
  ['ვან', PARTICLES, false, 'only the Georgian van'],
  ['Taro', PARTICLES, false, 'a first name'],
  ['Taro van', PARTICLES, false, 'a first name and van'],
  ['delmirano', DEL, true, 'joined words'],
  ['del mirrano', DEL, true, 'a slip'],
  ['de lmirano', DEL, true, 'the space in the wrong place'],
  ['del', DEL, false, 'only del'],
  ['macorrin', MAC, true, 'joined words'],
  ['Mac', MAC, false, 'only mac'],
  ['Orrin', MAC, true, 'without mac'],
  ['Dremmel', TURNED, true, 'the surname of a turned name'],
  ['van', TURNED, false, 'only van, at the end of a turned name'],

  ['Velinho', JUNIOR, true, 'without junior'],
  ['Junior', JUNIOR, false, 'only junior'],
  ['Jr', JUNIOR, false, 'only jr'],
  ['Velinho Junior', JUNIOR, true, 'with junior'],
  ['Vellinho', JUNIOR, true, 'a slip'],
  ['Ortio', APOSTROPHE, true, 'without the apostrophe'],
  ["Orti'o", APOSTROPHE, true, 'with it'],
  ['Orti’o', APOSTROPHE, true, 'with the curly one'],
  ['Orti', APOSTROPHE, true, 'up to it'],
  ['o', APOSTROPHE, false, 'after it'],

  ['Bladynski', LETTERS, true, 'ł and ń'],
  ['Skjolberg', LETTERS, true, 'ø'],
  ['Vedak', LETTERS, true, 'đ'],
  ['Dorde Vedak', LETTERS, true, 'đ twice'],
  ['Kilicay', LETTERS, true, 'ı and ç'],
  ['KILIÇAY', LETTERS, true, 'capital I for ı'],
  ['Weisshaupt', LETTERS, true, 'ß'],
  ['Weishaupt', LETTERS, true, 'one s for ß'],

  ['Ba', SHORT, true, 'a surname of two letters'],
  ['Bo', SHORT, false, 'another one'],
  ['Sonn', SHORT, true, 'a surname of four letters'],
  ['Sona', SHORT, false, 'no slip in four letters'],
  ['Rolbert', SHORT, true, 'one letter left out of nine'],
  ['Ze', SHORT, false, 'a first name of two letters'],

  ['Quimbo', NICKNAME, true, 'the nickname'],
  ['Quimob', NICKNAME, true, 'its last letters swapped'],
  ['Silveira', NICKNAME, true, 'his surname'],
  ['Silva', NICKNAME, false, 'another surname'],
  ['da', NICKNAME, false, 'a particle'],
  ['Adalberto', NICKNAME, false, 'a first name'],
];

import { describe, expect, it } from 'vitest';
import { buildDirectory, judge, withArabic, withGreek, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { ambiguousChoices, entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';

// Invented footballers only: the repository is public.
const E = (eid: string, name: string, fame: number): TenableEntity => ({ eid, name, known: name.split(' ')[1], fame, aliases: [], qualifier: null });
const directory = buildDirectory('player', 'rel', [
  E('rik', 'Rik Zeller', 30), E('tam', 'Tam Zeller', 20), E('pol', 'Pol Zeller', 10),
  E('ana', 'Ana Brode', 25), E('ben', 'Ben Brode', 25),
  E('kai', 'Kai Morrow', 40),
]);
// Pol Zeller and Ben Brode are uncovered (no numbers in our source).
const coverage = new Set(['rik', 'tam', 'ana', 'kai']);
const board = (entries: Array<[string, number]>): Board => ({ directory, coverage, entries: entriesOf({ entries: entries.map(([eid, value]) => ({ eid, value })) }) });
const read = (b: Board, text: string, used: string[] = []) => readDart(b, new Set(used), 501, text, null);

describe('Darts 501: a shared surname whose best-known holder is covered is read against the category', () => {
  it('its holder in the category scores, even when a less-known namesake is uncovered', () => {
    expect(directory.identify('Zeller')).toEqual({ kind: 'ambiguous' });
    expect(read(board([['tam', 40]]), 'Zeller')).toMatchObject({ free: false, verdict: 'score', eid: 'tam', value: 40 });
    // Two holders on the board: free "please choose", also when one was already thrown (owner rule 2026-12-30).
    expect(read(board([['rik', 7], ['tam', 40]]), 'Zeller')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(read(board([['rik', 7], ['tam', 40]]), 'Zeller', ['rik'])).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
  });

  it('a long typo near several footballers is read the same way when exactly one is in the category', () => {
    expect(directory.nearby('Zelller')).toEqual(['rik', 'tam', 'pol']);
    expect(read(board([['tam', 40]]), 'Zelller')).toMatchObject({ free: false, eid: 'tam', value: 40 });
    expect(read(board([['kai', 9]]), 'Zelller')).toMatchObject({ free: false, verdict: 'miss', eid: 'rik' });
    // Two of its near spellings in the category, one surname: the best known scores (owner call 2026-11-23).
    expect(read(board([['rik', 7], ['tam', 40]]), 'Zelller')).toMatchObject({ free: false, verdict: 'score', eid: 'rik', value: 7 });
  });

  it('free verdicts never depend on the category (no oracle)', () => {
    const categories: Array<Array<[string, number]>> = [[], [['rik', 1]], [['tam', 1]], [['pol', 1]], [['ana', 1]], [['ben', 1]], [['kai', 1]]];
    // Not 'Brode': an exact name with an uncovered holder now scores its one holder in the category (owner call 2026-11-18).
    for (const text of ['Zeller', 'Zelller', 'Brodde', 'Kai Morow', 'Nobody Here']) {
      const free = categories.map((entries) => read(board(entries), text)).map((r) => (r.free ? r.verdict : 'thrown'));
      expect(new Set(free).size, text).toBe(1);
    }
  });
});

describe('Darts 501: one holder of an exact shared name in the category wins over an uncovered namesake', () => {
  // Invented: Vel Ostrander is the best known and uncovered; Oma and Ilo Ostrander are covered.
  const dir = buildDirectory('player', 'rel', [E('vel', 'Vel Ostrander', 30), E('oma', 'Oma Ostrander', 25), E('ilo', 'Ilo Ostrander', 20), E('kai', 'Kai Morrow', 40)]);
  const cov = new Set(['oma', 'ilo', 'kai']);
  const b = (entries: Array<[string, number]>): Board => ({ directory: dir, coverage: cov, entries: entriesOf({ entries: entries.map(([eid, value]) => ({ eid, value })) }) });
  const ambiguous = { free: true, verdict: 'ambiguous', eid: null };

  it('scores the one board holder although a better-known namesake is uncovered', () => {
    expect(dir.identify('Ostrander')).toEqual({ kind: 'ambiguous' });
    expect(read(b([['oma', 12]]), 'Ostrander')).toMatchObject({ free: false, verdict: 'score', eid: 'oma', value: 12 });
    expect(read(b([['ilo', 5], ['kai', 9]]), 'Ostrander')).toMatchObject({ free: false, verdict: 'score', eid: 'ilo', value: 5 });
  });

  it('with two holders in the category, it stays ambiguous and free', () => {
    expect(read(b([['oma', 12], ['ilo', 5]]), 'Ostrander')).toEqual({ ...ambiguous, reason: 'board_surname' });
  });

  it('not when the one board holder is himself uncovered (typing his full name would be free)', () => {
    const vb: Board = { directory: dir, coverage: new Set(['ilo', 'kai']), entries: entriesOf({ entries: [{ eid: 'oma', value: 12 }] }) };
    expect(read(vb, 'Ostrander')).toEqual(ambiguous);
  });

  it('the guard also sees a run of words inside a full name, the name written without spaces, and three-letter stems', () => {
    const G = (eid: string, name: string, fame: number, aliases: string[]): TenableEntity => ({ eid, name, known: name.split(' ').slice(1).join(' '), fame, aliases, qualifier: null });
    const gd = buildDirectory('player', 'rel', [
      G('a1', 'Teo Van Brakel', 30, ['ვან ბრაკელი', 'ვანბრაკელი', 'ჯუნ']), G('a2', 'Rui Van Brakel', 25, ['ვან ბრაკელი', 'ვანბრაკელი', 'ჯუნ']),
      G('b1', 'Ilo Van Brakel', 20, ['ილო ვან ბრაკელი']), G('c1', 'Pak Jun', 20, ['პაკ ჯუნი']),
    ]);
    const gb = (entries: Array<[string, number]>): Board => ({ directory: gd, coverage: new Set(['a2', 'b1', 'c1']), entries: entriesOf({ entries: entries.map(([eid, value]) => ({ eid, value })) }) });
    expect(read(gb([['a2', 12]]), 'ვან ბრაკელი')).toMatchObject({ verdict: 'score', eid: 'a2' });
    expect(read(gb([['a2', 12], ['b1', 5]]), 'ვან ბრაკელი')).toEqual(ambiguous);
    expect(read(gb([['a2', 12], ['b1', 5]]), 'ვანბრაკელი')).toEqual(ambiguous);
    expect(read(gb([['a2', 12]]), 'ჯუნ')).toMatchObject({ verdict: 'score', eid: 'a2' });
    expect(read(gb([['a2', 12], ['c1', 5]]), 'ჯუნ')).toEqual(ambiguous);
  });
});

describe('Darts 501: the board holder wins only when the name is one Latin surname for everyone it may name', () => {
  const N = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name.split(' ').slice(1).join(' '), fame, aliases, qualifier: null });
  const at = (directory: ReturnType<typeof buildDirectory>, entries: Array<[string, number]>): Board => ({ directory, coverage: new Set(['b', 'c']), entries: new Map(entries) });
  const ambiguous = { free: true, verdict: 'ambiguous', eid: null };

  it('not when the typed word is only an alias some holders carry (another footballer has it as his surname)', () => {
    const d = buildDirectory('player', 'rel', [N('a', 'Teo Valcor', 30, ['Bracken']), N('b', 'Rui Valcor', 25, ['Bracken']), N('c', 'Ila Bracken', 20)]);
    expect(read(at(d, [['b', 40]]), 'Bracken')).toEqual(ambiguous);
    expect(read(at(d, [['b', 40]]), 'Valcor')).toMatchObject({ verdict: 'score', eid: 'b' });
  });

  it('not when an off-board footballer with another Latin surname ends a full alias with the typed word (Georgian, Russian, Greek)', () => {
    const ka = buildDirectory('player', 'rel', [N('a', 'Vel Herrano', 30, ['ჰერანო']), N('b', 'Oma Herrano', 25, ['ჰერანო']), N('c', 'Remo Herrana', 20, ['რემო ჰერანო'])]);
    expect(read(at(ka, [['b', 40]]), 'ჰერანო')).toEqual(ambiguous);
    expect(read(at(ka, [['b', 40]]), 'ჰერანო !')).toEqual(ambiguous);
    const kaSame = buildDirectory('player', 'rel', [N('a', 'Vel Herrano', 30, ['ჰერანო']), N('b', 'Oma Herrano', 25, ['ჰერანო']), N('c', 'Remo Herrano', 20, ['რემო ჰერანო'])]);
    expect(read(at(kaSame, [['b', 40]]), 'ჰერანო')).toMatchObject({ verdict: 'score', eid: 'b' });

    const latin = buildDirectory('player', 'rel', [N('a', 'Vel Herrano', 30), N('b', 'Oma Herrano', 25), N('c', 'Remo Herrana', 20)]);
    const ru = withRussian(latin, buildDirectory('player', 'rel', [N('a', 'Вел Херано', 30), N('b', 'Ома Херано', 25), N('c', 'Ремо Херана', 20, ['Ремо Херано'])], 'cyrillic'));
    expect(read(at(ru, [['b', 40]]), 'Херано')).toEqual(ambiguous);
    const el = withGreek(latin, buildDirectory('player', 'rel', [N('a', 'Βελ Ερράνο', 30), N('b', 'Ομα Ερράνο', 25), N('c', 'Ρέμο Ερράνα', 20, ['Ρέμο Ερράνο'])], 'greek'));
    expect(read(at(el, [['b', 40]]), 'Ερράνο')).toEqual(ambiguous);
  });

  it('also for a name of several words, spaced or written together', () => {
    const d = buildDirectory('player', 'rel', [
      N('a', 'Teo Van Brakel', 30, ['ვან ბრაკელი', 'ვანბრაკელი']), N('b', 'Rui Van Brakel', 25, ['ვან ბრაკელი', 'ვანბრაკელი']),
      N('c', 'Remo Brakell', 20, ['რემო ვან ბრაკელი']),
    ]);
    expect(read(at(d, [['b', 40]]), 'ვან ბრაკელი')).toEqual(ambiguous);
    expect(read(at(d, [['b', 40]]), 'ვანბრაკელი')).toEqual(ambiguous);
    const same = buildDirectory('player', 'rel', [
      N('a', 'Teo Van Brakel', 30, ['ვან ბრაკელი', 'ვანბრაკელი']), N('b', 'Rui Van Brakel', 25, ['ვან ბრაკელი', 'ვანბრაკელი']),
    ]);
    expect(read(at(same, [['b', 40]]), 'ვანბრაკელი')).toMatchObject({ verdict: 'score', eid: 'b' });
    // Holders know it only written together; the off-board namesake only spaced.
    const apart = buildDirectory('player', 'rel', [
      N('a', 'Teo Van Brakel', 30, ['ვანბრაკელი']), N('b', 'Rui Van Brakel', 25, ['ვანბრაკელი']), N('c', 'Remo Brakell', 20, ['რემო ვან ბრაკელი']),
    ]);
    expect(read(at(apart, [['b', 40]]), 'ვანბრაკელი')).toEqual(ambiguous);
    // The other way round: holders spaced, the off-board namesake's whole name written together.
    const together = buildDirectory('player', 'rel', [
      N('a', 'Teo Van Brakel', 30, ['ვან ბრაკელი']), N('b', 'Rui Van Brakel', 25, ['ვან ბრაკელი']), N('c', 'Remo Brakell', 20, ['რემოვანბრაკელი']),
    ]);
    expect(read(at(together, [['b', 40]]), 'ვან ბრაკელი')).toEqual(ambiguous);
  });

  it('the guard on other board entries matches whole words only, never the end of a longer one', () => {
    const d = buildDirectory('player', 'rel', [N('a', 'Vel Orr', 30), N('b', 'Oma Orr', 25), N('c', 'Ila Horr', 20)]);
    expect(read(at(d, [['b', 40], ['c', 20]]), 'Orr')).toMatchObject({ verdict: 'score', eid: 'b' });
  });

  it('letters of another script around a Latin alias do not skip the own-name check', () => {
    const d = buildDirectory('player', 'rel', [N('a', 'Tavo Lovrek', 30, ['Tern']), N('b', 'Daro Lovrek', 30, ['Tern'])]);
    for (const text of ['Tern', 'Tern\u0416', 'Tern\u03b1', 'Tern\u4e2d']) {
      expect(read({ directory: d, coverage: new Set(['a']), entries: new Map([['a', 40]]) }, text), text).toEqual(ambiguous);
    }
  });

  it('when it is not one surname, the rule before this one decides, as it did before the new win', () => {
    // Daro uncovered but far less known than Tavo: that rule reads the name as Tavo (unchanged on purpose: making these
    // free loses thousands of right answers on real boards).
    const ka = buildDirectory('player', 'rel', [N('a', 'Tavo Lovrek', 30, ['ლოვრეკი']), N('b', 'Daro Lovrek', 20, ['ლოვრეკი']), N('c', 'Rati Lovrack', 10, ['რატი ლოვრეკი'])]);
    expect(read({ directory: ka, coverage: new Set(['a']), entries: new Map([['a', 40]]) }, 'ლოვრეკი')).toMatchObject({ verdict: 'score', eid: 'a' });
    const tie = buildDirectory('player', 'rel', [N('a', 'Tavo Lovrek', 30, ['ლოვრეკი']), N('b', 'Daro Lovrek', 30, ['ლოვრეკი']), N('c', 'Rati Lovrack', 10, ['რატი ლოვრეკი'])]);
    expect(read({ directory: tie, coverage: new Set(['a']), entries: new Map([['a', 40]]) }, 'ლოვრეკი')).toEqual(ambiguous);
  });

  it('a board entry whose one-word alias ends with the name blocks it', () => {
    // Daro as well known as Tavo and uncovered: the rule before this one keeps it ambiguous.
    const ka = buildDirectory('player', 'rel', [N('a', 'Tavo Lovrek', 30, ['ლოვრეკი']), N('b', 'Daro Lovrek', 30, ['ლოვრეკი']), N('c', 'Rati Lovrek', 20, ['რატილოვრეკი'])]);
    expect(read({ directory: ka, coverage: new Set(['a', 'c']), entries: new Map([['a', 40]]) }, 'ლოვრეკი')).toMatchObject({ verdict: 'score', eid: 'a' });
    expect(read({ directory: ka, coverage: new Set(['a', 'c']), entries: new Map([['a', 40], ['c', 70]]) }, 'ლოვრეკი')).toEqual(ambiguous);
  });

  it('an own name written without spaces counts as the own name (never an alias written so)', () => {
    const d = buildDirectory('player', 'rel', [N('a', 'Teo Valcor', 30), N('b', 'Teo Valcor', 30)]);
    const b = { directory: d, coverage: new Set(['a']), entries: new Map([['a', 40]]) };
    expect(read(b, 'Teo Valcor')).toMatchObject({ verdict: 'score', eid: 'a' });
    expect(read(b, 'TeoValcor')).toMatchObject({ verdict: 'score', eid: 'a' });
  });

  it('tail words are looked up in the directory that reads the answer (a numeric last word in Greek)', () => {
    const latin = buildDirectory('player', 'rel', [N('a', 'Teo Smoll', 30), N('b', 'Rui Smoll', 30), N('c', 'Remo Jarvik', 20)]);
    const el = withGreek(latin, buildDirectory('player', 'rel', [
      N('a', 'Τεο Σμολ', 30, ['Σμολ 2']), N('b', 'Ρουι Σμολ', 30, ['Σμολ 2']), N('c', 'Ρεμο Τζαρβικ', 20, ['Ρεμο Σμολ 2']),
    ], 'greek'));
    const b = { directory: el, coverage: new Set(['b']), entries: new Map([['b', 40]]) };
    expect(el.namesakes('Σμολ 2')).toEqual(['a', 'b']);
    expect(read(b, 'Σμολ 2')).toEqual(ambiguous);
  });
});

describe('Darts 501: one spelling for different Latin surnames scores its one holder in the category (Georgian, Russian, Greek)', () => {
  const N = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name.split(' ').slice(1).join(' ') || name, fame, aliases, qualifier: null });
  // Invented: "Pavo Rellin" and "Gio Rellyn" are both "რელინი" in Georgian.
  const ka = buildDirectory('player', 'rel', [
    N('pav', 'Pavo Rellin', 45, ['პავო რელინი', 'რელინი']), N('gio', 'Gio Rellyn', 42, ['ჯიო რელინი', 'რელინი']),
    N('mon', 'Tavinho', 40, ['ტავინიო']), N('tav', 'Lu Tavinyo', 30, ['ტავინიო']),
    N('tag', 'Remo Ostin', 30, ['რემო ოსტინი', 'ბორა']), N('bor', 'Ilo Borah', 25, ['ილო ბორა', 'ბორა']),
    N('kai', 'Kai Morrow', 40, ['კაი მოროუ', 'მოროუ']), N('rel', 'Dino Relini', 10, ['დინო რელინის']),
  ]);
  const cov = new Set(['pav', 'gio', 'mon', 'tav', 'tag', 'bor', 'kai', 'rel']);
  const at = (entries: Array<[string, number]>, coverage: ReadonlySet<string> = cov): Board => ({ directory: ka, coverage, entries: new Map(entries) });
  const ambiguous = { free: true, verdict: 'ambiguous', eid: null };

  it('scores the one holder in the category, whichever of them it is', () => {
    expect(ka.identify('რელინი')).toEqual({ kind: 'ambiguous' });
    expect(read(at([['pav', 40], ['kai', 9]]), 'რელინი')).toMatchObject({ free: false, verdict: 'score', eid: 'pav', value: 40 });
    expect(read(at([['gio', 30]]), 'რელინი')).toMatchObject({ free: false, verdict: 'score', eid: 'gio', value: 30 });
  });

  it('none or both of them in the category, or the one uncovered: ambiguous and free as before; the one thrown already is said again', () => {
    expect(read(at([['kai', 9]]), 'რელინი')).toEqual(ambiguous);
    expect(read(at([['pav', 40], ['gio', 30]]), 'რელინი')).toEqual({ ...ambiguous, reason: 'board_surname' });
    expect(read(at([['pav', 40]]), 'რელინი', ['pav'])).toEqual({ free: true, verdict: 'repeat', eid: 'pav' });
    // A miss thrown before makes nothing free that was not.
    expect(read(at([['kai', 9]]), 'რელინი', ['pav'])).toEqual(ambiguous);
    expect(read(at([['pav', 40]], new Set(['gio'])), 'რელინი')).toEqual(ambiguous);
  });

  it('never on a lone spelling alone, a one-name footballer\'s included (it may be a tag)', () => {
    expect(read(at([['mon', 12]]), 'ტავინიო')).toEqual(ambiguous);
    expect(read(at([['tav', 12]]), 'ტავინიო')).toEqual(ambiguous);
  });

  it('never with a Latin letter in the text, one the normaliser drops included', () => {
    expect(read(at([['pav', 40]]), 'რელინი a')).toEqual(ambiguous);
    expect(read(at([['pav', 40]]), 'რელინი ə')).toEqual(ambiguous);
  });

  it('never when another entry in the category may be meant (a near form of one of his names)', () => {
    expect(read(at([['pav', 40], ['rel', 5]]), 'რელინი')).toEqual(ambiguous);
    // Within a typo of his name of several words written together.
    const d = buildDirectory('player', 'rel', [
      N('pd', 'Pavo Derini', 45, ['პავო დერინი', 'დერინი']), N('gd', 'Gio Deryni', 42, ['ჯიო დერინი', 'დერინი']), N('rd', 'Rio De Rina', 40, ['რიო დე რინა', 'დე რინა']),
    ]);
    const b = (entries: Array<[string, number]>): Board => ({ directory: d, coverage: new Set(['pd', 'gd', 'rd']), entries: new Map(entries) });
    expect(read(b([['pd', 40]]), 'დერინი')).toMatchObject({ verdict: 'score', eid: 'pd' });
    expect(read(b([['pd', 40], ['rd', 20]]), 'დერინი')).toEqual(ambiguous);
    // Typed in Latin, an exact shared surname keeps the Latin rule: a near run of another entry's words does not block it.
    const latin = buildDirectory('player', 'rel', [N('pd', 'Pavo Derini', 45), N('gd', 'Gio Derini', 42), N('rd', 'Rio De Rina', 40)]);
    const lb = { directory: latin, coverage: new Set(['gd', 'rd']), entries: new Map([['gd', 30], ['rd', 20]]) };
    expect(read(lb, 'Derini')).toMatchObject({ free: false, verdict: 'score', eid: 'gd' });
  });

  it('a reading of the spelling as its dominant holder outside the category gives way to its one holder in it', () => {
    // Invented: "Ugo Selle" dominates "სელე", which is also "Rio Sollé" in Georgian.
    const d = buildDirectory('player', 'rel', [N('ugo', 'Ugo Selle', 60, ['უგო სელე', 'სელე']), N('rio', 'Rio Sollé', 25, ['რიო სელე', 'სელე']), N('kai', 'Kai Morrow', 40)]);
    const b = (entries: Array<[string, number]>): Board => ({ directory: d, coverage: new Set(['ugo', 'rio', 'kai']), entries: new Map(entries) });
    expect(d.identify('სელე')).toEqual({ kind: 'entity', eid: 'ugo' });
    expect(read(b([['rio', 14]]), 'სელე')).toMatchObject({ free: false, verdict: 'score', eid: 'rio', value: 14 });
    expect(read(b([['kai', 9]]), 'სელე')).toMatchObject({ free: false, verdict: 'miss', eid: 'ugo' });
    // Both holders on the board: free "please choose" (even when Ugo dominates, and also after one is thrown).
    expect(read(b([['ugo', 7], ['rio', 14]]), 'სელე')).toEqual({ ...ambiguous, reason: 'board_surname' });
    // Said again: free. With one holder on the board it is a repeat; with both on the board it stays ambiguous; his full name costs the dart.
    expect(read(b([['rio', 14]]), 'სელე', ['rio'])).toEqual({ free: true, verdict: 'repeat', eid: 'rio' });
    expect(read(b([['ugo', 7], ['rio', 14]]), 'სელე', ['rio'])).toEqual({ ...ambiguous, reason: 'board_surname' });
    expect(read(b([['ugo', 7], ['rio', 14]]), 'სელე', ['ugo', 'rio'])).toEqual({ ...ambiguous, reason: 'board_surname' });
    expect(read(b([['rio', 14]]), 'უგო სელე', ['rio'])).toMatchObject({ free: false, verdict: 'miss', eid: 'ugo' });
  });

  it('Russian and Greek spellings follow the same rule', () => {
    const latin = buildDirectory('player', 'rel', [N('pav', 'Pavo Rellin', 45), N('gio', 'Gio Rellyn', 42)]);
    const ru = withRussian(latin, buildDirectory('player', 'rel', [N('pav', 'Паво Реллин', 45), N('gio', 'Джо Реллин', 42)], 'cyrillic'));
    const el = withGreek(latin, buildDirectory('player', 'rel', [N('pav', 'Πάβο Ρέλιν', 45), N('gio', 'Τζο Ρέλιν', 42)], 'greek'));
    for (const [d, text] of [[ru, 'Реллин'], [el, 'Ρέλιν']] as const) {
      expect(read({ directory: d, coverage: new Set(['pav', 'gio']), entries: new Map([['gio', 30]]) }, text)).toMatchObject({ verdict: 'score', eid: 'gio' });
      expect(read({ directory: d, coverage: new Set(['pav', 'gio']), entries: new Map() }, text)).toEqual(ambiguous);
    }
  });

  it('free verdicts never depend on the category (no oracle)', () => {
    const ids = ['pav', 'gio', 'mon', 'tav', 'tag', 'bor', 'kai', 'rel'];
    const categories: Array<Array<[string, number]>> = [[], ids.map((e) => [e, 1])].concat(ids.map((e) => [[e, 1]]));
    for (const text of ['რელინი', 'ტავინიო', 'ბორა']) {
      const free = categories.map((entries) => read(at(entries), text)).map((r) => (r.free ? r.verdict : 'thrown'));
      expect(new Set(free).size, text).toBeLessThanOrEqual(2);
      expect(free.filter((v) => v !== 'thrown' && v !== 'ambiguous'), text).toEqual([]);
    }
  });
});

describe('Darts 501: a short Latin typo with one dominant near spelling reads as him', () => {
  const N = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name.split(' ').slice(1).join(' '), fame, aliases, qualifier: null });
  // Invented. "Havren" is a letter from Havrenz and Havrena; Havrenz is far better known.
  const d = buildDirectory('player', 'rel', [
    N('hz', 'Kai Havrenz', 90, ['კაი ჰავრენცი', 'ჰავრენცი']), N('ha', 'Joe Havrena', 5, ['ჯო ჰავრენა', 'ჰავრენა']),
    N('dg', 'Ivo Dorgan', 80), N('dl', 'Ari Dorgal', 3), N('dn', 'Teo Dorganelli', 50),
    N('ml', 'Uri Melkan', 50), N('mk', 'Sem Melkon', 40), N('sm', 'Ola Smeek', 30), N('sk', 'Ilo Smeel', 5),
    N('kai', 'Kai Morrow', 40),
  ]);
  const cov = new Set(['hz', 'ha', 'dg', 'dl', 'dn', 'ml', 'mk', 'sm', 'sk', 'kai']);
  const at = (entries: Array<[string, number]>, coverage: ReadonlySet<string> = cov): Board => ({ directory: d, coverage, entries: new Map(entries) });
  const ambiguous = { free: true, verdict: 'ambiguous', eid: null };

  it('scores him in the category and misses without him, as his name would', () => {
    expect(d.identify('Havren')).toEqual({ kind: 'ambiguous' });
    expect(d.nearby('Havren')).toEqual([]);
    expect(read(at([['hz', 27], ['kai', 9]]), 'Havren')).toMatchObject({ free: false, verdict: 'score', eid: 'hz', value: 27 });
    expect(read(at([['kai', 9]]), 'Havren')).toMatchObject({ free: false, verdict: 'miss', eid: 'hz' });
    // The less-known near spelling in the category does not score: the typo reads as the dominant one.
    expect(read(at([['ha', 12]]), 'Havren')).toMatchObject({ free: false, verdict: 'miss', eid: 'hz' });
    expect(read(at([['hz', 27]]), 'Havren', ['hz'])).toEqual({ free: true, verdict: 'repeat', eid: 'hz' });
  });

  it('a Georgian text is read by its sound, not by letters it is near to', () => {
    // Nobody is written "ჰავრენც"; it sounds just like Havrenz, and not like Havrena.
    expect(d.nearby('ჰავრენც')).toEqual([]);
    expect(read(at([['hz', 27]]), 'ჰავრენც')).toMatchObject({ free: false, verdict: 'score', eid: 'hz', value: 27 });
    for (const entries of [[['ha', 12]], []] as Array<Array<[string, number]>>) {
      expect(read(at(entries), 'ჰავრენც')).toMatchObject({ free: false, verdict: 'miss', eid: 'hz' });
    }
  });

  it('a Georgian surname by sound is a listed namesake\'s too, as in Latin', () => {
    for (const fame of [25, 15]) {
      const family = buildDirectory('player', 'rel', [N('uri', 'Uri Tellok', 60), N('ben', 'Ben Tellok', fame)]);
      const board = (entries: Array<[string, number]>): Board => ({ directory: family, coverage: new Set(['uri', 'ben']), entries: new Map(entries) });
      for (const text of ['Tellok', 'ტელოკი', 'ტელოყი']) expect(read(board([['ben', 14]]), text), text).toMatchObject({ free: false, verdict: 'score', eid: 'ben' });
    }
  });

  it('a short Georgian name is read by its sound, and a listed one of several men with that very name', () => {
    const short = buildDirectory('player', 'rel', [N('bako', 'Uri Bako', 60), N('t1', 'Ola Tellok', 50), N('t2', 'Ben Tellok', 45)]);
    const board = (eid: string): Board => ({ directory: short, coverage: new Set(['bako', 't1', 't2']), entries: new Map([[eid, 14]]) });
    expect(read(board('bako'), 'ბაკო')).toMatchObject({ verdict: 'score', eid: 'bako' });
    for (const text of ['Tellok', 'ტელოკი']) expect(read(board('t2'), text), text).toMatchObject({ verdict: 'score', eid: 't2' });
  });

  it('a short Georgian first name is not the sound of somebody\'s surname', () => {
    const named = buildDirectory('player', 'rel', [N('ben', 'Uri Bentt', 60), N('first', 'Ben Tellok', 50, ['ბენ ტელოკი'])]);
    for (const text of ['ბენ', 'ბენი']) {
      expect(read({ directory: named, coverage: new Set(['ben', 'first']), entries: new Map([['ben', 9]]) }, text), text).toMatchObject({ free: true });
    }
  });

  it('a slip in a famous man\'s name is not a little-known one typed surname first', () => {
    const swap = buildDirectory('player', 'rel', [N('davis', 'Simon Davis', 30), N('simon', 'Davi Simon', 2)]);
    expect(read({ directory: swap, coverage: new Set(['davis', 'simon']), entries: new Map([['davis', 9]]) }, 'Simon Davi')).toMatchObject({ verdict: 'score', eid: 'davis' });
  });

  it('never the sound of one man when it is another man\'s surname on file', () => {
    const rivals = buildDirectory('player', 'rel', [N('ver', 'Olo Verreta', 50), N('fer', 'Ugo Ferreta', 15, ['უგო ფერეტა'])]);
    for (const entries of [[['fer', 9]], [['ver', 9]]] as Array<Array<[string, number]>>) {
      expect(read({ directory: rivals, coverage: new Set(['ver', 'fer']), entries: new Map(entries) }, 'ფერეტა')).not.toMatchObject({ eid: 'ver' });
    }
  });

  it('a Georgian text that sounds like two people alike costs no dart', () => {
    const twins = buildDirectory('player', 'rel', [N('a', 'Uri Tellok', 60), N('b', 'Ola Telok', 55)]);
    for (const entries of [[['kai', 9]], []] as Array<Array<[string, number]>>) {
      expect(read({ directory: twins, coverage: new Set(['a', 'b']), entries: new Map(entries) }, 'ტელოკი')).toEqual(ambiguous);
    }
  });

  it('his numbers uncovered: free and uncovered, whatever the category holds', () => {
    const without = new Set([...cov].filter((eid) => eid !== 'hz'));
    for (const entries of [[['hz', 27]], [['ha', 12]], []] as Array<Array<[string, number]>>) {
      expect(read(at(entries, without), 'Havren')).toEqual({ free: true, verdict: 'uncovered', eid: 'hz' });
    }
  });

  it('stays ambiguous without a dominant near spelling, or with a better-known one under DOMINANT_MIN_FAME', () => {
    expect(read(at([['ml', 5]]), 'Melkn')).toEqual(ambiguous);
    expect(read(at([['sm', 5]]), 'Smee')).toEqual({ free: true, verdict: 'unknown', eid: null });
    expect(read(at([['sm', 5]]), 'Smeed')).toEqual(ambiguous);
  });

  it('never when the suggestions for its start are a full list (a well-known start may be hidden behind it)', () => {
    const fill = ['alto', 'belo', 'caro', 'delo', 'erto', 'faro', 'gano', 'hilo'].map((end, i) => N(`f${i}`, `Uma Havren${end}`, 1));
    const crowded = buildDirectory('player', 'rel', [N('hz', 'Kai Havrenz', 90), N('ha', 'Joe Havrena', 5), ...fill]);
    expect(crowded.suggest('Havren').length).toBe(8);
    expect(read({ directory: crowded, coverage: new Set(['hz', 'ha']), entries: new Map([['hz', 27]]) }, 'Havren')).toEqual(ambiguous);
  });

  it('never for an unfinished answer: the start of another well-known name, or a word under three letters', () => {
    expect(d.suggest('Dorga').map((s) => s.eid)).toContain('dn');
    expect(read(at([['dg', 5]]), 'Dorga')).toEqual(ambiguous);
    expect(read(at([['hz', 27]]), 'Havren K')).toEqual(ambiguous);
  });

  it('free verdicts never depend on the category (no oracle)', () => {
    const ids = [...cov];
    const categories: Array<Array<[string, number]>> = [[], ids.map((e) => [e, 1])].concat(ids.map((e) => [[e, 1]]));
    for (const text of ['Havren', 'ჰავრენც', 'Melkn', 'Smeed', 'Dorga', 'Havren K']) {
      const free = categories.map((entries) => read(at(entries), text)).map((r) => (r.free ? r.verdict : 'thrown'));
      expect(new Set(free.filter((v) => v !== 'thrown')).size, text).toBeLessThanOrEqual(1);
      expect(free.every((v) => v === 'thrown') || free.every((v) => v !== 'thrown'), text).toBe(true);
    }
  });
});

describe('Darts 501: a typo of a surname several footballers in the category share scores the best known of them', () => {
  const N = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name.split(' ').slice(1).join(' '), fame, aliases, qualifier: null });
  // Invented footballers only.
  const d = buildDirectory('player', 'rel', [
    N('odo', 'Odo Vantrell', 70), N('ras', 'Ras Vantrell', 40),
    N('tor', 'Tor Kessling', 50), N('ulf', 'Ulf Kessling', 50),
    N('abe', 'Abe Morlanda', 60), N('ben', 'Ben Morlando', 30),
    N('jon', 'Jon Pellard', 50), N('jan', 'Jan Pellard', 30),
    N('kai', 'Kai Morrow', 40),
  ]);
  const cov = new Set(['odo', 'ras', 'tor', 'ulf', 'abe', 'ben', 'jon', 'jan', 'kai']);
  const at = (entries: Array<[string, number]>, coverage: ReadonlySet<string> = cov): Board => ({ directory: d, coverage, entries: new Map(entries) });
  const both = at([['odo', 25], ['ras', 60], ['kai', 9]]);

  it('scores the best-known holder of the mistyped surname in the category (it used to miss)', () => {
    expect(d.nearby('Vantrel')).toEqual(['odo', 'ras']);
    expect(read(both, 'Vantrel')).toMatchObject({ free: false, verdict: 'score', eid: 'odo', value: 25 });
    expect(read(both, 'Vantrelll')).toMatchObject({ free: false, verdict: 'score', eid: 'odo', value: 25 });
  });

  it('an exact shared surname with two holders on the board asks "please choose" (free)', () => {
    expect(d.identify('Vantrell')).toEqual({ kind: 'ambiguous' });
    expect(read(both, 'Vantrell')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    // With only one holder on the board it still scores as before; with a better-known namesake uncovered it stays ambiguous and free.
    expect(read(at([['odo', 25], ['kai', 9]]), 'Vantrell')).toMatchObject({ free: false, verdict: 'score', eid: 'odo', value: 25 });
    const held = at([['odo', 25], ['ras', 60]], new Set(['ras', 'kai']));
    expect(read(held, 'Vantrell')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(read(held, 'Vantrel')).toEqual({ free: true, verdict: 'ambiguous', eid: null });
  });

  it('equally known holders in the category: the dart still misses', () => {
    expect(d.nearby('Kesling')).toEqual(['tor', 'ulf']);
    expect(read(at([['tor', 12], ['ulf', 30]]), 'Kesling')).toMatchObject({ free: false, verdict: 'miss', eid: 'tor', value: null });
  });

  it('the best known thrown already: the typo still moves to the next best known, while the exact shared surname asks "please choose"', () => {
    expect(read(both, 'Vantrel', ['odo'])).toMatchObject({ free: false, verdict: 'score', eid: 'ras', value: 60 });
    expect(read(both, 'Vantrell', ['odo'])).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    // Every holder thrown: a miss that uses the dart (never a free repeat).
    expect(read(both, 'Vantrel', ['odo', 'ras'])).toMatchObject({ free: false, verdict: 'miss', eid: 'odo', value: null });
    // A tie among the ones not thrown yet still misses.
    const three = buildDirectory('player', 'rel', [N('a1', 'Ari Kessling', 80), N('t1', 'Tor Kessling', 50), N('u1', 'Ulf Kessling', 50)]);
    const tb: Board = { directory: three, coverage: new Set(['a1', 't1', 'u1']), entries: new Map([['a1', 9], ['t1', 12], ['u1', 30]]) };
    expect(read(tb, 'Kesling', ['a1'])).toMatchObject({ free: false, verdict: 'miss', eid: 'a1', value: null });
    expect(read(tb, 'Kesling')).toMatchObject({ free: false, verdict: 'score', eid: 'a1', value: 9 });
    expect(read(tb, 'Kesling', ['a1', 't1'])).toMatchObject({ free: false, verdict: 'score', eid: 'u1', value: 30 });
  });

  it('near spellings of different surnames in the category: the nearest, or as near the clearly better known, else the dart still misses', () => {
    const men = (...rows: Array<[string, string, number]>) => buildDirectory('player', 'rel', rows.map(([eid, name, fame]) => N(eid, name, fame)));
    const on = (directory: ReturnType<typeof men>, text: string, thrown: string[] = []) => read({ directory, coverage: new Set(['abe', 'ben']), entries: new Map([['abe', 12], ['ben', 30]]) }, text, thrown);
    const clear = men(['abe', 'Abe Morlanda', 70], ['ben', 'Ben Morlande', 20]);
    expect(clear.nearby('Morlandi')).toEqual(['abe', 'ben']);
    expect(on(clear, 'Morlandi')).toMatchObject({ free: false, verdict: 'score', eid: 'abe', value: 12 });
    // As near to somebody who is not in the category, and better known: him, a miss.
    const outside = men(['out', 'Cal Morlandu', 90], ['abe', 'Abe Morlanda', 40], ['ben', 'Ben Morlande', 10]);
    expect(read({ directory: outside, coverage: new Set(['out', 'abe', 'ben']), entries: new Map([['abe', 12], ['ben', 30]]) }, 'Morlandi')).toMatchObject({ verdict: 'miss', eid: 'out' });
    // Thrown already: no free answer says so, as before.
    expect(on(clear, 'Morlandi', ['abe'])).toMatchObject({ free: false, verdict: 'miss', eid: 'abe', value: null });
    const alike = men(['abe', 'Abe Morlanda', 70], ['ben', 'Ben Morlande', 60]);
    expect(on(alike, 'Morlandi')).toMatchObject({ free: false, verdict: 'miss', eid: 'abe', value: null });
    const unknown = men(['abe', 'Abe Morlanda', 0], ['ben', 'Ben Morlande', 0]);
    expect(on(unknown, 'Morlandi')).toMatchObject({ free: false, verdict: 'miss', value: null });
  });

  it('a surname of several words is mistyped as a whole, also when it is written with a hyphen', () => {
    const many = buildDirectory('player', 'rel', [
      N('ov', 'Odo Van Vantrell', 70), N('rv', 'Ras Van Vantrell', 40),
      N('of', 'Odo Fosk-Vantrell', 70), N('rf', 'Ras Fosk-Vantrell', 40),
    ]);
    const b = (entries: Array<[string, number]>): Board => ({ directory: many, coverage: new Set(['ov', 'rv', 'of', 'rf']), entries: new Map(entries) });
    expect(many.nearby('Van Vantrel')).toEqual(['ov', 'rv']);
    expect(read(b([['ov', 25], ['rv', 60]]), 'Van Vantrel')).toMatchObject({ free: false, verdict: 'score', eid: 'ov', value: 25 });
    expect(many.nearby('Fosk-Vantrel')).toEqual(['of', 'rf']);
    expect(read(b([['of', 25], ['rf', 60]]), 'Fosk-Vantrel')).toMatchObject({ free: false, verdict: 'score', eid: 'of', value: 25 });
  });

  it('every footballer in the category with the surname counts, also one the typo index does not hold it for', () => {
    // Known by their full names only: no typo of the bare surname reaches Rui or Ugo, so the category is read itself.
    const F = (eid: string, name: string, fame: number): TenableEntity => ({ eid, name, known: name, fame, aliases: [], qualifier: null });
    const idx = buildDirectory('player', 'rel', [
      F('rui', 'Rui Corvallo', 90), N('teo', 'Teo Corvallo', 30), N('ivo', 'Ivo Corvallo', 20), F('ugo', 'Ugo Corvalli', 95),
      N('vv1', 'Odo Van Vantrell', 70), N('vv2', 'Ras Van Vantrell', 40), F('vb', 'Ivo Van Bantrell', 20),
      N('jr', 'Lio Corvallo Junior', 50),
    ]);
    const b = (entries: Array<[string, number]>, used: string[] = [], text = 'Corvalo') => readDart({ directory: idx, coverage: new Set(['rui', 'teo', 'ivo', 'ugo', 'vv1', 'vv2', 'vb', 'jr']), entries: new Map(entries) }, new Set(used), 501, text, null);
    expect(idx.nearby('Corvalo')).toEqual(['teo', 'ivo']);
    expect(b([['rui', 11], ['teo', 25], ['ivo', 60]])).toMatchObject({ free: false, verdict: 'score', eid: 'rui', value: 11 });
    expect(b([['rui', 11], ['teo', 25], ['ivo', 60]], ['rui'])).toMatchObject({ free: false, verdict: 'score', eid: 'teo', value: 25 });
    expect(b([['teo', 25], ['ivo', 60], ['jr', 33]])).toMatchObject({ free: false, verdict: 'score', eid: 'jr', value: 33 });
    // Another footballer in the category has a name near the text: it may mean him.
    expect(idx.nearby('Corvall')).toEqual(['teo', 'ivo']);
    expect(b([['teo', 25], ['ivo', 60]], [], 'Corvall')).toMatchObject({ free: false, verdict: 'score', eid: 'teo', value: 25 });
    expect(b([['teo', 25], ['ivo', 60], ['ugo', 7]], [], 'Corvall')).toMatchObject({ free: false, verdict: 'miss', eid: 'teo', value: null });
    // One indexed reading in the category: a better-known namesake there still takes it; a tie keeps it.
    expect(b([['rui', 11], ['teo', 25]])).toMatchObject({ free: false, verdict: 'score', eid: 'rui', value: 11 });
    expect(b([['rui', 11], ['teo', 25]], ['rui'])).toMatchObject({ free: false, verdict: 'score', eid: 'teo', value: 25 });
    expect(b([['teo', 25], ['ugo', 7]], [], 'Corvall')).toMatchObject({ free: false, verdict: 'score', eid: 'teo', value: 25 });
    const tie = buildDirectory('player', 'rel', [F('rui', 'Rui Corvallo', 30), N('teo', 'Teo Corvallo', 30), N('ivo', 'Ivo Corvallo', 20)]);
    const tb = (entries: Array<[string, number]>) => readDart({ directory: tie, coverage: new Set(['rui', 'teo', 'ivo']), entries: new Map(entries) }, new Set(), 501, 'Corvalo', null);
    expect(tb([['rui', 11], ['teo', 25]])).toMatchObject({ free: false, verdict: 'score', eid: 'teo', value: 25 });
    expect(tb([['rui', 11], ['teo', 25], ['ivo', 60]])).toMatchObject({ free: false, verdict: 'miss', eid: 'teo', value: null });
    // A text of two words reads the same way; a first name or an alias near the text keeps the miss.
    const more = buildDirectory('player', 'rel', [
      N('od', 'Odo Van Vantrell', 70), N('ra', 'Ras Van Vantrell', 40), F('ux', 'Ugo Van Vantrell', 90),
      F('fn', 'Vantrel Abara', 10), N('al', 'Ilo Pask', 10, ['Ilo Vantrelo']),
    ]);
    const mb = (entries: Array<[string, number]>, text: string) => readDart({ directory: more, coverage: new Set(['od', 'ra', 'ux', 'fn', 'al']), entries: new Map(entries) }, new Set(), 501, text, null);
    expect(mb([['od', 25], ['ra', 60], ['ux', 5]], 'Van Vantrel')).toMatchObject({ free: false, verdict: 'score', eid: 'ux', value: 5 });
    expect(mb([['od', 25], ['ra', 60], ['fn', 5]], 'Van Vantrel')).toMatchObject({ free: false, verdict: 'score', eid: 'od', value: 25 });
    // A run of another length near the text keeps the miss too ("VanVantrelo" against "Van Vantrel").
    const joined = buildDirectory('player', 'rel', [N('od', 'Odo Van Vantrell', 70), N('ra', 'Ras Van Vantrell', 40), F('jv', 'Ilo VanVantrelo', 10)]);
    const jb: Board = { directory: joined, coverage: new Set(['od', 'ra', 'jv']), entries: new Map([['od', 25], ['ra', 60], ['jv', 5]]) };
    expect(read(jb, 'Van Vantrel')).toMatchObject({ free: false, verdict: 'miss', value: null });
    expect(read({ ...jb, entries: new Map([['od', 25], ['ra', 60]]) }, 'Van Vantrel')).toMatchObject({ free: false, verdict: 'score', eid: 'od', value: 25 });
    const single = buildDirectory('player', 'rel', [N('ov', 'Odo Vantrell', 70), N('rv', 'Ras Vantrell', 40), F('fn', 'Vantrel Abara', 10), N('al', 'Ilo Pask', 10, ['Ilo Vantrelo'])]);
    const sb = (entries: Array<[string, number]>) => readDart({ directory: single, coverage: new Set(['ov', 'rv', 'fn', 'al']), entries: new Map(entries) }, new Set(), 501, 'Vantrell', null);
    expect(single.nearby('Vantrelll')).toEqual(['ov', 'rv']);
    const sbt = (entries: Array<[string, number]>) => readDart({ directory: single, coverage: new Set(['ov', 'rv', 'fn', 'al']), entries: new Map(entries) }, new Set(), 501, 'Vantrelll', null);
    expect(sbt([['ov', 25], ['rv', 60]])).toMatchObject({ verdict: 'score', eid: 'ov' });
    expect(sbt([['ov', 25], ['rv', 60], ['fn', 5]])).toMatchObject({ verdict: 'miss', eid: 'ov' });
    expect(sbt([['ov', 25], ['rv', 60], ['al', 5]])).toMatchObject({ verdict: 'miss', eid: 'ov' });
    // Exact shared surname with two holders on the board asks "please choose" (free).
    expect(sb([['ov', 25], ['rv', 60]])).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    const vb: Board = { directory: idx, coverage: new Set(['vv1', 'vv2', 'vb']), entries: new Map([['vv1', 25], ['vv2', 60], ['vb', 7]]) };
    expect(read(vb, 'Van Bantrell')).toMatchObject({ free: false, verdict: 'miss', value: null });
  });

  it('Tenable keeps its own rule: two near spellings on the list are still a wrong', () => {
    expect(judge(d, ['odo', 'ras'], new Set(), 'Vantrel')).toEqual({ kind: 'wrong', eid: 'odo' });
  });

  it('free verdicts never depend on the category (no oracle), whatever was thrown and covered', () => {
    const ids = [...cov];
    const categories: Array<Array<[string, number]>> = [[], ids.map((e) => [e, 1])].concat(ids.map((e) => [[e, 1]]), [[['odo', 1], ['ras', 1]], [['tor', 1], ['ulf', 1]]]);
    for (const coverage of [cov, new Set(['ras', 'ulf', 'ben', 'jan', 'kai'])]) {
      for (const used of [[], ['odo'], ['ras'], ['odo', 'ras']]) {
        // Typos only: an exact shared name has its own accepted exception (owner call 2026-11-18).
        for (const text of ['Vantrel', 'Vantrelll', 'Kesling', 'Morlandi', 'Jen Pellard']) {
          const free = categories.map((entries) => read(at(entries, coverage), text, used)).map((r) => (r.free ? r.verdict : 'thrown'));
          expect(new Set(free).size, `${text} ${used}`).toBe(1);
        }
      }
    }
  });
});

describe('Darts 501: a name two footballers of one category hold scores the one whose own name it is', () => {
  const dir = buildDirectory('player', 'rel', [
    { eid: 'allvo', name: 'Allvo', known: 'Allvo', fame: 80, aliases: ['Alvo'], qualifier: null }, E('jon', 'Jon Alvo', 30), E('zim', 'Zim Morrow', 40),
  ]);
  const b = (entries: Array<[string, number]>): Board => ({ directory: dir, coverage: new Set(['allvo', 'jon', 'zim']), entries: entriesOf({ entries: entries.map(([eid, value]) => ({ eid, value })) }) });

  it('the owner of the surname first, the other spelling when he is thrown or not in the category', () => {
    expect(read(b([['allvo', 60], ['jon', 11]]), 'Alvo')).toMatchObject({ verdict: 'score', eid: 'jon', value: 11 });
    expect(read(b([['allvo', 60], ['jon', 11]]), 'Alvo', ['jon'])).toMatchObject({ verdict: 'score', eid: 'allvo', value: 60 });
    expect(read(b([['allvo', 60], ['zim', 9]]), 'Alvo')).toMatchObject({ verdict: 'score', eid: 'allvo', value: 60 });
  });

  it('once the other one is thrown, the free repeat does not tell whether the owner is in the category', () => {
    expect(read(b([['allvo', 60], ['jon', 11]]), 'Alvo', ['allvo'])).toEqual(read(b([['allvo', 60], ['zim', 9]]), 'Alvo', ['allvo']));
  });
});

describe('Darts 501: ambiguousChoices() and shared-surname guard scope', () => {
  const N = (eid: string, name: string, fame: number, qualifier: string | null = null, aliases: string[] = [], records?: string[]): TenableEntity => ({
    eid, name, known: name.split(' ')[1] ?? name, fame, aliases, qualifier, ...(records ? { records } : {}),
  });

  it('puts low-fame board holders ahead of off-board stars, fills up to 8, and sorts alphabetically', () => {
    const men = [
      ...Array.from({ length: 10 }, (_, i) => N(`hi${i}`, `Zed${String.fromCharCode(65 + i)} Vorn`, 90 - i, `GER · ${1980 + i}`)),
      N('b1', 'Bram Vorn', 5, 'AUT · 1955'),
      N('b2', 'Aron Vorn', 3, 'AUT · 1962'),
    ];
    const dir = buildDirectory('player', 'rel', men);
    const b: Board = { directory: dir, coverage: new Set(men.map((m) => m.eid)), entries: new Map([['b1', 42], ['b2', 31]]) };
    expect(read(b, 'Vorn')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    const choices = ambiguousChoices(b, 'Vorn', 'en');
    expect(choices).toHaveLength(8);
    expect(choices.map((c) => c.eid)).toContain('b1');
    expect(choices.map((c) => c.eid)).toContain('b2');
    // Sorted alphabetically by shown name (Aron Vorn, Bram Vorn, ZedA Vorn, ...), no extra fields marking board membership.
    expect(choices.map((c) => c.label)).toEqual([...choices.map((c) => c.label)].sort((x, y) => x.localeCompare(y, 'en', { sensitivity: 'base' })));
    for (const c of choices) expect(Object.keys(c).sort()).toEqual(['eid', 'label', 'qualifier']);
  });

  it('returns more than 8 only when the board itself holds more than 8 men with that surname', () => {
    const men = Array.from({ length: 11 }, (_, i) => N(`g${i}`, `${String.fromCharCode(75 - i)}on Gars`, 50 - i, `ESP · ${1985 + i}`));
    const dir = buildDirectory('player', 'rel', men);
    const b: Board = { directory: dir, coverage: new Set(men.map((m) => m.eid)), entries: new Map(men.slice(0, 10).map((m, i) => [m.eid, 10 + i])) };
    const choices = ambiguousChoices(b, 'Gars', 'en');
    expect(choices).toHaveLength(10);
    for (let i = 0; i < 10; i += 1) expect(choices.map((c) => c.eid)).toContain(`g${i}`);
    expect(choices.map((c) => c.eid)).not.toContain('g10');
    expect(choices.map((c) => c.label)).toEqual([...choices.map((c) => c.label)].sort((x, y) => x.localeCompare(y, 'en', { sensitivity: 'base' })));
  });

  it('zero or one board holder returns no board_surname reason and empty ambiguousChoices()', () => {
    const men = [N('a', 'Ana Brode', 25), N('b', 'Ben Brode', 25), N('k', 'Kai Morrow', 40)];
    const dir = buildDirectory('player', 'rel', men);
    // Zero holders on board, one uncovered -> ambiguous without reason, empty choices.
    const zeroBoard: Board = { directory: dir, coverage: new Set(['a', 'k']), entries: new Map([['k', 12]]) };
    const r0 = read(zeroBoard, 'Brode');
    expect(r0).toEqual({ free: true, verdict: 'ambiguous', eid: null });
    expect(ambiguousChoices(zeroBoard, 'Brode', 'en')).toEqual([]);
    // One holder on board -> scores as on main, empty choices.
    const oneBoard: Board = { directory: dir, coverage: new Set(['a', 'k']), entries: new Map([['a', 20]]) };
    expect(read(oneBoard, 'Brode')).toMatchObject({ free: false, verdict: 'score', eid: 'a', value: 20 });
    expect(ambiguousChoices(oneBoard, 'Brode', 'en')).toEqual([]);
  });

  it('a full name that main reads as one man still scores him when another board man carries it as an alias (spaced or compact)', () => {
    const men = [
      N('rik', 'Rik Vorn', 70, 'AUT · 1988'),
      N('other', 'Lio Bressan', 20, 'AUT · 1990', ['Rik Vorn']),
    ];
    const dir = buildDirectory('player', 'rel', men);
    const b: Board = { directory: dir, coverage: new Set(['rik', 'other']), entries: new Map([['rik', 35], ['other', 18]]) };
    expect(dir.identify('Rik Vorn')).toEqual({ kind: 'entity', eid: 'rik' });
    expect(read(b, 'Rik Vorn')).toMatchObject({ free: false, verdict: 'score', eid: 'rik', value: 35 });
    expect(read(b, 'rikvorn')).toMatchObject({ free: false, verdict: 'score', eid: 'rik', value: 35 });
  });

  it('a genuine shared surname still asks even when one holder also carries a spaced alias that compacts to it', () => {
    const men = [
      N('rik', 'Rik Vanlor', 75, 'AUT · 1986', ['Van Lor']),
      N('tam', 'Tam Vanlor', 20, 'AUT · 1992'),
    ];
    const dir = buildDirectory('player', 'rel', men);
    const b: Board = { directory: dir, coverage: new Set(['rik', 'tam']), entries: new Map([['rik', 44], ['tam', 19]]) };
    expect(read(b, 'Vanlor')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(ambiguousChoices(b, 'Vanlor', 'en').map((c) => c.eid)).toEqual(['rik', 'tam']);
  });

  it('a one-word nickname counts only when it is the player’s known name, never only an alias', () => {
    const men: TenableEntity[] = [
      { eid: 'p1', name: 'Carlos Mendes', known: 'Pelo', fame: 80, aliases: [], qualifier: 'AUR · 1989' },
      { eid: 'p2', name: 'Pelo', known: 'Pelo', fame: 25, aliases: [], qualifier: 'VES · 1995' },
      { eid: 'p3', name: 'Rik Doren', known: 'Doren', fame: 15, aliases: ['Pelo'], qualifier: 'AUR · 1993' },
    ];
    const dir = buildDirectory('player', 'rel', men);
    const cov = new Set(['p1', 'p2', 'p3']);
    // Two board men with known name "Pelo" -> asks "please choose" (p3 is alias-only, not included).
    const twoKnown: Board = { directory: dir, coverage: cov, entries: new Map([['p1', 50], ['p2', 20]]) };
    expect(read(twoKnown, 'Pelo')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(ambiguousChoices(twoKnown, 'Pelo', 'en').map((c) => c.eid)).toEqual(['p1', 'p2']);
    // One board man with known name "Pelo" + one with only alias "Pelo" -> stays on main, does NOT ask.
    const oneKnownOneAlias: Board = { directory: dir, coverage: cov, entries: new Map([['p1', 50], ['p3', 12]]) };
    expect(read(oneKnownOneAlias, 'Pelo')).toMatchObject({ free: false, verdict: 'score', eid: 'p1', value: 50 });
    expect(ambiguousChoices(oneKnownOneAlias, 'Pelo', 'en')).toEqual([]);
  });

  it('a footballer held twice in the release counts once on the board and appears once in ambiguousChoices()', () => {
    const men = [
      N('a1', 'Rik Halven', 80, 'AUT · 1984', [], ['a1', 'a2']),
      N('a2', 'Rik Halven', 20, 'AUT · 1984', [], ['a1', 'a2']),
      N('b1', 'Tam Halven', 15, 'AUT · 1992'),
    ];
    const dir = buildDirectory('player', 'rel', men);
    // Only Rik (both records) on the board -> 1 distinct man, NOT ambiguous!
    const oneMan: Board = { directory: dir, coverage: new Set(['a1', 'a2', 'b1']), entries: new Map([['a1', 40], ['a2', 40]]) };
    expect(read(oneMan, 'Halven')).toMatchObject({ free: false, verdict: 'score', value: 40 });
    expect(ambiguousChoices(oneMan, 'Halven', 'en')).toEqual([]);
    // Both Rik (two records) and Tam on the board -> 2 distinct men, Rik appears once in choices!
    const twoMen: Board = { directory: dir, coverage: new Set(['a1', 'a2', 'b1']), entries: new Map([['a2', 40], ['b1', 22]]) };
    expect(read(twoMen, 'Halven')).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    const choices = ambiguousChoices(twoMen, 'Halven', 'en');
    expect(choices.map((c) => c.label)).toEqual(['Rik Halven', 'Tam Halven']);
    expect(choices).toHaveLength(2);
  });
});

describe('Darts 501: names in Arabic letters follow the same rules as Russian and Greek ones', () => {
  const N = (eid: string, name: string, fame: number, aliases: string[] = []): TenableEntity => ({ eid, name, known: name.split(' ').slice(1).join(' ') || name, fame, aliases, qualifier: null });
  // Invented: Tam and Vel share a surname; "Rellin" and "Rellyn" are one spelling in Arabic, Russian and Greek.
  const men: Array<[eid: string, fame: number, latin: string, ru: string, el: string, ar: string]> = [
    ['tam', 30, 'Tam Dorvek', 'Там Дорвек', 'Ταμ Ντόρβεκ', 'تام دورفيك'], ['vel', 25, 'Vel Dorvek', 'Вел Дорвек', 'Βελ Ντόρβεκ', 'فيل دورفيك'],
    ['pav', 45, 'Pavo Rellin', 'Паво Реллин', 'Πάβο Ρέλιν', 'بافو ريلين'], ['gio', 42, 'Gio Rellyn', 'Джо Реллин', 'Τζο Ρέλιν', 'جيو ريلين'],
    ['ugo', 60, 'Ugo Selmar', 'Уго Селмар', 'Ούγκο Σέλμαρ', 'أوغو سيلمار'], ['kai', 40, 'Kai Morrow', 'Кай Морроу', 'Κάι Μόροου', 'كاي مورو'],
  ];
  const side = (at: 3 | 4 | 5, script: 'cyrillic' | 'greek' | 'arabic', more: TenableEntity[] = []) => buildDirectory('player', 'rel', [...men.map((m) => N(m[0], m[at], m[1])), ...more], script);
  const others = (latin: TenableEntity[] = [], ru: TenableEntity[] = [], el: TenableEntity[] = []) =>
    withGreek(withRussian(buildDirectory('player', 'rel', [...men.map((m) => N(m[0], m[2], m[1])), ...latin]), side(3, 'cyrillic', ru)), side(4, 'greek', el));
  const all = withArabic(others(), side(5, 'arabic'));
  const ids = men.map((m) => m[0]);
  const at = (entries: Array<[string, number]>, coverage: Iterable<string> = ids, directory = all): Board => ({ directory, coverage: new Set(coverage), entries: new Map(entries) });
  const ambiguous = { free: true, verdict: 'ambiguous', eid: null };

  it('one surname for everyone it may name scores its one holder in the category, a better-known uncovered namesake or not', () => {
    expect(all.identify('دورفيك')).toEqual({ kind: 'ambiguous' });
    expect(read(at([['vel', 40]], ['vel', 'kai']), 'دورفيك')).toMatchObject({ free: false, verdict: 'score', eid: 'vel', value: 40 });
    expect(read(at([['tam', 7], ['vel', 40]], ['vel', 'kai']), 'دورفيك')).toEqual({ ...ambiguous, reason: 'board_surname' });
    expect(ambiguousChoices(at([['tam', 7], ['vel', 40]], ['vel', 'kai']), 'دورفيك', 'ar').map((c) => c.eid).sort()).toEqual(['tam', 'vel']);
    expect(read(at([['kai', 9]], ['vel', 'kai']), 'دورفيك')).toEqual(ambiguous);
    expect(ambiguousChoices(at([['kai', 9]], ['vel', 'kai']), 'دورفيك', 'ar')).toEqual([]);
  });

  it('one spelling for different Latin surnames scores its one holder in the category, and only him', () => {
    expect(read(at([['gio', 30], ['kai', 9]]), 'ريلين')).toMatchObject({ free: false, verdict: 'score', eid: 'gio', value: 30 });
    expect(read(at([['pav', 40]]), 'ريلين')).toMatchObject({ free: false, verdict: 'score', eid: 'pav', value: 40 });
    expect(read(at([['pav', 40], ['gio', 30]]), 'ريلين')).toEqual({ ...ambiguous, reason: 'board_surname' });
    expect(read(at([['kai', 9]]), 'ريلين')).toEqual(ambiguous);
    expect(read(at([['gio', 30]]), 'ريلين', ['gio'])).toEqual({ free: true, verdict: 'repeat', eid: 'gio' });
    expect(read(at([['gio', 30]], ['pav']), 'ريلين')).toEqual(ambiguous);
    expect(read(at([['gio', 30]]), 'ريلين a').free).toBe(true);
  });

  it('stays free when another entry in the category, or somebody outside it with another surname, may be meant', () => {
    const near = withArabic(others([N('rel', 'Dino Relinos', 10)], [N('rel', 'Дино Релинос', 10)], [N('rel', 'Ντίνο Ρελίνος', 10)]), side(5, 'arabic', [N('rel', 'دينو ريلينوس', 10)]));
    expect(read(at([['gio', 30]], [...ids, 'rel'], near), 'ريلين')).toMatchObject({ verdict: 'score', eid: 'gio' });
    expect(read(at([['gio', 30], ['rel', 5]], [...ids, 'rel'], near), 'ريلين')).toEqual(ambiguous);
    const outside = withArabic(others([N('rem', 'Remo Dorveka', 20)], [N('rem', 'Ремо Дорвека', 20)], [N('rem', 'Ρέμο Ντορβέκα', 20)]), side(5, 'arabic', [N('rem', 'ريمو دورفيكا', 20, ['ريمو دورفيك'])]));
    expect(read(at([['vel', 40]], ['vel', 'rem'], outside), 'دورفيك')).toEqual(ambiguous);
  });

  it('a name spelt differently never scores for another footballer', () => {
    for (const [eid, , ...names] of men) {
      for (const name of names) {
        const board = men.filter((m) => m[0] !== eid).map((m): [string, number] => [m[0], 10]);
        expect(read(at(board), name), name).toMatchObject({ free: false, verdict: 'miss', eid });
        for (const other of board) expect(read(at([other]), name), `${name} / ${other[0]}`).toMatchObject({ verdict: 'miss', eid });
      }
    }
  });

  it('Russian, Greek and Latin answers read the same with and without the Arabic names', () => {
    const before = others();
    const texts = men.flatMap((m) => [m[2], m[3], m[4]]).flatMap((name) => [name, name.split(' ')[1]]);
    const boards: Array<Array<[string, number]>> = [[], ids.map((e) => [e, 5]), ...ids.map((e): Array<[string, number]> => [[e, 5]])];
    for (const entries of boards) for (const coverage of [ids, ['vel', 'gio', 'kai']]) for (const text of texts) {
      expect(read(at(entries, coverage), text), text).toEqual(read(at(entries, coverage, before), text));
    }
    expect(read(at([['vel', 40]], ['vel', 'kai'], before), 'دورفيك').free).toBe(true);
  });

  it('each script reads its shared surnames alike on the same boards', () => {
    const boards: Array<Array<[string, number]>> = [[], ids.map((e) => [e, 5]), ...ids.map((e): Array<[string, number]> => [[e, 5]])];
    for (const entries of boards) for (const coverage of [ids, ['vel', 'gio', 'kai']]) for (const i of [0, 2, 4, 5]) {
      const [ru, el, ar] = [3, 4, 5].map((script) => read(at(entries, coverage), String(men[i][script]).split(' ')[1]));
      expect(ar).toEqual(ru);
      expect(ar).toEqual(el);
    }
  });
});

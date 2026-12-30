import { describe, expect, it } from 'vitest';
import '../setup.js';

// Invented football: none of these clubs, countries or footballers exist. The names of real competitions and confederations
// are what the reader looks for.
const { capsSaid, clubsSaid, clueWord, confedOf, knownOf, manOf, trophiesSaid } = await import('../../src/modules/harness/harness.days.clues.js');
type Man = Parameters<typeof clueWord>[1];
const { text } = await import('./daily-makers.fixtures.js');

const HIM = '00000000-0000-4000-8000-000000000001';
const list = (ref: string, family: string, name: string, how = 'invented', players: string[] = []) => ({ ref, family, how, label: text(name), players: new Set([...players, ...Array.from({ length: 14 }, (_, i) => `${ref}-${i}`)]) });
const LISTS = [
  list('club:quibzor-fc', 'club', 'Quibzor FC', 'invented', [HIM]), list('club:vlemtrax-fc', 'club', 'Vlemtrax FC'), list('club:plondref-rovers', 'club', 'Plondref Rovers'),
  list('trophy:fa-cup', 'trophy_award', 'FA Cup', 'winning-campaign-appearance'), list('trophy:serie-a-title', 'trophy_award', 'Serie A', 'winning-campaign-appearance'),
  list('league:serie-a', 'league', 'Italy'),
];
const known = knownOf(LISTS);
const clubs = known.topics.clubs;
const names = (s: string) => clubsSaid(s, clubs).map((c) => c.names[0]);
const career = (over = {}) => ({
  spells: [{ name: 'quibzor', games: 90, now: false, from: 2004, to: 2010, loan: false }, { name: 'murnbolt', games: 40, now: false, from: 2010, to: 2014, loan: false }],
  whole: true, born: '1984-03-04', nations: [{ name: 'Zorland', caps: 20, from: 2006, to: 2012 }], honours: ['Quibzor: Invented Shield 2008'],
  never: new Set(['club:vlemtrax-fc', 'trophy:fa-cup', 'league:serie-a']), asked: new Set(['club:quibzor-fc', 'club:vlemtrax-fc', 'club:plondref-rovers', 'trophy:fa-cup', 'trophy:serie-a-title', 'league:serie-a']), portrait: true, name: null, ...over,
});
const man = (over = {}, more = {}): Man => ({ id: HIM, name: 'Zor Quibson', career: career(over) as never, nationality: null, keeper: null, ...more });
const fact = (en: string) => ({ kind: 'fact' as const, icon: null, text: { en } });
const says = (en: string, him = man()) => clueWord(fact(en), him, known).is;
const chip = (kind: 'decade' | 'confed' | 'position' | 'foot', icon: string, him = man()) => clueWord({ kind, icon, text: { en: 'invented' } }, him, known).is;

describe('what a clue says of a footballer', () => {
  it('reads a club only where the sentence says in plain words that he played for it', () => {
    expect(names('I played for Quibzor FC from 2004 to 2010.')).toEqual(['quibzor']);
    expect(names('In 2004 I joined Quibzor before moving to Murnbolt.')).toEqual(['quibzor']);
    expect(names('I made my debut for Plondref Rovers, scoring twice.')).toEqual(['plondref rovers']);
    for (const other of [
      'I scored against Quibzor in 2004.', 'I played for Quibzor Montevale.', 'I joined Quibzor as their manager.', 'I joined the Quibzor academy at eight.', 'I never played for Quibzor.', 'My brother and I joined Quibzor.',
      'I refused, and then joined Quibzor in protest.', 'I would have joined Quibzor.', 'I played for Quibzor B in 2004.', 'I almost joined Quibzor in 2004.',
    ]) expect([other, names(other)]).toEqual([other, []]);
  });

  it('reads a trophy he won himself, and no other prize or competition of that name', () => {
    expect(trophiesSaid('I won the FA Cup in 2008.')).toEqual(['trophy:fa-cup']);
    expect(trophiesSaid('In 2008 I won two Serie A titles with Quibzor.')).toEqual(['trophy:serie-a-title']);
    for (const other of ['I was named best player of the FA Cup.', 'I won the Brazilian Serie A in 2008.', 'I scored in the FA Cup.', 'I won the FA Cup final match ball.', 'As manager I won the FA Cup.', 'Quibzor won the FA Cup without me.', 'I won the penalty in the FA Cup.',
      'I won the league title with Quibzor in 1994, but my career then took me through Spain before I reached the Serie A.', 'I won the Eredivisie with Quibzor and scored a FA Cup hat-trick.'])
      expect([other, trophiesSaid(other)]).toEqual([other, []]);
  });

  it('reads a list of trophies to its end', () => {
    expect(trophiesSaid('In 2009–10 I won the treble with Quibzor under Zor Vlem: the Serie A, the Coppa Italia and the Champions League.')).toEqual(['trophy:uefa-champions-league', 'trophy:serie-a-title', 'trophy:coppa-italia']);
    expect(trophiesSaid('In 2000-01 I won a cup treble: the FA Cup, the League Cup and the UEFA Cup.')).toEqual(['trophy:uefa-europa-league', 'trophy:fa-cup']);
  });

  it('reads caps with their country, and no milestone', () => {
    expect(capsSaid('I won 64 caps for Zorland.')).toEqual({ n: 64, least: false, country: 'Zorland' });
    expect([capsSaid('I won 34 senior caps for Zorland.')?.country, capsSaid('I won 34 caps for the Republic of Zorland.')?.country]).toEqual(['Zorland', 'Republic of Zorland']);
    expect(capsSaid('I earned more than 100 caps.')).toEqual({ n: 100, least: true, country: null });
    expect([capsSaid('I won my 100th cap for Zorland.'), capsSaid('I won 12 caps for the under-21 side.'), capsSaid('My brother won 12 caps.')]).toEqual([null, null, null]);
  });

  it('calls a clue wrong only with two proofs, and counts what nobody can hold against the facts', () => {
    expect(says('I played for Quibzor in 2004.')).toBe(true);
    // His career rules it out, and his page does not have it.
    expect(says('I played for Vlemtrax in 2004.')).toBe(false);
    expect(clueWord(fact('I played for Vlemtrax in 2004.'), man(), known).why).toBe('the clue says he played for vlemtrax, and his career page rules it out');
    // Asked and not ruled out; ruled out, but on his page; ruled out by a page that was not read whole.
    expect(says('I played for Plondref Rovers in 2004.')).toBeNull();
    expect(says('I played for Vlemtrax in 2004.', man({ spells: [{ name: 'vlemtrax', games: 0, now: false, from: 2004, to: 2005, loan: false }] }))).toBeNull();
    expect(says('I played for Vlemtrax in 2004.', man({ whole: false }))).toBeNull();
    expect([says('I won the FA Cup in 2008.'), says('I won the FA Cup in 2008.', man({ honours: [] })), says('I won the FA Cup in 2008.', man({ honours: ['Quibzor: FA Cup 2007–08'] }))]).toEqual([false, null, null]);
    // One half that is wrong makes the clue wrong; one that is not sure makes it unsure.
    expect([says('I joined Quibzor in 2004; I played for Vlemtrax in 2010.'), says('I joined Quibzor in 2004; I joined Plondref Rovers in 2010.')]).toEqual([false, null]);
    expect(says('I have a famous left foot.')).toBeNull();
  });

  it('never takes caps of a year, a spell or a milestone for all he has', () => {
    const many = man({ nations: [{ name: 'Zorland', caps: 60, from: 2006, to: 2018 }] });
    expect(says('I won 10 caps for Zorland.', many)).toBe(false);
    expect([
      'I earned 10 caps for Zorland in 2008.', 'I won 10 caps for Zorland between 2006 and 2008.', 'I won 10 caps for Zorland before I turned 21.', 'I won 10 caps for Zorland as captain.', 'I won 10 caps for Zorland that season.',
      'In 2008, I won 10 caps for Zorland.', 'By the age of 20 I had won 10 caps for Zorland.', 'At 20 I won 10 caps for Zorland.', 'I won 10 caps and scored 12 goals for Zorland.', 'I won 10 caps for Zorland under Ollo Brindle.',
      'I made my debut in 2006. I won 10 caps for Zorland.', 'I joined Quibzor in 2004; I won 10 caps for Zorland.', 'I scored 12 goals for Zorland in 2008.', 'I scored my 10th goal for Zorland.', 'I won my 10th cap for Zorland in 2008.',
    ].map((s) => says(s, many)).filter((is) => is === false)).toEqual([]);
  });

  it('allows for caps that are counted differently, and for those won since his page was read', () => {
    const now = man({ nations: [{ name: 'Zorland', caps: 20, from: 2006, to: 9999 }] });
    expect([20, 22, 15, 30, 9].map((n) => says(`I won ${n} caps for Zorland.`))).toEqual([true, null, null, false, false]);
    expect([20, 30, 9].map((n) => says(`I won ${n} caps for Zorland.`, now))).toEqual([true, null, false]);
    expect([says('I won more than 10 caps for Zorland.'), says('I won more than 60 caps for Zorland.'), says('I won 64 caps for Traxonia.')]).toEqual([true, false, null]);
  });

  it('holds the chips against his birthday, his country and his place, and leaves the foot alone', () => {
    expect([chip('decade', '1980'), chip('decade', '1970'), chip('decade', '1970', man({ born: null }))]).toEqual([true, false, null]);
    const japan = man({ nations: [{ name: 'Japan', caps: 9, from: 2006, to: 2012 }] });
    expect([chip('confed', 'AFC', japan), chip('confed', 'UEFA', japan), chip('confed', 'UEFA')]).toEqual([true, false, null]);
    // Capped by one country and a citizen of another: either is true enough.
    expect(chip('confed', 'CAF', man({ nations: [{ name: 'France', caps: 9, from: 2006, to: 2012 }] }, { nationality: 'Senegal' }))).toBe(true);
    const [keeper, other] = [man({}, { keeper: true }), man({}, { keeper: false })];
    expect([chip('position', 'GK', keeper), chip('position', 'FW', keeper), chip('position', 'GK', other), chip('position', 'DF', other), chip('position', 'GK')]).toEqual([true, false, false, null, null]);
    expect(chip('foot', 'left')).toBeNull();
    expect(['Guinea', 'Equatorial Guinea', 'Papua New Guinea', 'South Korea', 'Soviet Union', 'Australia', 'Republic of Ireland', 'United States', 'Zorland', ''].map(confedOf)).toEqual(['CAF', 'CAF', null, 'AFC', 'UEFA', null, 'UEFA', 'CONCACAF', null, null]);
  });

  it('knows him by what his page and the clues share, and takes no namesake for him', () => {
    const round = { clues: [fact('I played for Quibzor in 2004.'), fact('I won 20 caps for Zorland.'), fact('I was born by the sea.')] as never };
    const [him, namesake] = [man(), man({ spells: [{ name: 'skivyeld', games: 3, now: false, from: 2004, to: 2005, loan: false }] }, { id: 'other' })];
    expect(manOf(round, [him, namesake])?.id).toBe(HIM);
    expect(manOf(round, [namesake])).toBeNull();
    // One club can be chance.
    expect(manOf({ clues: [fact('I played for Quibzor in 2004.')] as never }, [him])).toBeNull();
    // A country alone is no proof, and two who both fit are nobody.
    expect(manOf({ clues: [fact('I won 20 caps for Zorland.')] as never }, [him])).toBeNull();
    expect(manOf(round, [him, man({}, { id: 'twin' })])).toBeNull();
  });
});

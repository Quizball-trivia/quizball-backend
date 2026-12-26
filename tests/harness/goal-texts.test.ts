import { describe, expect, it } from 'vitest';
import '../setup.js';
import { builtTexts, isNamed, yearsIn, type Built } from '../../src/modules/harness/harness.goal-texts.js';
import { KNOWN, LANGS, named, person, scored } from './goal-boards.fixtures.js';

// Invented football only.
type J = Record<string, any>;
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const GOAL = { ...KNOWN.names, person: KNOWN.person, played: KNOWN.played, source: KNOWN.source };
const build = (change: (goal: J, wrong: J[]) => void = () => undefined) => { const [g, w] = [copy(GOAL) as J, copy(KNOWN.wrong) as J[]]; change(g, w); return builtTexts(g as never, w as never); };
const missing = (change: (goal: J, wrong: J[]) => void) => { const r = build(change); return 'missing' in r ? r.missing.join(' | ') : 'nothing is missing'; };

describe('the texts of a goal that goes in by itself', () => {
  it('are written in every language from the names we have stored', () => {
    const { title, options } = build() as Built;
    expect(Object.keys(title).sort()).toEqual([...LANGS].sort());
    expect(title).toMatchObject({ en: 'Vexo Lunardi — Dust United vs Crater City, 2041', pt: 'Vexo Lunardi — Dust United x Crater City, 2041', fr: 'Vexo Lunardi — Dust United – Crater City, 2041', tr: 'Vexo Lunardi — Dust United – Crater City, 2041' });
    const { ka, ar } = GOAL.scorer.say as Record<string, string>;
    expect(title.ka).toBe(`${ka} — ${(GOAL.home.say as J).ka} – ${(GOAL.away.say as J).ka}, 2041`);
    expect(title.ar).toBe(`${ar} — ${(GOAL.home.say as J).ar} ضد ${(GOAL.away.say as J).ar}، 2041`);
    expect(options.map((o) => [o.id, o.is_correct])).toEqual([['a', true], ['b', false], ['c', false], ['d', false]]);
    expect(options[0]!.text).toEqual(title);
    // All four are built alike, so none stands out.
    for (const l of LANGS) for (const o of options) expect(o.text[l]).toMatch(/^[^—]+ — [^—]+, \d{4}$|^[^—]+ — [^—]+، \d{4}$/);
  });

  it('are not written when a name is missing, is none we have stored, or is more than a name', () => {
    for (const l of LANGS) expect(missing((g) => { delete g.home.say[l]; }), l).toBe(`We have no name to write for Dust United in “${l}”`);
    expect(missing((_, w) => { delete w[1]!.scorer.say; })).toContain('for Milo Vantor in “ar”');
    expect(missing((g) => { g.scorer.say.es = 'Vexo Lunardo'; })).toContain('Vexo Lunardi in “es”');
    // Stored, but in the letters of another language.
    expect(missing((g) => { g.away.say.ka = 'Crater City'; })).toContain('Crater City in “ka”');
    expect(missing((g) => { g.away.ka = ['Кратер']; g.away.say.ka = 'Кратер'; })).toContain('Crater City in “ka”');
    // The names of one language are not those of another.
    expect(missing((g) => { g.home.fr = ['Unis de la Poussière']; g.home.say.es = 'Unis de la Poussière'; })).toContain('Dust United in “es”');
    for (const bad of ['Dust United, 3-0', 'Dust United 3-0', 'Dust United (final)', 'Dust United — Tide Rovers', 'Dust – United', 'Dust United 2041', 'Dust\nUnited', 'D', 'Dust United vs Tide, and more', ' ', 'Dust  United', `Dust ${'u'.repeat(60)}`]) expect(missing((g) => { g.home.latin.push(bad); g.home.say.en = bad; }), bad).toContain('Dust United in “en”');
    for (const good of ['Dust 04', 'Dust-United', 'Ó’Dust & Co.', '1. FC Dust']) expect(missing((g) => { g.home.latin.push(good); g.home.say.en = good; }), good).toBe('nothing is missing');
  });

  it('want three other goals beside the right one, each another one', () => {
    expect(missing((_, w) => { w.pop(); })).toContain('has 2 other goals');
    expect(missing((g, w) => { w[0] = { ...g, played: '2041-09-01' }; })).toBe('Two of the answers name the same goal');
    // Also with the sides the other way round, or by another name of his.
    expect(missing((g, w) => { w[0] = { ...copy(g), home: g.away, away: g.home }; })).toBe('Two of the answers name the same goal');
    expect(missing((g, w) => { w[2] = { ...copy(g), scorer: named('V. Lunardi', 'Vexo Lunardi') }; })).toBe('Two of the answers name the same goal');
    expect(missing((_, w) => { w[1] = copy(w[0]!); })).toBe('Two of the answers name the same goal');
    // Another year, other sides or another man is another goal.
    expect(missing((g, w) => { w[0] = { ...copy(g), played: '2040-09-01' }; w[1] = { ...copy(g), away: named('Moon Town') }; w[2] = { ...copy(g), scorer: named('Oro Crater'), person: person('Oro Crater') }; })).toBe('nothing is missing');
    // Two men who are written the same way in one language would be one answer twice.
    expect(missing((g, w) => { w[0] = { ...copy(g), scorer: named('Vexo Lunardy'), person: person('Vexo Lunardy') }; w[0]!.scorer.ka = g.scorer.ka; w[0]!.scorer.say.ka = g.scorer.say.ka; })).toBe('Two of the answers read the same in “ka”');
  });

  it('take no side for a man and no man for a side (review 8, B4)', () => {
    expect(missing((_, w) => { w[0]!.scorer = named('Tide Rovers'); })).toBe('Tide Rovers is the name of a side, not of a man');
    expect(missing((_, w) => { w[1] = scored('Crater City', 'Tide Rovers', 'Moon Town', '2040-01-01'); })).toContain('not of a man');
    expect(missing((g) => { g.away = g.home; })).toContain('on both sides');
  });

  it('take only a man who is among the people of our football database (third review, 10)', () => {
    expect(missing((_, w) => { w[0]!.scorer = named('Germany'); })).toBe('Our football database has no footballer behind the name Germany');
    expect(missing((_, w) => { delete w[1]!.person; })).toBe('Our football database has no footballer behind the name Milo Vantor');
    expect(missing((_, w) => { w[1]!.person.id = w[0]!.person.id; })).toBe('Two footballers of the answers have one name, or one has two');
  });
});

describe('a stored name', () => {
  it('is his by all of it, whatever its case and accents, and never by a part', () => {
    const he = { latin: ['Véxo Lunardi', 'Dust & Co'], en: ['The Moon'] };
    for (const text of ['VEXO LUNARDI', 'vexo  lunardi', 'Dust Co', 'the moon']) expect(isNamed(text, he), text).toBe(true);
    for (const text of ['Lunardi', 'Vexo', 'Gino Lunardi', '', '—']) expect(isNamed(text, he), text).toBe(false);
  });
  it('leaves the years of a line readable', () => { expect(yearsIn('Euro ’88, 2041 and 12041')).toEqual([1988, 2041]); });
});

import { describe, expect, it } from 'vitest';
import '../setup.js';
import { answersOf, CARD_LEVELS, CARDS_A_DAY, cardText, dealCards, daysWithoutRepeat, languagesOf, levelOf, menOf, poolSays, shares, type CardUse, type PoolCard } from '../../src/modules/harness/harness.days.cards.js';
import { daysApart, seeded } from '../../src/modules/harness/harness.days.facts.js';
import { toFifaSessionCard } from '../../src/modules/daily-challenges/daily-challenges.service.js';
import { cardDetectiveToday } from '../../src/modules/daily-challenges/card-detective.days.js';
import { todayOf } from '../../src/modules/harness/harness.days.drawn.js';
import { nameIn, wordsFrom } from '../../src/modules/daily-challenges/card-detective.words.js';

const START = Date.parse('2027-01-01T00:00:00Z');
const dayAt = (n: number) => new Date(START + n * 86_400_000).toISOString().slice(0, 10);

/** An invented pool: `men` footballers, each on `each` cards, in the levels of the real mix. */
function pool(men: number, each = 1): PoolCard[] {
  return Array.from({ length: men * each }, (_, i): PoolCard => {
    const man = i % men;
    return { id: `c${i}`, man: `m${man}`, edition: `E${i % 12}`, level: i % 10 < 4 ? 'hard' : i % 10 < 8 ? 'medium' : 'easy', answers: new Set([`zorb ${man}`]) };
  });
}
function deal(cards: readonly PoolCard[], days: number, seed = 1, before: readonly CardUse[] = []) {
  const uses = [...before];
  const random = seeded(seed);
  for (let n = 0; n < days; n += 1) {
    const day = dayAt(n);
    const ids = dealCards({ day, cards, uses, random });
    if (!ids) throw new Error(`no cards for day ${n}`);
    uses.push({ day, ids });
  }
  return uses.slice(before.length);
}

describe('Card Detective: how hard a card is', () => {
  it('goes by the players once enough of them had it, and by its label before', () => {
    expect(levelOf('veryHard', 50, 45)).toBe('easy');
    expect(levelOf('easy', 50, 36)).toBe('medium');
    expect(levelOf('easy', 200, 100)).toBe('hard');
    expect(levelOf('veryHard', 49, 49)).toBe('hard');
    expect([levelOf('easy', 0, 0), levelOf('medium', 0, 0), levelOf('hard', 0, 0)]).toEqual(['easy', 'medium', 'hard']);
  });

  it('gives every level its share of what is left, and one at least', () => {
    expect(shares({ easy: 200, medium: 400, hard: 400 }, 10)).toEqual({ easy: 2, medium: 4, hard: 4 });
    expect(shares({ easy: 1, medium: 500, hard: 500 }, 10)).toMatchObject({ easy: 1 });
    expect(shares({ easy: 0, medium: 3, hard: 90 }, 10)).toEqual({ easy: 0, medium: 1, hard: 9 });
    for (const left of [{ easy: 7, medium: 90, hard: 3 }, { easy: 11, medium: 12, hard: 13 }, { easy: 1, medium: 1, hard: 60 }]) expect(Object.values(shares(left, 10)).reduce((a, b) => a + b, 0)).toBe(10);
  });
});

describe('Card Detective: dealing a day', () => {
  const cards = pool(120, 3);
  const uses = deal(cards, 150);
  const level = new Map(cards.map((c) => [c.id, c.level]));
  const man = new Map(cards.map((c) => [c.id, c.man]));

  it('gives every day ten different footballers, with an easy, a medium and a hard card', () => {
    for (const u of uses) {
      expect(new Set(u.ids).size).toBe(CARDS_A_DAY);
      expect(new Set(u.ids.map((id) => man.get(id))).size).toBe(CARDS_A_DAY);
      for (const l of CARD_LEVELS) expect(u.ids.some((id) => level.get(id) === l), `${u.day} ${l}`).toBe(true);
    }
  });

  it('repeats no card before every card has been played, and long after that', () => {
    const last = new Map<string, string>();
    let first: number | null = null;
    const gaps: number[] = [];
    for (const [n, u] of uses.entries()) for (const id of u.ids) {
      if (last.has(id)) { first ??= n; gaps.push(daysApart(last.get(id)!, u.day)); }
      last.set(id, u.day);
    }
    // 360 cards last 36 days; at the turn the last few of one level can be mixed with old ones.
    expect(first).toBeGreaterThanOrEqual(34);
    expect(last.size).toBe(360);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(14);
  });

  it('starts with the cards nobody has had, whatever the old dealing repeated', () => {
    const before = [{ day: '2026-12-30', ids: cards.slice(0, 100).map((c) => c.id) }, { day: '2026-12-31', ids: cards.slice(50, 150).map((c) => c.id) }];
    const old = new Set(before.flatMap((u) => u.ids));
    expect(deal(cards, 20, 3, before).flatMap((u) => u.ids).filter((id) => old.has(id))).toEqual([]);
  });

  it('knows the days after it too: a day in a gap repeats none of them', () => {
    const later = [{ day: dayAt(3), ids: cards.slice(0, 200).map((c) => c.id) }];
    const ids = dealCards({ day: dayAt(0), cards, uses: later, random: seeded(5) })!;
    expect(ids.filter((id) => later[0]!.ids.includes(id))).toEqual([]);
  });

  it('keeps what stays of a day, in its place, and takes neither what was turned down nor the same man', () => {
    const [day] = uses;
    const [out, ...keep] = day!.ids;
    const ids = dealCards({ day: day!.day, cards, uses, random: seeded(9), keep, not: new Set([out!]) })!;
    expect(ids.slice(0, 9)).toEqual(keep);
    expect(ids[9]).not.toBe(out);
    expect(new Set(ids.map((id) => man.get(id))).size).toBe(10);
  });

  it('asks nobody whom the other card game asks that day, and nobody two cards can be answered with', () => {
    const answered = new Set(['zorb 1', 'zorb 2']);
    for (let s = 0; s < 20; s += 1) expect(dealCards({ day: dayAt(0), cards, uses: [], random: seeded(s), answered })!.some((id) => ['m1', 'm2'].includes(man.get(id)!))).toBe(false);
    const alike = pool(11).map((c, i) => (i < 2 ? { ...c, answers: new Set([`zorb ${i}`, 'zorbino']) } : c));
    for (let s = 0; s < 20; s += 1) expect(dealCards({ day: dayAt(0), cards: alike, uses: [], random: seeded(s) })!.filter((id) => id === 'c0' || id === 'c1')).toHaveLength(1);
  });

  it('gives the one free place of a day to the level it lacks', () => {
    const level = (from: number, to: number, l: PoolCard['level']) => pool(60).slice(from, to).map((c): PoolCard => ({ ...c, level: l }));
    const few = [...level(0, 2, 'hard'), ...level(2, 9, 'medium'), ...level(9, 50, 'hard'), ...level(50, 60, 'easy')];
    const byId = new Map(few.map((c) => [c.id, c.level]));
    for (let s = 0; s < 20; s += 1) {
      const ids = dealCards({ day: dayAt(0), cards: few, uses: [], random: seeded(s), keep: few.slice(0, 9).map((c) => c.id) })!;
      expect(byId.get(ids[9]!)).toBe('easy');
    }
  });

  it('brings no card back while ten new ones still go together, whichever it takes first', () => {
    // Of eleven new ones, one shares a name with two others: with him in the day there are only nine.
    const eleven = pool(11).map((c, i): PoolCard => ({ ...c, answers: new Set(i === 0 ? ['both', 'other'] : i === 1 ? ['both', 'one'] : i === 2 ? ['other', 'two'] : [`zorb ${i}`]) }));
    const old = pool(40).slice(11).map((c): PoolCard => ({ ...c }));
    const uses = [{ day: dayAt(-120), ids: old.map((c) => c.id) }];
    for (let s = 0; s < 40; s += 1) expect(dealCards({ day: dayAt(0), cards: [...eleven, ...old], uses, random: seeded(s) })!.filter((id) => old.some((c) => c.id === id)), `seed ${s}`).toEqual([]);
  });

  it('knows an answer in every alphabet, and the surname alone', () => {
    const card = (name: string, name_ka: string | null, ...accepted: string[]) => answersOf({ name, name_ka, accepted });
    const both = (a: Set<string>, b: Set<string>) => [...a].some((x) => b.has(x));
    expect(both(card('Zorb Quill', 'ზორბ ქვილი'), card('Vex Quill', 'ვექს კვილი'))).toBe(true);
    expect(both(card('Zorb Quill', 'ზორბ ქვილი'), card('Vex Morn', 'ვექს ქვილი'))).toBe(true);
    expect(both(card('Zorb', null, 'زورب'), card('Vex', null, 'زورب'))).toBe(true);
    expect(both(card('Zorb Quill', 'ზორბ ქვილი', 'Зорб Квилл'), card('Vex Morn', 'ვექს მორნი', 'Векс Морн'))).toBe(false);
  });

  it('turns to the next day when its players do, at 00:00 UTC', () => {
    const night = new Date('2027-01-02T01:00:00Z');
    expect([cardDetectiveToday(night), todayOf('card-detective', night), todayOf('conexiones', night)]).toEqual(['2027-01-02', '2027-01-02', '2027-01-01']);
  });

  it('says so when there are not ten footballers', () => {
    expect(dealCards({ day: dayAt(0), cards: pool(9, 5), uses: [], random: seeded(1) })).toBeNull();
  });
});

describe('Card Detective: how long the pool lasts', () => {
  const cards = pool(100);
  it('counts the coming days that hold only new cards, and what is left after them', () => {
    const uses = [{ day: '2026-12-31', ids: cards.slice(0, 10).map((c) => c.id) }, { day: '2027-01-01', ids: cards.slice(10, 20).map((c) => c.id) }, { day: '2027-01-02', ids: cards.slice(20, 30).map((c) => c.id) }];
    expect(daysWithoutRepeat(cards, uses, '2027-01-01')).toEqual({ days: 8, unused: 70, comesBack: 10 });
    expect(daysWithoutRepeat(cards, [...uses, { day: '2027-01-03', ids: ['c0'] }], '2027-01-01').days).toBe(1);
  });
  it('says that nothing new can come', () => {
    expect(poolSays({ days: 8, unused: 80, comesBack: 30, unwritten: 0 })).toMatch(/^No new cards come in\. 8 days left without a repeat; after that a card comes back after about 30 days$/);
    expect(poolSays({ days: 0, unused: 0, comesBack: 30, unwritten: 0 })).toContain('Every card has been played');
    expect(poolSays({ days: 0, unused: 6, comesBack: 30, unwritten: 3 })).toMatch(/The 6 cards nobody had yet do not fill a day.*3 more cards wait for a name or word/);
  });
});

describe('Card Detective: names and words', () => {
  const card = { name: 'Zorb Quill', name_ka: 'ზორბ ქვილი', accepted: ['Quill', 'Зорб Квилл', 'Квилл', 'Κουίλ', 'Ζορμπ Κουίλ', 'كويل', 'زورب كويل'], nation: 'Moonland', league: '', club: 'Moon FC' };
  const all = Object.fromEntries(['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'].map((l) => [l, `w-${l}`]));
  it('shows the name in the reader’s letters', () => {
    expect(['ka', 'ru', 'el', 'ar', 'tr', undefined].map((l) => nameIn(card, l))).toEqual(['ზორბ ქვილი', 'Зорб Квилл', 'Ζορμπ Κουίλ', 'زورب كويل', 'Zorb Quill', 'Zorb Quill']);
    expect(nameIn({ ...card, accepted: ['Quill'] }, 'ar')).toBeNull();
  });
  it('knows in which languages a card is whole: a word nobody has to write is no gap', () => {
    const { ar: _, ...noArabic } = all;
    const words = (club: Record<string, string>) => wordsFrom([{ kind: 'nation', word: 'Moonland', labels: all }, { kind: 'club', word: 'Moon FC', labels: club }]);
    expect(languagesOf(card, words(all))).toHaveLength(12);
    expect(languagesOf(card, words(noArabic))).not.toContain('ar');
    expect(words(noArabic).say('club', 'Moon FC', 'ar')).toBe('w-en');
    expect(words(all).say('club', 'Sun FC', 'ar')).toBe('Sun FC');
  });
  it('sends the club in English for its badge and in the reader’s language for his eyes', () => {
    const row = { ...card, id: 'x', edition: 'E1', edition_label: 'E 1', overall: 88, position: 'ST', nation_code: 'xx', photo_id: null, photo_ver: null, difficulty: 'easy', pac: 1, sho: 2, pas: 3, dri: 4, def: 5, phy: 6 } as unknown as Parameters<typeof toFifaSessionCard>[0];
    const words = wordsFrom([{ kind: 'nation', word: 'Moonland', labels: all }, { kind: 'club', word: 'Moon FC', labels: { ...all, en: 'Moon FC' } }]);
    expect(toFifaSessionCard(row, words, 'el')).toMatchObject({ name: 'Ζορμπ Κουίλ', nation: 'w-el', nationCode: 'xx', club: 'Moon FC', clubName: 'w-el', league: '', leagueName: '' });
    expect(toFifaSessionCard(row, words, 'es-ES')).toMatchObject({ clubName: 'w-es' });
  });
  it('knows one footballer on several cards', () => {
    const row = (id: string, name: string, source_key: string, photo_id: number | null = null) => ({ id, name, source_key, photo_id });
    const men = menOf([row('a', 'Zorb', 's:E1:7'), row('b', 'Zorb Jr', 's:E2:7'), row('c', 'ZÒRB', 's:E3-zorb'), row('d', 'Quill', 's:E1:8', 9), row('e', 'Q. Quill', 's:E2-q', 9), row('f', 'Moon', 's:E1:10')]);
    expect(men.get('a')).toBe(men.get('b'));
    expect(men.get('a')).toBe(men.get('c'));
    expect(men.get('d')).toBe(men.get('e'));
    expect(new Set(men.values()).size).toBe(3);
  });
  it('tells the judge what is on the card', () => {
    expect(cardText({ id: 'x', name: 'Zorb', edition: 'E 1', position: 'ST', overall: 88, nation: 'Moonland', league: '', club: 'Moon FC', stats: { pace: 90 }, level: 'easy', languages: [] })).toBe('Zorb (E 1): ST, Moonland, Moon FC; rating 88; pace 90; dealt as an easy card');
  });
});

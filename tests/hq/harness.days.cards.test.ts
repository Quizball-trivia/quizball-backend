import { describe, expect, it } from 'vitest';
import '../setup.js';
import { answersOf, CARD_LEVELS, CARDS_A_DAY, cardText, dealCards, daysWithoutRepeat, languagesOf, levelOf, menOf, mixing, poolSays, precomputeMixing, shares, together, tries, type CardUse, type PoolCard } from '../../src/modules/harness/harness.days.cards.js';
import { daysApart, pacer, seeded } from '../../src/modules/harness/harness.days.facts.js';
import { matchesName } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { toFifaSessionCard } from '../../src/modules/daily-challenges/daily-challenges.service.js';
import { cardDetectiveToday } from '../../src/modules/daily-challenges/card-detective.days.js';
import { todayOf } from '../../src/modules/harness/harness.days.drawn.js';
import { ATTEMPT_RULES } from '../../src/modules/daily-challenges/verified/attempt.rules.js';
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

  it('brings none back either when the one that shuts out two others is the one it would always take first', () => {
    // Everybody but the first two was seen on another card a day ago, so the first two always look best.
    const eleven = pool(11).map((c, i): PoolCard => ({ ...c, level: CARD_LEVELS[i % 3]!, answers: new Set(i === 0 ? ['both', 'other'] : i === 5 ? ['both', 'one'] : i === 6 ? ['other', 'two'] : [`zorb ${i}`]) }));
    const twins = eleven.slice(2).map((c): PoolCard => ({ ...c, id: `${c.id}-old`, edition: 'OLD' }));
    const old = pool(60).slice(20);
    const uses = [{ day: dayAt(-1), ids: twins.map((c) => c.id) }, { day: dayAt(-200), ids: old.map((c) => c.id) }];
    const isNew = new Set(eleven.map((c) => c.id));
    for (let s = 0; s < 40; s += 1) expect(dealCards({ day: dayAt(0), cards: [...eleven, ...twins, ...old], uses, random: seeded(s) })!.filter((id) => !isNew.has(id)), `seed ${s}`).toEqual([]);
  });

  it('works out the most cards that go together, and keeps a level for which only one of them is left', () => {
    const cards = pool(12).map((c, i): PoolCard => ({ ...c, level: i === 0 ? 'hard' : i % 2 ? 'easy' : 'medium' }));
    const rivals = (pairs: ReadonlyArray<readonly [number, number]>) => (a: PoolCard, b: PoolCard) => pairs.some(([x, y]) => (a.id === `c${x}` && b.id === `c${y}`) || (a.id === `c${y}` && b.id === `c${x}`));
    const ids = (pairs: ReadonlyArray<readonly [number, number]>, room = 10, levels: readonly PoolCard['level'][] = []) => together(cards, levels, room, rivals(pairs)).map((c) => c.id);
    expect(ids([])).toHaveLength(12);
    // A ring of five: two of it at most.
    expect(ids([[1, 2], [2, 3], [3, 4], [4, 5], [5, 1]], 12)).toHaveLength(9);
    // The hard one shuts out three: ten without him, but then a hard one that was played takes a place.
    expect(ids([[0, 1], [0, 2], [0, 3]], 9, CARD_LEVELS)).toContain('c0');
    expect(ids([[0, 1], [0, 2], [0, 3]], 12, [])).not.toContain('c0');
  });

  it('takes a third card of one edition rather than one that was played', () => {
    const nine = pool(9).map((c, i): PoolCard => ({ ...c, edition: i < 2 ? 'A' : `F${i}`, level: (['easy', 'medium', 'hard'] as const)[i % 3]! }));
    const more = pool(11).slice(9);
    const [fresh, old] = [{ ...more[0]!, edition: 'A' }, { ...more[1]!, edition: 'B' }];
    const uses = [{ day: dayAt(-90), ids: [old.id] }];
    for (let s = 0; s < 20; s += 1) expect(dealCards({ day: dayAt(0), cards: [...nine, fresh, old], uses, random: seeded(s), keep: nine.map((c) => c.id) })![9]).toBe(fresh.id);
  });

  it('looks for another order when a shared name shuts out the only card of a level', () => {
    const cards = pool(40).map((c, i): PoolCard => ({ ...c, level: i === 0 ? 'hard' : i < 20 ? 'easy' : 'medium', answers: new Set(i === 0 ? ['one'] : i === 1 ? ['one', 'two'] : [`zorb ${i}`]) }));
    for (let s = 0; s < 40; s += 1) expect(dealCards({ day: dayAt(0), cards, uses: [], random: seeded(s) }), `seed ${s}`).toContain('c0');
  });

  it('finds the only hard card a place when the game takes it for an easy one, whichever comes first', () => {
    const cards = pool(40).map((c, i): PoolCard => ({ ...c, level: i === 0 ? 'hard' : i < 12 ? 'easy' : 'medium' }));
    const mixed = (a: string, b: string) => (a === 'c0' || b === 'c0') && [a, b].some((id) => Number(id.slice(1)) > 0 && Number(id.slice(1)) < 11);
    for (let s = 0; s < 40; s += 1) {
      const ids = dealCards({ day: dayAt(0), cards, uses: [], random: seeded(s), mixed })!;
      expect(ids, `seed ${s}`).toContain('c0');
      expect(ids.filter((id) => mixed('c0', id)), `seed ${s}`).toEqual([]);
    }
  });

  it('gives the last place to the one new card, also when every card of another level was played', () => {
    const nine = pool(9).map((c, i): PoolCard => ({ ...c, level: CARD_LEVELS[i % 3]! }));
    const more = pool(30).slice(9).map((c, i): PoolCard => ({ ...c, level: i === 0 ? 'easy' : 'hard' }));
    const uses = [{ day: dayAt(-90), ids: more.slice(1).map((c) => c.id) }];
    for (let s = 0; s < 20; s += 1) expect(dealCards({ day: dayAt(0), cards: [...nine, ...more], uses, random: seeded(s), keep: nine.map((c) => c.id) })![9]).toBe(more[0]!.id);
  });

  it('takes one card back when a level has no new one left, and no more than that', () => {
    const cards = pool(60).map((c, i): PoolCard => ({ ...c, level: i < 20 ? 'hard' : i < 40 ? 'easy' : 'medium' }));
    const uses = [{ day: dayAt(-90), ids: cards.slice(0, 20).map((c) => c.id) }];
    for (let s = 0; s < 20; s += 1) expect(dealCards({ day: dayAt(0), cards, uses, random: seeded(s) })!.filter((id) => uses[0]!.ids.includes(id)), `seed ${s}`).toHaveLength(1);
  });

  it('knows two cards the game itself would take for one another: a name of two letters, a slip, other letters', () => {
    const mixed = (a: string[], b: string[]) => mixing(new Map([a, b].map(([name, ...accepted], i) => [`${i}`, { id: `${i}`, name: name!, name_ka: null, accepted }])))('0', '1');
    expect(mixed(['Zorb Ax'], ['Vex Ax'])).toBe(true);
    expect(mixed(['Quellbrook'], ['Quellbrok'])).toBe(true);
    expect(mixed(['Morn Quellbrook'], ['Zorb Quellbrok'])).toBe(true);
    expect(mixed(['Zorbino'], ['Morn', 'ზორბინო'])).toBe(true);
    expect(mixed(['Zorb Quill'], ['Vex Morn'])).toBe(false);
    // Neither is a slip in the other, but "Vorgad" is one in both.
    expect(mixed(['Zorb Vorgal'], ['Quill Morgad'])).toBe(true);
    expect(mixed(['Zorb Vorgal'], ['Quill Mortad'])).toBe(false);
    // BEFORE-ON multi-word surname endings: gameplay matcher accepts "Kal Murgal" for both, so dealer must catch the clash.
    expect(matchesName('Kal Murgal', ['Zorb Kal Vorgal'], null)).toBe(true);
    expect(matchesName('Kal Murgal', ['Quill Kal Murtad'], null)).toBe(true);
    expect(mixed(['Zorb Kal Vorgal'], ['Quill Kal Murtad'])).toBe(true);
  });

  it('precomputes all name pairs in <= 10 ms slices before dealing so no search step compares names', async () => {
    const S = [
      ['ka', 'lo', 'mir', 'ten', 'vos', 'pel', 'dra', 'qui', 'nor', 'zub'],
      ['ко', 'ла', 'мир', 'тен', 'вос', 'пел', 'дра', 'кви', 'нор', 'зуб'],
      ['კო', 'ლა', 'მირ', 'ტენ', 'ვოს', 'პელ', 'დრა', 'კვი', 'ნორ', 'ზუბ'],
      ['كو', 'لا', 'مير', 'تن', 'فوس', 'بل', 'درا', 'كي', 'نور', 'زب'],
    ];
    for (const [fresh, played] of [[60, 0], [40, 300], [60, 600], [600, 0]] as const) {
      const rnd = seeded(7);
      const pick = (a: string[]) => a[Math.floor(rnd() * a.length)]!;
      const word = (a: string[]) => pick(a) + pick(a) + pick(a);
      const rows = Array.from({ length: fresh + played }, (_, i) => ({
        id: `c${i}`,
        name: `${word(S[0]!)} ${word(S[0]!)}`,
        name_ka: `${word(S[2]!)} ${word(S[2]!)}`,
        accepted: Array.from({ length: 18 }, (_, k) => `${word(S[k % 4]!)} ${word(S[k % 4]!)}`),
      }));
      const cards = rows.map((r, i) => ({ id: r.id, edition: `e${i % 5}`, level: CARD_LEVELS[i % 3]!, man: r.id, answers: answersOf(r) }));
      const uses = Array.from({ length: played / 10 }, (_, d) => ({
        day: new Date(Date.UTC(2031, 0, 1 + d)).toISOString().slice(0, 10),
        ids: rows.slice(fresh + d * 10, fresh + d * 10 + 10).map((r) => r.id),
      }));

      // Measure REAL event-loop lag via a concurrent setImmediate canary while precomputeMixing runs with pacer(6).
      const preSlices: number[] = [];
      let running = true;
      let lastTick = performance.now();
      const canary = (async () => {
        while (running) {
          await new Promise<void>((r) => setImmediate(r));
          const now = performance.now();
          preSlices.push(now - lastTick);
          lastTick = now;
        }
      })();
      const mixed = await precomputeMixing(new Map(rows.map((r) => [r.id, r])), rows.map((r) => r.id), pacer(6));
      running = false;
      await canary;

      // Measure every dealing step (all name comparisons already done: O(1) lookup only).
      const dealSteps: number[] = [];
      let t = performance.now();
      let best: string[] | null = null;
      for (const b of tries({ day: '2031-06-01', cards, uses, random: seeded(3), mixed })) {
        dealSteps.push(performance.now() - t);
        t = performance.now();
        best = b;
      }
      const maxPreMs = Math.max(...preSlices);
      const maxDealMs = Math.max(...dealSteps);
      console.log(`[cards.bench] fresh=${fresh} played=${played} preSlices=${preSlices.length} maxPreMs=${maxPreMs.toFixed(1)} dealSteps=${dealSteps.length} maxDealMs=${maxDealMs.toFixed(1)} picked=${best?.length}`);
      expect(maxPreMs).toBeLessThan(15);
      expect(maxDealMs).toBeLessThan(15);
    }
  }, 30_000);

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
    expect(poolSays({ days: 0, unused: 0, comesBack: 0, cards: 0, unwritten: 300 })).toBe('No card can be dealt yet: 300 cards wait for a name or word in some language');
    expect(poolSays({ days: 8, unused: 80, comesBack: 30, cards: 300, unwritten: 0 })).toMatch(/^No new cards come in\. 8 days left without a repeat; after that a card comes back after about 30 days$/);
    expect(poolSays({ days: 0, unused: 0, comesBack: 30, cards: 300, unwritten: 0 })).toContain('Every card has been played');
    expect(poolSays({ days: 0, unused: 6, comesBack: 30, cards: 300, unwritten: 3 })).toMatch(/The 6 cards nobody had yet do not fill a day.*3 more cards wait for a name or word/);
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
  it('leaves the club as it stands on the card for its badge, and adds it in the reader’s language', () => {
    const row = { ...card, id: 'x', edition: 'E1', edition_label: 'E 1', overall: 88, position: 'ST', nation_code: 'xx', photo_id: null, photo_ver: null, difficulty: 'easy', pac: 1, sho: 2, pas: 3, dri: 4, def: 5, phy: 6 } as unknown as Parameters<typeof toFifaSessionCard>[0];
    const words = wordsFrom([{ kind: 'nation', word: 'Moonland', labels: all }, { kind: 'club', word: 'Moon FC', labels: { ...all, en: 'Moon FC' } }]);
    expect(toFifaSessionCard(row, words, 'el')).toMatchObject({ name: 'Ζορμπ Κουίλ', nation: 'w-el', nationCode: 'xx', club: 'Moon FC', clubName: 'w-el', league: '', leagueName: '' });
    expect(toFifaSessionCard(row, words, 'es-ES')).toMatchObject({ clubName: 'w-es' });
  });
  it('sends a card exactly as before as long as HQ does not deal the days', () => {
    // The response as the website and the phone apps know it: the same fields, in the same order, with the same values.
    const before = (c: typeof card, locale?: string) => {
      const name = locale === 'ka' ? c.name_ka : locale === 'ru' ? 'Зорб Квилл' : locale === 'el' ? 'Ζορμπ Κουίλ' : c.name;
      return JSON.stringify({
        id: 'x', edition: 'E1', editionLabel: 'E 1', name, acceptedAnswers: [c.name, c.name_ka, ...c.accepted], overall: 88, position: 'ST', nation: 'Moonland', nationCode: 'xx', league: 'Moon League', club: 'Moon FC',
        stats: { pac: 1, sho: 2, pas: 3, dri: 4, def: 5, phy: 6 }, faceUrl: null, difficulty: 'easy',
      });
    };
    const row = { ...card, league: 'Moon League', id: 'x', edition: 'E1', edition_label: 'E 1', overall: 88, position: 'ST', nation_code: 'xx', photo_id: null, photo_ver: null, difficulty: 'easy', pac: 1, sho: 2, pas: 3, dri: 4, def: 5, phy: 6 } as unknown as Parameters<typeof toFifaSessionCard>[0];
    for (const l of [undefined, 'en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar', 'ka-GE', 'pt-BR']) expect(JSON.stringify(toFifaSessionCard(row, null, l)), String(l)).toBe(before(card, l));
    // And what the server says of it while it is played, and after.
    const rules = ATTEMPT_RULES.cardDetective!;
    const item = toFifaSessionCard(row, null, 'ar');
    const open = { ...(rules.initialState(item as never, 0, {}) as object), open: ['nation', 'league', 'club'] };
    expect(JSON.stringify((rules.view(item as never, open as never, {}) as { clues: unknown }).clues)).toBe('{"nation":{"name":"Moonland","code":"xx"},"league":"Moon League","club":"Moon FC"}');
    expect(Object.keys(JSON.parse(JSON.stringify(rules.reveal(item as never, open as never))) as object)).toEqual(['name', 'overall', 'position', 'nation', 'nationCode', 'league', 'club', 'stats', 'faceUrl', 'solved', 'points']);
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

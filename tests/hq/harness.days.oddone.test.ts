import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { inventedPlaces, COUNTRIES, honoursOf, listsOf, pageOf, text, universe, type Player } from './daily-makers.fixtures.js';
import type { Career } from '../../src/modules/harness/harness.days.careers.js';

vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const { careerOver, countriesOf, mayChange, mentions, nationsOf, readWhole, rulesOut, spellsOf, TRANSFERS } = await import('../../src/modules/harness/harness.days.careers.js');
const { cardAbout, LOOSER, pickCards, revealLine, topicsOf } = await import('../../src/modules/harness/harness.days.oddone.js');
const { LANGS, seeded } = await import('../../src/modules/harness/harness.days.facts.js');
const { DF_LIMITS, DF_ORDER } = await import('../../src/modules/room/games/dato-falso/dato-falso.rules.js');

const u = universe(40, 400, 7, 5);
const honours = honoursOf(u);
const lists = [...listsOf(u, 0), ...honours];
const fame = new Map(u.players.map((p) => [p.id, p.fame]));
const known = [
  ...u.clubs.map((c) => ({ kind: 'clubs', label: text(c.name), art: { kind: 'crest' as const, src: `https://crests.invalid/${c.key}.webp` } })),
  ...['Premier League', 'FA Cup', 'La Liga', 'Copa del Rey', 'Serie A', 'Coppa Italia', 'Champions League', 'Europa League'].map((t) => ({ kind: 'trophies', label: text(t), art: { kind: 'text' as const } })),
  ...COUNTRIES.map(([flag, name]) => ({ kind: 'leagues', label: text(name), art: { kind: 'flag' as const, src: `/assets/football-grid/flags/${flag}.svg` } })),
];
const topics = topicsOf(lists, known, fame);
const people = u.players.map((p) => ({ id: p.id, pid: p.id, name: p.name, fame: p.fame }));
const world = { people, topics, squads: new Map(), decades: [new Set(u.players.map((p) => p.id))] };
const refs = lists.map((c) => c.ref);
const careerOf = (p: Player): Career => {
  const page = pageOf(p, u, honours);
  return { spells: spellsOf(page), whole: true, born: page.born as string, nations: nationsOf(page), honours: page.honours as string[], never: new Set(lists.filter((c) => !c.players.has(p.id)).map((c) => c.ref)), asked: new Set(refs), portrait: true, name: text(p.name) };
};
const all = new Map(u.players.map((p) => [p.id, careerOf(p)]));
const DAY = '2027-03-01';
const star = u.players[0]!;
const card = (career: Career, kind: 'clubs' | 'trophies' = 'clubs', day = DAY, avoid = new Set<string>()) => cardAbout(people[0]!, career, kind, 'easy', day, day, world, avoid, seeded(5));

describe('Odd One Out days', () => {
  it('says nothing false of somebody whose page could not be read in full', () => {
    const career = all.get(star.id)!;
    expect(card(career)).not.toBeNull();
    expect(card({ ...career, whole: false })).toBeNull();
  });

  it('asks four clubs he played for and one his career rules out', () => {
    for (let i = 0; i < 40; i += 1) {
      const p = people[i]!;
      const made = cardAbout(p, all.get(p.id)!, 'clubs', 'easy', DAY, DAY, world, new Set(), seeded(i))!;
      const his = u.players[i]!.clubs.map((c) => u.clubs.find((x) => x.ref === c)!.name);
      const names = made.card.options.map((o) => o.label.en);
      expect(names.filter((n) => his.includes(n))).toHaveLength(4);
      expect(his).not.toContain(names[made.card.fake]);
    }
  });

  it('does not call a club false when the career does not rule it out or his page mentions it', () => {
    const career = all.get(star.id)!;
    expect(card(career)).not.toBeNull();
    // Not listed is not "never": with nothing ruled out there is nothing false to say.
    expect(card({ ...career, never: new Set() })).toBeNull();
    const others = u.clubs.filter((c) => !star.clubs.includes(c.ref));
    expect(card({ ...career, spells: [...career.spells, ...spellsOf({ clubs: others.map((c) => `2009 ${c.name} (loan) [0 league games]`) })] })).toBeNull();
  });

  it('shows as true only a club his page has league games for', () => {
    const career = all.get(star.id)!;
    const three = { ...career, spells: career.spells.map((s, i) => (i < 3 ? s : { ...s, games: 0 })) };
    expect(card(three)).toBeNull();
  });

  it('does not offer a trophy of a country he never played in', () => {
    for (let i = 0; i < 80; i += 1) {
      const made = cardAbout(people[i]!, all.get(people[i]!.id)!, 'trophies', 'easy', DAY, DAY, world, new Set(), seeded(i));
      if (!made) continue;
      const topic = topics.trophies.find((t) => t.key === made.fake)!;
      expect(topic.players.has(people[i]!.id)).toBe(false);
      if (topic.country) expect(topics.leagues.find((l) => l.key === topic.country)!.players.has(people[i]!.id)).toBe(true);
    }
  });

  it('says "never" about a footballer who still plays only while nobody can move', () => {
    const career = all.get(star.id)!;
    const playing = { ...career, spells: career.spells.map((s, i) => (i === career.spells.length - 1 ? { ...s, now: true, to: 9999 } : s)) };
    expect(card(playing, 'clubs', '2027-03-01')).not.toBeNull();
    expect(card(playing, 'clubs', '2027-01-20')).toBeNull();
    expect(card(playing, 'clubs', '2027-07-20')).toBeNull();
    expect(card(career, 'clubs', '2027-07-20')).not.toBeNull();
    expect(card(playing, 'trophies', '2027-05-20')).toBeNull();
    expect(card(playing, 'trophies', '2027-07-20')).not.toBeNull();
    // Made before the window, played after it.
    expect(cardAbout(people[0]!, playing, 'clubs', 'easy', '2026-12-20', '2027-03-01', world, new Set(), seeded(5))).toBeNull();
  });

  it('makes a day along the difficulty curve, with no footballer and no false claim twice', async () => {
    const day = (await pickCards(DAY, DAY, world, all, [], 3))!;
    expect(day.cards.cards.map((c) => c.difficulty)).toEqual([...DF_ORDER]);
    expect(new Set(day.shown.map((s) => s.pid)).size).toBe(10);
    expect(new Set(day.shown.map((s) => s.fake)).size).toBe(10);
    const kinds = day.shown.map((s) => s.kind);
    expect(kinds.some((k, i) => i > 1 && k === kinds[i - 1] && k === kinds[i - 2])).toBe(false);
    for (const c of day.cards.cards) for (const l of LANGS) expect(c.explain[l]!.length).toBeLessThanOrEqual(DF_LIMITS.explain);
    const same = (await pickCards(DAY, DAY, world, all, [], 3))!;
    expect(same.shown).toEqual(day.shown);
    // A card's id is new each time: whoever knows the rules cannot work out tomorrow's answers from it.
    expect(same.cards.cards[0]!.id).not.toBe(day.cards.cards[0]!.id);
  });

  it('rests a footballer, by his name too, and never repeats what was false about him', async () => {
    const first = (await pickCards(DAY, DAY, world, all, [], 3))!;
    const soon = (await pickCards('2027-03-06', '2027-03-06', world, all, first.shown.map((s) => ({ ...s, pid: `other-${s.pid}` })), 3))!;
    const names = new Set(first.shown.map((s) => s.name));
    expect(soon.shown.some((s) => names.has(s.name))).toBe(false);
    let shown = first.shown;
    for (let i = 0; i < 12; i += 1) {
      const day = new Date(Date.parse(`${DAY}T00:00:00Z`) + (i + 1) * 86_400_000).toISOString().slice(0, 10);
      shown = [...shown, ...((await pickCards(day, day, world, all, shown, i))?.shown ?? [])];
    }
    const seen = new Map<string, string>();
    for (const s of shown) {
      const last = seen.get(s.name);
      if (last) expect((Date.parse(s.day) - Date.parse(last)) / 86_400_000).toBeGreaterThanOrEqual(LOOSER.player);
      seen.set(s.name, s.day);
    }
    expect(await pickCards(DAY, DAY, { ...world, people: people.slice(0, 9) }, all, [], 1)).toBeNull();
  });

  it('leaves the cards that stay in their places, and makes the others about somebody else', async () => {
    const first = (await pickCards(DAY, DAY, world, all, [], 3))!;
    const kept = new Map([...first.cards.cards.entries()].filter(([slot]) => slot !== 2 && slot !== 7));
    const again = [2, 7].map((slot) => first.cards.cards[slot]!);
    const avoid = new Set(again.map((c) => `${c.player.id}|${c.category}`));
    for (let seed = 1; seed <= 5; seed += 1) {
      const next = (await pickCards(DAY, DAY, { ...world, avoid }, all, first.shown.filter((_, slot) => kept.has(slot)), seed, kept))!.cards.cards;
      for (const [slot, c] of kept) expect(next[slot]).toEqual(c);
      expect(next.some((c) => avoid.has(`${c.player.id}|${c.category}`))).toBe(false);
      expect(new Set(next.map((c) => c.player.id)).size).toBe(10);
      expect(next.map((c) => c.difficulty)).toEqual([...DF_ORDER]);
    }
  });

  it('writes the reveal in all twelve languages', () => {
    const line = revealLine('clubs', [text('A'), text('B'), text('C'), text('D')], text('X'));
    expect(Object.keys(line).sort()).toEqual([...LANGS].sort());
    expect(line.en).toBe('Played for A, B, C and D. Never for X.');
    expect(line.ka).toContain('X ka');
  });
});

describe('career pages', () => {
  it('reads club spells, loans and who still plays', () => {
    const spells = spellsOf({ clubs: ['2018-2019 Zorzor (the club Zorzor FC) (loan) [30 league games]', '2020-now Quib Town [4 league games, about 2 a season]', '2017 Vlem B'] });
    expect(spells).toEqual([{ name: 'zorzor | zorzor', games: 30, now: false, from: 2018, to: 2019, loan: true }, { name: 'quib town', games: 4, now: true, from: 2020, to: 9999, loan: false }]);
    expect(careerOver({ spells: spells.slice(0, 1) }, '2027-03-01')).toBe(true);
    expect(careerOver({ spells }, '2027-03-01')).toBe(false);
    expect(careerOver({ spells: [] }, '2027-03-01')).toBe(false);
  });

  it('knows when a page has a line it cannot read', () => {
    const page = { clubs: ['2018-2019 Zorzor [30 league games]'], 'national teams': ['2010-2014 Zorland [20 caps]'] };
    expect(readWhole(page)).toBe(true);
    expect(readWhole({})).toBe(true);
    expect(readWhole({ ...page, clubs: [...page.clubs, 'around 2020 Quib Town'] })).toBe(false);
    expect(readWhole({ ...page, clubs: [...page.clubs, 7] })).toBe(false);
    expect(readWhole({ ...page, 'national teams': ['Zorland, 20 caps'] })).toBe(false);
  });

  it('knows a club by its own words only, and no country for a club it cannot place', () => {
    const career = { spells: spellsOf({ clubs: ['2010-2012 Quib Town United [30 league games]', '2013 Dreffc [0 league games]'] }) };
    expect(mentions(career, ['quib town united'])).toBe(true);
    expect(mentions(career, ['town uni'])).toBe(false);
    expect(mentions(career, ['dreffc'], true)).toBe(false);
    expect(countriesOf(career)).toBeNull();
  });

  it('takes a clue as ruled out only under every name it was asked by', () => {
    const career = { never: new Set(['club:a']), asked: new Set(['club:a', 'club-a']) };
    expect(rulesOut(career, ['club:a'])).toBe(true);
    expect(rulesOut(career, ['club:a', 'club-a'])).toBe(false);
    expect(rulesOut(career, ['club:unknown'])).toBe(false);
  });

  it('sees a transfer window between the day a claim is made and the day it is played', () => {
    const open = (made: string, day: string) => mayChange(made, day, TRANSFERS);
    expect([open('2027-01-15', '2027-02-14'), open('2027-02-11', '2027-03-13'), open('2027-05-20', '2027-06-19'), open('2026-12-02', '2027-01-01'), open('2026-11-20', '2026-12-20')]).toEqual([true, false, true, true, false]);
  });
});

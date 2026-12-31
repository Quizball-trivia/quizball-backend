import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { inventedPlaces, listsOf, text, universe } from './daily-makers.fixtures.js';

vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const { countryOf } = await import('../../src/modules/harness/harness.days.places.js');
const { bestDay, codeOf, earlierDays, giveDays, PLACES } = await import('../../src/modules/harness/harness.wishes.days.js');
const { offerFor, stillTakes, wishStatus } = await import('../../src/modules/harness/harness.wishes.js');
const { wantOf } = await import('../../src/modules/harness/harness.days.js');
const { restClash } = await import('../../src/modules/harness/harness.days.facts.js');
const { forPlace, swapClash } = await import('../../src/modules/harness/harness.days.top10.js');
const { pairClubs, pairOptions, pickPairs, swapClash: swapPairs } = await import('../../src/modules/harness/harness.days.pairs.js');
const { categoryFor } = await import('../../src/modules/harness/harness.country-orders.js');

const TODAY = '2027-03-01';
const FAR = '2028-03-01';
const days = (from: number, n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + (from + i) * 86_400_000).toISOString().slice(0, 10));
const wish = (id: string, needs: number) => ({ id, market: 'tr', needs });

describe('Days the team asked for', () => {
  it('gives the first free days to the oldest wish, past what is stored or being read', () => {
    const given = giveDays(TODAY, new Set(days(0, 3)), new Set(days(4, 1)), FAR, [wish('a', 2), wish('b', 1), wish('full', -1)]);
    expect([...given].map(([day, w]) => [day, w.id])).toEqual([[days(3, 1)[0], 'a'], [days(5, 1)[0], 'a'], [days(6, 1)[0], 'b']]);
  });

  it('gives no day after the last one the game allows', () => {
    expect([...giveDays(TODAY, new Set(), new Set(), days(1, 1)[0]!, [wish('a', 5)]).keys()]).toEqual(days(0, 2));
  });

  it('brings a new day forward to the first ordinary one from three days on, never beside another wished day', () => {
    const stored = new Set(days(0, 20));
    const late = days(19, 1)[0]!;
    expect(earlierDays(late, TODAY, stored, new Set())).toEqual(days(3, 16));
    expect(earlierDays(late, TODAY, stored, new Set(days(4, 1)))).toEqual(days(6, 13));
    expect(earlierDays(days(4, 1)[0]!, TODAY, stored, new Set(days(3, 1)))).toEqual([]);
    expect(earlierDays(days(2, 1)[0]!, TODAY, stored, new Set())).toEqual([]);
    expect(bestDay(late, days(3, 16))).toBe(days(3, 1)[0]);
    // A few days later is better than a bad place; far later is not.
    expect(bestDay(late, days(3, 16), (_, to) => (to < days(5, 1)[0]! ? 30 : 0))).toBe(days(5, 1)[0]);
    expect(bestDay(late, days(3, 16), (_, to) => (to < days(18, 1)[0]! ? 30 : 0))).toBe(days(3, 1)[0]);
    expect(bestDay(late, [])).toBeUndefined();
    // Never where a rule of the game is broken.
    expect(bestDay(late, days(3, 2), (_, to) => (to === days(3, 1)[0] ? 1_000 : 0))).toBe(days(4, 1)[0]);
    expect(bestDay(late, days(3, 2), () => 2_000)).toBeUndefined();
  });

  it('sees whom two days would stand beside after they changed places', () => {
    const [d0, d1, d2, d3, d4] = days(0, 5) as [string, string, string, string, string];
    const list = (day: string, family: string, about: string[]) => ({ day, kind: 'player' as const, tier: 'easy' as const, family, about, eids: [day] });
    const lists = [list(d0, 'a', []), list(d1, 'b', ['league:tr1']), list(d2, 'c', []), list(d3, 'd', []), list(d4, 'e', ['league:tr1'])];
    // Beside the other one about Turkey, or two days from it.
    expect(swapClash(lists)(d4, d2)).toBeGreaterThan(swapClash(lists)(d4, d3) + 15);
    // Whoever is shown again too near breaks the rule; a little later he is only worse than somebody else.
    const seen = (day: string, key: string) => ({ day, key, never: 2, rest: 4 });
    const rest = restClash([seen(d0, 'x'), seen(d3, 'x'), seen(d4, 'y'), seen(d2, 'z')]);
    expect([rest(d3, d1), rest(d3, d2), rest(d4, d1)]).toEqual([1_000, 2, 0]);
    // What moves away frees its old neighbours, and the one it changes places with is looked at too.
    expect(restClash([seen(d1, 'x'), seen(d2, 'x'), seen(d4, 'y'), seen(d3, 'y')])(d2, d4)).toBe(1_001);
    // However much of it is only shown again too soon, that alone never breaks the rule.
    expect(restClash(Array.from({ length: 60 }, (_, i) => [{ day: d1, key: `k${i}`, never: 0, rest: 40 }, { day: d4, key: `k${i}`, never: 0, rest: 40 }]).flat())(d4, d2)).toBe(999);
    // To a day that has no list at all.
    expect(swapClash(lists.filter((l) => l.day !== d2))(d4, d2)).toBeGreaterThanOrEqual(0);
    const pair = (day: string, a: string, b: string) => ({ day, a, b, stars: [] });
    expect(swapPairs([pair(d0, 'x', 'y'), pair(d1, 'm', 'n'), pair(d2, 'o', 'p'), pair(d3, 'x', 'z')])(d3, d1)).toBe(6);
    expect(swapPairs([pair(d0, 'x', 'y'), pair(d2, 'o', 'p'), pair(d3, 'x', 'z')])(d3, d2)).toBe(0);
    expect(codeOf(PLACES.tr)).toBe('tr');
    expect(codeOf(undefined)).toBe('');
  });

  it('puts clubs of the country into most pairs of a Played for Both day', () => {
    const u = universe(40, 900);
    const lists = listsOf(u);
    const options = pairOptions(pairClubs(lists, u.clubs.map((c) => ({ key: c.key, label: text(c.name), crest: `club:${c.name}` }))), new Map(u.players.map((p) => [p.id, p.fame])));
    const home = (clubs: string[]) => pickPairs(TODAY, options, [], new Set(), 5, [], { clubs, lists: [], nations: [] })!.filter((o) => [o.a, o.b].some((c) => c.refs.some((r) => countryOf(r) === 'es'))).length;
    expect(home(['es'])).toBeGreaterThanOrEqual(8);
    expect(home(['es'])).toBeGreaterThan(home([]));
  });

  it('takes a Top 10 list about the country, or any when none is left', () => {
    const place = { clubs: [], lists: ['league:moon'], nations: [] };
    const list = (key: string, about: string[]) => ({ key, about }) as never;
    const [moon, mars] = [list('a', ['league:moon']), list('b', ['league:mars'])];
    expect(forPlace([mars, moon], place)).toEqual([moon]);
    expect(forPlace([mars], place)).toEqual([mars]);
    expect(forPlace([mars, moon])).toEqual([mars, moon]);
  });

  it('splits footballers like a day is split, and never loses one', () => {
    expect(wantOf(10)).toEqual({ easy: 3, medium: 4, hard: 3 });
    for (const n of [1, 2, 5, 20]) expect(Object.values(wantOf(n)).reduce((a, b) => a + b, 0)).toBe(n);
  });
});

describe('What can be asked for', () => {
  const left = new Map([['tenable', new Map([['tr', 3], ['ar', 0]])], ['grid-daily', new Map([['ar', 23]])]]);
  const offer = (game: string, stored = true) => offerFor(game, left, () => stored);

  it('counts a board held for a wish as taken once, not twice', () => {
    expect(stillTakes({ wanted: 5, ready: 1, held: 2, status: 'writing' })).toBe(2);
    expect(stillTakes({ wanted: 2, ready: 0, held: 2, status: 'writing' })).toBe(0);
    expect(stillTakes({ wanted: 5, ready: 3, held: 0, status: 'done' })).toBe(0);
  });

  it('offers questions, footballers or days, whichever the game has', () => {
    expect(offer('zone-match')).toMatchObject({ kind: 'questions', order: 'kick-off', words: true, markets: null });
    expect(offer('party-quiz')).toMatchObject({ kind: 'questions', order: 'quiz' });
    expect(offer('pistas')).toMatchObject({ kind: 'people', words: true });
    expect(offer('tenable')).toMatchObject({ kind: 'days', words: false, markets: [{ market: 'tr', left: 3 }] });
    expect(offer('grid-daily').markets).toEqual([{ market: 'ar', left: 23 }]);
  });

  it('offers only countries the game has something about', () => {
    expect(offer('shared-player').markets!.map((m) => m.market).sort()).toEqual(Object.keys(PLACES).filter((m) => PLACES[m]!.clubs.length).sort());
    expect(offer('football-race').markets).toContainEqual({ market: 'ge', left: null });
  });

  it('says why nothing can be asked in the others', () => {
    for (const game of ['name-chain', 'squad-spin', 'sky-shot', 'a-new-game']) {
      expect(offer(game)).toMatchObject({ kind: null, amounts: [] });
      expect(offer(game).says).toMatch(/\.$/);
    }
    expect(offer('tenable', false)).toMatchObject({ kind: null });
    expect(offer('pistas', false)).toMatchObject({ kind: null });
  });

  it('is done when there is enough, or when nothing more is tried', () => {
    const w = { amount: 5, state: 'open' as const };
    expect([wishStatus(w, 0, 0), wishStatus(w, 3, 1), wishStatus(w, 6, 5), wishStatus(w, 4, 3, true), wishStatus({ ...w, state: 'cancelled' }, 5, 5)]).toEqual(['planned', 'writing', 'done', 'done', 'cancelled']);
  });

  it('asks for a category when questions are for everybody, and never takes one only one country sees', () => {
    const c = (id: string, over: object = {}) => ({ id, name: `Krill ${id}`, home: null, only: false, questions: 5, fits: true, ...over });
    const all = [c('open'), c('moon', { home: 'moon' }), c('mars', { home: 'mars', only: true })];
    expect(categoryFor(all, null, 'quiz')).toMatchObject({ sorry: expect.stringContaining('Choose the category'), choices: [{ id: 'moon' }, { id: 'open' }] });
    expect(categoryFor(all, null, 'quiz', 'moon')).toEqual({ id: 'moon', name: 'Krill moon' });
    expect(categoryFor(all, null, 'quiz', 'mars')).toMatchObject({ sorry: expect.any(String) });
  });
});

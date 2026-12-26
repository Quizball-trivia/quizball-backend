import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { inventedPlaces, listsOf, text, universe } from './daily-makers.fixtures.js';

vi.mock('../../src/modules/harness/harness.days.places.js', async (real) => inventedPlaces(await real<typeof import('../../src/modules/harness/harness.days.places.js')>()));
const { countryOf } = await import('../../src/modules/harness/harness.days.places.js');
const { earlierDay, giveDays, PLACES } = await import('../../src/modules/harness/harness.wishes.days.js');
const { offerFor, wishStatus } = await import('../../src/modules/harness/harness.wishes.js');
const { wantOf } = await import('../../src/modules/harness/harness.days.js');
const { forPlace } = await import('../../src/modules/harness/harness.days.top10.js');
const { pairClubs, pairOptions, pickPairs } = await import('../../src/modules/harness/harness.days.pairs.js');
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
    expect(earlierDay(late, TODAY, stored, new Set())).toBe(days(3, 1)[0]);
    expect(earlierDay(late, TODAY, stored, new Set(days(4, 1)))).toBe(days(6, 1)[0]);
    expect(earlierDay(days(4, 1)[0]!, TODAY, stored, new Set(days(3, 1)))).toBeNull();
    expect(earlierDay(days(2, 1)[0]!, TODAY, stored, new Set())).toBeNull();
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

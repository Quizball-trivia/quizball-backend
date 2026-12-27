import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/harness/harness.days.places.js', async (original) => ({ ...(await original<object>()), countryOf: (key: string) => (key.startsWith('moon-') ? 'aq' : null) }));
const { localCategory, localOf } = await import('../../src/modules/harness/harness.country-local.js');
type Rows = Parameters<typeof localOf>[1];

// Invented countries, categories and boards.
const category = (id: string, more: Partial<Rows['categories'][number]> = {}): Rows['categories'][number] => ({ id, market: 'moon', name: `${id} clubs`, active: true, bank: 90, picture: true, names: true, ...more });
const kickOff = { categories: [{ id: 'zorb', name: { en: 'Zorb clubs' }, imageUrl: null, icon: null, questions: 61, accuracy: null }], filling: [{ id: 'krill', questions: 18, numbers: 12 }] };
const steered = (id: string, home: string | null, questions: number) => ({ id, name: `${id} clubs`, home, only: false, questions, worldCup: null });
const parts = { kickOff, takes: { 'kick-off': new Set(['zorb']), quiz: new Set(['zorb', 'krill']) }, quiz: { 'party-quiz': [steered('zorb', 'moon', 40), steered('far', 'mars', 90)], 'free-kicks': [steered('blop', 'moon', 12), steered('zorb', 'moon', 40)], 'daily-challenges': null } };
const none: Rows = { categories: [], boards: [], packs: [], grid: [], top: [], race: [], pairs: [] };
const moon = { code: 'moon', countries: ['AQ'] };
const place = { clubs: ['aq'], boards: 'moon', lists: ['league:moon'], nations: ['Moonland'] };

describe('what there is about one country', () => {
  it('says of each category where it is played and what it lacks', () => {
    expect(localCategory(category('zorb'), kickOff, parts.takes)).toMatchObject({ state: 'open', takes: { 'kick-off': true, quiz: true }, questions: 61, bank: 90, needs: { checked: true, questions: 0, numbers: 0, picture: false, names: false } });
    expect(localCategory(category('krill', { picture: false }), kickOff, parts.takes)).toMatchObject({ takes: { 'kick-off': false, quiz: true }, state: 'filling', questions: 18, needs: { checked: true, questions: 12, numbers: 0, picture: false, names: false } });
    expect(localCategory(category('blip'), kickOff, null)).toMatchObject({ state: 'bank', questions: 0, takes: null, needs: { checked: false, questions: 0, numbers: 12 } });
    // Not one has passed the checks of Kick Off yet, so this is the least it needs.
    expect(localCategory(category('blip', { bank: 23 }), kickOff, null).needs).toEqual({ checked: false, questions: 7, numbers: 12, picture: false, names: false });
    // Only number questions are in: it still waits for a picture and questions, not for numbers.
    expect(localCategory(category('grit', { active: false, bank: 0, picture: false }), { ...kickOff, filling: [{ id: 'grit', questions: 0, numbers: 12 }] }, null)).toMatchObject({ state: 'off', needs: { checked: false, questions: 30, numbers: 0, picture: true, names: false } });
    expect(localCategory(category('blop', { active: false, picture: false, names: false }), kickOff, null)).toMatchObject({ state: 'off', needs: { picture: true, names: true } });
  });

  it('puts the open categories first and leaves out those of another country', () => {
    const rows = { ...none, categories: [category('blop', { active: false }), category('blip'), category('far', { market: 'mars' }), category('krill'), category('zorb')] };
    expect(localOf(moon, rows, parts, '', place).categories!.map((c) => [c.id, c.state])).toEqual([['zorb', 'open'], ['krill', 'filling'], ['blip', 'bank'], ['blop', 'off']]);
  });

  it('counts boards, packs and the days of the daily games once each', () => {
    const rows: Rows = {
      ...none,
      boards: [{ theme: 'mars', n: 7 }, { theme: 'moon', n: 12 }],
      packs: [{ name: 'Moon men', countries: ['AQ', 'AX'], languages: true, footballers: 140 }, { name: 'Mars men', countries: ['AX'], languages: false, footballers: 90 }],
      grid: [{ day: '3020-01-01', theme: 'moon' }, { day: '3020-01-02', theme: 'mars' }],
      top: [{ day: '3020-01-01', topic: 'x', about: ['league:moon'] }, { day: '3020-01-02', topic: 'x', about: null }, { day: '3020-01-03', topic: 'x', about: ['league:mars'] }],
      race: [{ day: '3020-01-01', racers: ['Moonland', 'Marsland'] }, { day: '3020-01-04', racers: ['Marsland'] }],
      // Two pairs of one day are one day.
      pairs: [{ day: '3020-01-01', clubs: ['moon-town', 'krill-town', 'moon-city', 'zorb-city'] }, { day: '3020-01-02', clubs: ['krill-town', 'zorb-city'] }],
    };
    expect(localOf(moon, rows, parts, '3020-01-01', place)).toEqual({
      days: 30, countries: 1, teams: 1, categories: [], boards: 12, packs: [{ name: 'Moon men', footballers: 140, languages: true }],
      // What each quiz game can deal, by its own count; one that could not be read says so.
      quiz: { 'party-quiz': [{ id: 'zorb', name: 'zorb clubs', questions: 40 }], 'free-kicks': [{ id: 'zorb', name: 'zorb clubs', questions: 40 }, { id: 'blop', name: 'blop clubs', questions: 12 }], 'daily-challenges': null },
      ahead: { 'grid-daily': 1, tenable: 1, 'football-race': 1, 'shared-player': 1 } });
    // The thirtieth day counts, the one after it not yet; past midnight it does, from the same rows.
    const far = { ...none, grid: [{ day: '3020-01-31', theme: 'moon' }] };
    expect(['3020-01-01', '3020-01-02'].map((today) => localOf(moon, far, parts, today, place).ahead['grid-daily'])).toEqual([0, 1]);
    // An answer kept from yesterday: that day is over.
    expect(localOf(moon, rows, parts, '3020-01-02', place).ahead).toEqual({ 'grid-daily': 0, tenable: 0, 'football-race': 0, 'shared-player': 0 });
  });

  it('says that the categories could not be read, and keeps the rest', () => {
    expect(localOf(moon, { ...none, boards: [{ theme: 'moon', n: 12 }] }, { ...parts, kickOff: null }, '', place)).toMatchObject({ categories: null, boards: 12 });
  });

  it('has nothing for a country the makers cannot lean towards', () => {
    expect(localOf(moon, { ...none, grid: [{ day: '3020-01-01', theme: 'european' }], race: [{ day: '3020-01-01', racers: ['Marsland'] }], pairs: [{ day: '3020-01-01', clubs: ['krill-town'] }] }, parts))
      .toMatchObject({ teams: 0, categories: [], boards: 0, packs: [], ahead: { 'grid-daily': 0, tenable: 0, 'football-race': 0, 'shared-player': 0 } });
  });
});

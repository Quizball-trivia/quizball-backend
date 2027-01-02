import { describe, expect, it } from 'vitest';
import '../setup.js';


const { gameOfMode, mayCount, together } = await import('../../src/modules/harness/harness.country-count.js');
const { gameKey, gamesOf, rowsOf, whyNot } = await import('../../src/modules/harness/harness.countries.js');
const { categoryFor, orderView, partsOf, statusOf, takesOrder } = await import('../../src/modules/harness/harness.country-orders.js');
const { forPlayersIn, inSentence } = await import('../../src/modules/harness/harness.wishes.days.js');
const { drawnFrom } = await import('../../src/modules/harness/harness.market-mix.js');
const { countryDaysQuerySchema, createCountryOrderBodySchema, setCountryLevelsBodySchema } = await import('../../src/modules/harness/harness.schemas.js');

const none = { offered: 0, picked: 0, banned: 0, answered: 0, correct: 0, plays: 0 };

describe('counting a day', () => {
  it('knows the game of every kind of play', () => {
    expect(['room:zone_match', 'tic_tac_toe', 'ranked', 'party_quiz', 'duel:pistas', 'daily:clues', 'room:career_path', 'room:tenable', 'sky_shot', 'guess_the_goal', 'orshabatoba'].map(gameOfMode))
      .toEqual(['zone-match', 'football-grid', 'ranked', 'party-quiz', 'duels', 'daily-challenges', 'daily-challenges', 'tenable', 'sky-shot', 'guess-the-goal', 'orshabatoba']);
    expect(gameOfMode('room:not_a_game')).toBeNull();
  });

  it('counts a person once per category however many parts of the day they are in', () => {
    const one = { who: 'ann', market: 'moon', key: 'cup', plays: 1, picked: 1, answered: 3, correct: 2 };
    expect(together('quiz', [one, one, { ...one, who: 'bob' }, { ...one, market: 'mars' }])).toEqual([
      { market: 'moon', game: 'quiz', key: 'cup', people: 2, plays: 3, offered: 0, picked: 3, banned: 0, answered: 9, correct: 6 },
      { market: 'mars', game: 'quiz', key: 'cup', people: 1, plays: 1, offered: 0, picked: 1, banned: 0, answered: 3, correct: 2 },
    ]);
  });

  it('never runs in the evening unless there is nothing to show', () => {
    expect([0, 1, 9, 16, 17, 18, 23].map((h) => mayCount(h, false))).toEqual([false, true, true, true, false, false, false]);
    expect(mayCount(20, true)).toBe(true);
  });
});

describe('the page of one country', () => {
  const list = [
    { key: 'zone-match', name: 'Kick Off', group: 'match' as const, closed: false },
    { key: 'quiz', name: 'Old quiz', group: 'match' as const, closed: false },
    { key: 'auction', name: 'Auction', group: 'match' as const, closed: false },
    { key: 'tenable', name: 'Tenable', group: 'daily' as const, closed: false },
    { key: 'aproximado', name: 'Closest Wins', group: 'party' as const, closed: false },
  ];

  it('puts the three old quiz games on one line and says why a game cannot be steered', () => {
    const whole = {
      people: [{ market: 'moon', game: 'quiz', people: 4 }, { market: 'moon', game: 'auction', people: 2 }, { market: 'moon', game: '', people: 5 }],
      plays: [{ market: 'moon', game: 'ranked', plays: 5 }, { market: 'moon', game: 'party-quiz', plays: 1 }, { market: 'moon', game: 'auction', plays: 2 }, { market: 'mars', game: 'auction', plays: 8 }, { market: 'mars', game: 'tenable', plays: 4 }],
    };
    expect(gamesOf(whole, 'moon', list, (key) => (key === 'quiz' ? 3 : 0))).toEqual([
      { key: 'quiz', name: 'Old quiz', people: 4, plays: 6, share: 0.75, everyone: 0.3, steer: 'category', why: '', changed: 3 },
      { key: 'auction', name: 'Auction', people: 2, plays: 2, share: 0.25, everyone: 0.5, steer: null, why: 'A pack kept for a country is one of those that can come up when everybody at the table is from there or plays in its language', changed: 0 },
      { key: 'tenable', name: 'Tenable', people: 0, plays: 0, share: 0, everyone: 0.2, steer: null, why: 'Everyone gets the same puzzle that day', changed: 0 },
      { key: 'zone-match', name: 'Kick Off', people: 0, plays: 0, share: 0, everyone: 0, steer: 'category', why: '', changed: 0 },
    ]);
    expect(gamesOf({ people: [], plays: [] }, 'moon', list, () => 0).map((g) => [g.key, g.share])).toEqual([['zone-match', 0], ['quiz', 0]]);
  });

  it('gives every game that cannot be steered one plain reason', () => {
    expect(whyNot({ key: 'aproximado', group: 'party', closed: false })).toBe('Its content does not say which country it is about yet');
    expect(whyNot({ key: 'football-grid', group: 'match', closed: false })).toBe('Players choose the pack themselves');
    expect(whyNot({ key: 'trivia-mines', group: 'solo', closed: true })).toBe('This game is closed');
    expect(['kick-off', 'zone_match', 'ranked', 'party-quiz', 'free_kicks'].map(gameKey)).toEqual(['zone-match', 'zone-match', 'quiz', 'quiz', 'free-kicks']);
  });

  it('shows the plays, the level and the chance of each category, and nothing that is only for another country', () => {
    const category = (id: string, more = {}) => ({ id, name: id, home: null, only: false, questions: 9, worldCup: null, ...more });
    const at = new Date('2027-03-04T08:00:00Z');
    const rows = rowsOf('moon', [category('blip'), category('zorb', { home: 'moon' }), category('far', { home: 'mars', only: true })],
      [{ ...none, market: 'moon', key: 'zorb', people: 3, plays: 4, picked: 2 }, { ...none, market: 'mars', key: 'zorb', people: 1, plays: 6, answered: 7 }],
      [{ market: 'moon', scope: 'category', key: 'zorb', level: 'most', set_by: 'Tato', updated_at: at }, { market: 'mars', scope: 'category', key: 'blip', level: 'never', set_by: 'Tato', updated_at: at }],
      { zorb: 0.8 }, new Set(['zorb']));
    expect(rows.map((r) => r.key)).toEqual(['zorb', 'blip']);
    expect(rows[0]).toEqual({ key: 'zorb', name: 'zorb', home: 'moon', questions: 9, level: 'most', by: 'Tato', setAt: at.toISOString(), chance: 0.8, ...none, plays: 4, picked: 2, people: 3, everyone: { ...none, plays: 10, picked: 2, answered: 7 }, worldCup: null, orderable: true });
    expect(rows[1]).toMatchObject({ orderable: false, level: 'normal', by: null, setAt: null, chance: 0, plays: 0, everyone: none });
  });

  it('leaves out a category the game has no questions of', () => {
    const row = (id: string, types: Record<string, number>) => ({ id, name: id, market: null, market_only: false, is_active: true, featured: false, types });
    expect(drawnFrom([row('zorb', { mcq_single: 4 }), row('blip', { clue_chain: 9 })], (r) => r.types.mcq_single ?? 0)).toEqual([{ id: 'zorb', name: 'zorb', home: null, only: false, questions: 4, worldCup: null }]);
  });
});

describe('ordering questions for a country', () => {
  it('cuts an order into briefs of one difficulty and at most twenty', () => {
    expect(partsOf(20, 'easy')).toEqual([['easy', 20]]);
    expect(partsOf(40, 'hard')).toEqual([['hard', 20], ['hard', 20]]);
    expect(partsOf(25, 'medium')).toEqual([['medium', 20], ['medium', 5]]);
    expect(partsOf(40, 'mixed')).toEqual([['easy', 16], ['medium', 16], ['hard', 8]]);
    for (let n = 1; n <= 40; n += 1) expect(partsOf(n, 'mixed').reduce((sum, [, k]) => sum + k, 0)).toBe(n);
  });

  it('says how far an order is', () => {
    const o = { briefs: 3, open: 3, cancelled: 0, made: 0, moving: 0 };
    expect(statusOf(o)).toBe('planned');
    expect(statusOf({ ...o, open: 2, made: 4, moving: 1 })).toBe('writing');
    expect(statusOf({ ...o, open: 0, made: 9, moving: 1 })).toBe('writing');
    expect(statusOf({ ...o, open: 0, made: 9 })).toBe('done');
    expect(statusOf({ ...o, open: 0, cancelled: 3 })).toBe('cancelled');
    expect(orderView({ ...o, id: 'x', market: 'moon', game: 'quiz', topic: 'For players in Moonland: Zorb: the early years', category: null, wanted: 5, live: 3, out: 0, by: 'Tato', at: new Date(0), in_kick_off: 2, in_bank: 0, in_country: 0, in_hidden: 1, not_published: 0 }))
      .toMatchObject({ about: 'Zorb: the early years', category: 'A category that is gone', status: 'planned', live: 3, places: { kickOff: 2, bank: 0, country: 0, hidden: 1, off: 0 }, at: '1970-01-01T00:00:00.000Z' });
  });

  const c = (id: string, more = {}) => ({ id, name: `${id} club`, home: null, only: false, questions: 1, fits: true, ...more });
  const moon = { code: 'moon', name: 'Moonland' };
  it("takes the country's own category with the most questions that is in the game", () => {
    expect(categoryFor([c('zorb', { home: 'moon', questions: 5 }), c('krill', { home: 'moon', questions: 9 }), c('blip', { home: 'moon', questions: 99, fits: false }), c('cup', { questions: 500 })], moon, 'kick-off')).toEqual({ id: 'krill', name: 'krill club' });
  });
  it('takes exactly the categories the page offers for that country', () => {
    const all = [c('zorb', { home: 'moon', only: true }), c('blip'), c('far', { home: 'mars', only: true }), c('mars', { home: 'mars' }), c('krill', { fits: false })];
    for (const market of [moon, null]) for (const one of all) expect('id' in categoryFor(all, market, 'kick-off', one.id)).toBe(takesOrder(one, market?.code ?? null));
    expect(all.filter((x) => takesOrder(x, 'moon')).map((x) => x.id)).toEqual(['zorb', 'blip', 'mars']);
  });
  it('writes a group of countries as in a sentence', () => {
    expect(['Turkey', 'Nordic countries', 'Rest of Latin America', 'Arab countries', 'Germany and Austria', 'Netherlands and Belgium', 'Arabia Zorb'].map(inSentence))
      .toEqual(['Turkey', 'the Nordic countries', 'the rest of Latin America', 'the Arab countries', 'Germany and Austria', 'the Netherlands and Belgium', 'Arabia Zorb']);
    expect(forPlayersIn('Nordic countries', 'Zorb')).toBe('For players in the Nordic countries: Zorb');
  });
  it('never guesses: without a category of its own it says what can be chosen', () => {
    expect(categoryFor([c('zorb', { home: 'moon', fits: false }), c('cup', { questions: 5 }), c('far', { home: 'mars', only: true }), c('blip')], moon, 'kick-off'))
      .toEqual({ sorry: 'Moonland has no category of its own in Kick Off. You can choose: cup club, blip club.', choices: [{ id: 'cup', name: 'cup club' }, { id: 'blip', name: 'blip club' }] });
    expect(categoryFor(Array.from({ length: 14 }, (_, i) => c(`z${i}`)), moon, 'quiz')).toMatchObject({ sorry: expect.stringMatching(/ and 2 more\.$/) });
    expect(categoryFor([], moon, 'quiz')).toEqual({ sorry: 'Moonland has no category of its own in the quiz. There is no category to choose yet.', choices: [] });
  });
  it('accepts a chosen category only when its questions reach the game and the country', () => {
    const all = [c('cup'), c('zorb', { fits: false }), c('far', { home: 'mars', only: true })];
    expect(categoryFor(all, moon, 'kick-off', 'cup')).toEqual({ id: 'cup', name: 'cup club' });
    expect(categoryFor(all, moon, 'kick-off', 'zorb')).toMatchObject({ sorry: 'zorb club is not in Kick Off. You can choose: cup club.' });
    expect(categoryFor(all, moon, 'kick-off', 'far')).toMatchObject({ sorry: 'far club is only for players of another country. You can choose: cup club.' });
    expect(categoryFor(all, moon, 'kick-off', 'gone')).toMatchObject({ sorry: 'That category is not there any more. You can choose: cup club.' });
  });
});

describe('what the page may send', () => {
  it('takes 7 or 28 days and small orders only', () => {
    expect([countryDaysQuerySchema.parse({}), countryDaysQuerySchema.parse({ days: '7' })]).toEqual([{ days: 28 }, { days: 7 }]);
    expect(countryDaysQuerySchema.safeParse({ days: '90' }).success).toBe(false);
    const order = { about: 'The moon league', game: 'quiz', count: 40 };
    expect(createCountryOrderBodySchema.parse(order)).toEqual({ ...order, difficulty: 'mixed' });
    for (const bad of [{ ...order, count: 41 }, { ...order, game: 'auction' }, { ...order, about: 'x' }]) expect(createCountryOrderBodySchema.safeParse(bad).success).toBe(false);
    expect(setCountryLevelsBodySchema.safeParse({ keys: ['moon'], level: 'more' }).success).toBe(false);
  });
});

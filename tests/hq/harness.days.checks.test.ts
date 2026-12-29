import { describe, expect, it } from 'vitest';
import '../setup.js';
import { inventedPack } from '../draft/draft.fixture.js';

const { boardFaults, boardText, draftFaults, knownPeople, placesFilled, raceFaults, raceLeads } = await import('../../src/modules/harness/harness.days.checks.js');
const { tiredNations } = await import('../../src/modules/harness/harness.days.race.js');
const { dealDaily, swapWords } = await import('../../src/modules/codenames/codenames.words.js');
const { fitPenalty, FORMATIONS } = await import('../../src/modules/draft/draft.rules.js');
const { draftPackRecordProblems, universeOf } = await import('../../src/modules/draft/draft.universe.js');
type Board = NonNullable<ReturnType<typeof dealDaily>>;

const L = (en: string) => ({ en, es: en, ka: en, tr: en });
/** `wins`: how many of 20 kinds of number each of the four is best at. */
function race(racers: string[], wins: number[]) {
  const best = wins.flatMap((n, i) => Array<number>(n).fill(i));
  return { racers, data: {
    release: 'r1', tournament: { id: 'WC', label: L('Moon Cup') }, nations: racers.map((id, tier) => ({ id, code: id, flag: 'xx', name: L(id), tier })),
    stats: best.map((winner, s) => ({ id: `s${s}`, scope: 'all', metric: `m${s}`, source: 't', values: Object.fromEntries(racers.map((r, i) => [r, i === winner ? 50 : i])) })),
    metrics: best.map((_, s) => ({ id: `m${s}`, family: `f${s}`, dir: 'high', label: L(`Kind ${s}`) })), scopes: [], families: [],
  } } as never;
}

describe('What code says of a Horserace day', () => {
  const fair = race(['Brazil', 'Moon', 'Mars', 'Venus'], [6, 5, 5, 6]);
  it('passes an even race with a team fans follow, and names each fault of another', () => {
    expect(raceLeads(fair)).toEqual([6, 5, 5, 6]);
    expect(raceFaults('2027-03-05', fair, [], undefined)).toEqual([]);
    expect(raceFaults('2027-03-05', race(['Pluto', 'Moon', 'Mars', 'Venus'], [6, 5, 5, 6]), [], undefined)).toEqual(['None of the four is a team many fans follow']);
    expect(raceFaults('2027-03-05', race(['Brazil', 'Moon', 'Mars', 'Venus'], [9, 9, 9, 0]), [], undefined)).toEqual(['Venus cannot reach the finish']);
    expect(raceFaults('2027-03-05', race(['Brazil', 'Moon', 'Mars', 'Venus'], [20, 5, 5, 5]), [], undefined)).toEqual(['One team is far ahead of the others']);
  });
  it('lets no nation race more than twice in seven days', () => {
    const raced = ['2027-02-26', '2027-02-27', '2027-03-04', '2027-03-06'].map((day) => ({ day, racers: ['Moon'] }));
    expect([...tiredNations('2027-03-05', raced)]).toEqual(['Moon']);
    expect(raceFaults('2027-03-05', fair, raced, undefined)).toEqual(['Moon: more than 2 races in 7 days']);
    expect(raceFaults('2027-03-07', fair, raced.slice(0, 3), undefined)).toEqual([]);
  });
  it('holds the numbers and the names against our records', () => {
    const data = (fair as { data: { stats: Array<{ id: string; values: Record<string, number> }>; nations: unknown[] } }).data;
    const records = { ...data, stats: data.stats.map((s, i) => (i === 3 ? { ...s, values: { ...s.values, Mars: 99 } } : s)) } as never;
    expect(raceFaults('2027-03-05', fair, [], data as never)).toEqual([]);
    expect(raceFaults('2027-03-05', fair, [], records)).toEqual(['1 of 22 numbers are not those of our records']);
  });
});

describe('What code says of a Football Draft day', () => {
  const pack = inventedPack();
  const u = universeOf(pack);
  const setup = { release: 'r1', leagueId: 'sol', era: 'all', formation: '4-3-3', seed: 'a'.repeat(32) } as never;
  const everybody = new Set(pack.clubs.flatMap((c) => c.players.map((p) => p[8])));
  it('plays it through: known footballers in every line, and no older release', () => {
    expect(draftFaults(u, setup, { release: 'r1', known: everybody as never })).toEqual([]);
    const nobody = draftFaults(u, setup, { release: 'r1', known: new Set() });
    expect(nobody).toContain('classic: too few known footballers for GK, DEF, MID, FWD');
    expect(nobody).toContain('classic: only 0 of 11 places can go to a footballer fans know');
    expect(draftFaults(u, setup, { release: 'r2', known: everybody as never })).toEqual(['Its squads are of an older release (r1)']);
    expect(draftFaults(u, setup, { release: 'r1', known: everybody as never, before: setup })).toContain('The same league and years as the day before');
    expect(draftFaults(u, setup, { release: 'r1', known: everybody as never, lastSame: setup })).toContain('classic: 11 of 11 squads are those of the last day with this league');
  });
  describe('counts the places that can be filled at once', () => {
    const slots = FORMATIONS['4-3-3'];
    const squad = (...men: Array<[person: string, pos: string]>) => ({ players: men.map(([personId, pos], i) => ({ id: `${personId}-${i}`, personId, pos })) }) as never;
    it('with a footballer of several squads in the one that needs him', () => {
      const deal = [squad(['moon', 'GK']), squad(['moon', 'GK'], ['mars', 'DEF'], ['io', 'FWD']), squad(['mars', 'DEF'])];
      expect(placesFilled(deal, slots)).toBe(3);
      expect(placesFilled(deal, slots, (person) => person !== 'io')).toBe(2);
    });
    it('as many as trying everything finds, and at once also with eleven squads that share nearly everybody', () => {
      const line = (n: number) => ['GK', 'DEF', 'MID', 'FWD'][n % 4]!;
      const pick = (n: number) => Math.floor(random() * n);
      const every = (deal: Array<{ players: Array<{ personId: string }> }>, i = 0, taken: number[] = [], signed: string[] = []): number => (i === deal.length ? taken.length : Math.max(every(deal, i + 1, taken, signed),
        ...deal[i]!.players.flatMap((p) => (signed.includes(p.personId) ? [] : slots.flatMap((s, n) => (taken.includes(n) || fitPenalty(p as never, s) === null ? [] : [every(deal, i + 1, [...taken, n], [...signed, p.personId])]))))));
      const drawn = (squads: number, men: number, people: number) => Array.from({ length: squads }, () => squad(...Array.from({ length: men }, (): [string, string] => { const n = pick(people); return [`p${n}`, line(n)]; })));
      for (let i = 0; i < 60; i += 1) { const deal = drawn(4, 2, 5); expect(placesFilled(deal, slots)).toBe(every(deal as never)); }
      const from = performance.now();
      for (let i = 0; i < 200; i += 1) placesFilled(drawn(11, 3, 14), slots);
      expect(performance.now() - from).toBeLessThan(10_000);
    }, 30_000);
  });
  it('knows legends', () => expect(knownPeople(pack).has('person-0-11')).toBe(true));
  it('knows a footballer of three strong seasons, where two clubs in one season are one', () => {
    const club = pack.clubs[0]!;
    const row = (clubId: string, year: number) => ({ ...club, clubId, year, finish: 1, players: [['Invented Star', 'FWD', null, 14, 30, 15, 0, 1, 'star', 0, 'CF', 0]] }) as never;
    const known = (...clubs: never[]) => knownPeople({ ...pack, clubs }).has('star');
    expect(known(row('sol-0', 2001), row('sol-1', 2001), row('sol-0', 2002))).toBe(false);
    expect(known(row('sol-0', 2001), row('sol-1', 2002), row('sol-0', 2003))).toBe(true);
  });
  it('holds dealt squads, finishes and player season stats against football records', () => {
    const records = new Map(pack.clubs.map((c) => [
      `${c.clubId}-${c.year}`,
      {
        league: c.league,
        clubId: c.clubId,
        year: c.year,
        finish: c.finish,
        players: new Map(c.players.map((p) => [p[8], { name: p[0], apps: p[3], goals: p[4], assists: p[5], cleanSheets: p[6] }])),
      },
    ]));
    expect(draftPackRecordProblems(pack, records)).toEqual([]);
    expect(draftFaults(u, setup, { release: 'r1', known: everybody as never, records })).toEqual([]);

    const sample = pack.clubs[0]!;
    const key = `${sample.clubId}-${sample.year}`;
    const firstPlayerId = sample.players[0]![8];

    // Wrong league finish
    const wrongFinish = new Map(records);
    wrongFinish.set(key, { ...records.get(key)!, finish: sample.finish + 1 });
    expect(draftPackRecordProblems(pack, wrongFinish)).toEqual([`${key}: claims finish ${sample.finish}, records say ${sample.finish + 1}`]);

    // Player who was not in that club-season
    const missingMember = new Map(records);
    const trimmed = new Map(records.get(key)!.players);
    trimmed.delete(firstPlayerId);
    missingMember.set(key, { ...records.get(key)!, players: trimmed });
    expect(draftPackRecordProblems(pack, missingMember)).toEqual([`${key}: ${firstPlayerId} is not in that club-season record`]);

    // Tampered player season stats (apps, goals, assists, cleanSheets) — caught in both pack check and draftFaults
    const tampered = new Map(records);
    const alteredPlayers = new Map(records.get(key)!.players);
    const orig = alteredPlayers.get(firstPlayerId)!;
    alteredPlayers.set(firstPlayerId, { ...orig, apps: orig.apps + 3, goals: orig.goals + 1 });
    tampered.set(key, { ...records.get(key)!, players: alteredPlayers });
    expect(draftPackRecordProblems(pack, tampered)).toEqual([
      `${key}: ${firstPlayerId} apps ${orig.apps} ≠ ${orig.apps + 3}, goals ${orig.goals} ≠ ${orig.goals + 1}`,
    ]);
    // Tampering every dealt club-season's first player triggers draftFaults on the dealt day
    const badDealRecords = new Map(records);
    for (const [k, rec] of badDealRecords) {
      const ps = new Map(rec.players);
      const [pid, pr] = [...ps.entries()][0]!;
      ps.set(pid, { ...pr, goals: pr.goals + 5 });
      badDealRecords.set(k, { ...rec, players: ps });
    }
    expect(draftFaults(u, setup, { release: 'r1', known: everybody as never, records: badDealRecords }).some((m) => m.includes('goals'))).toBe(true);
  });
});

const deckOf = (lang: string, word = (i: number) => `Zor${i}x`) => Array.from({ length: 160 }, (_, i) => ({ id: `${lang}-${i}`, lang, word: word(i), football: `pitch ${i}`, other: `home ${i}`, clues: [`Quib${Math.floor(i / 4)}k`, `Vlem${i % 40}k`] })) as never;
let seed = 7;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

describe('What code says of a Codenames board, and how words leave it', () => {
  const deck = deckOf('en');
  const board = dealDaily(deck, random) as Board;
  it('wants a board of its own words in every language', () => {
    const el = dealDaily(deckOf('el', (i) => `Ζορ${'αβγδεζηθικ'[i % 10]}${'αβγδεζηθικλμνξοπ'[Math.floor(i / 10)]}`), random) as Board;
    const boards = { en: board, el, ka: board, tr: board } as never;
    expect(boardFaults('en', boards)).toEqual([]);
    expect(boardFaults('el', boards)).toEqual([]);
    expect(boardFaults('ka', boards)).toEqual(['The words are not in its language']);
    expect(boardFaults('tr', boards)).toEqual(['The words are not in its language']);
    expect(boardFaults('es', boards)).toEqual(['There is no board, so its players get the English one']);
  });
  it('shows the judge the clues with their words, and who the others belong to', () => {
    const text = boardText('en', board as never);
    expect(text.startsWith('English. Clues with the player\'s words: ')).toBe(true);
    expect(text).toContain(`Forbidden: ${board.cards.find((c) => c.kind === 'owngoal')!.word}.`);
  });
  it('changes only the words named: another word of the same clue for the player\'s, one no clue fits for the rest', () => {
    const clue = board.clues[0]!;
    const own = board.cards.find((c) => c.id === clue.cards[0]!.id)!;
    const trap = board.cards.find((c) => c.kind === 'owngoal')!;
    const next = swapWords(deck, board, [own.word.toLowerCase(), trap.word], random)!;
    const gone = new Set([own.id, trap.id]);
    expect(next.cards.map((c) => c.kind)).toEqual(board.cards.map((c) => c.kind));
    expect(next.cards.filter((c) => !gone.has(c.id))).toHaveLength(25);
    expect(next.cards.filter((c, i) => c.id !== board.cards[i]!.id)).toHaveLength(2);
    expect(next.clues.map((c) => [c.word, c.count])).toEqual(board.clues.map((c) => [c.word, c.count]));
    const fits = (id: string) => (deck as unknown as Array<{ id: string; clues: string[] }>).find((w) => w.id === id)!.clues;
    for (const c of next.clues) for (const { id } of c.cards) expect(fits(id)).toContain(c.word);
    for (const c of next.cards.filter((x) => x.kind !== 'mine')) expect(fits(c.id).some((x) => next.clues.some((k) => k.word === x))).toBe(false);
    expect(boardFaults('en', { en: next } as never)).toEqual([]);
  });
  it('makes no such board from a word that is not there, or without a word to put in', () => {
    expect(swapWords(deck, board, [], random)).toBeNull();
    expect(swapWords(deck, board, ['Nowhere'], random)).toBeNull();
    const only = (deck as unknown as Array<{ id: string }>).filter((w) => board.cards.some((c) => c.id === w.id));
    expect(swapWords(only as never, board, [board.cards[0]!.word], random)).toBeNull();
  });
});

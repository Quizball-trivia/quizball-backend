import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const club = (key: string) => ({ key, kind: 'club', en: `Club ${key}` });
const man = (id: string, tm: number, name: string, clubs: string[]) => ({ id, tm_id: tm, name: { en: name }, aliases: [name], normalized_aliases: [name.toLowerCase()], clubs: clubs.map(club), managers: [], image_url: null });
const rows = vi.hoisted(() => ({ players: [] as unknown[], puzzle: null as unknown }));
const record = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/daily-challenges/daily-challenges.repo.js', () => ({ dailyChallengesRepo: { listAllPassChainPlayers: async () => rows.players, getQuestionPayload: async () => rows.puzzle } }));
const map = vi.hoisted(() => ({ records: [] as string[][], late: null as null | (() => unknown) }));
vi.mock('../../src/modules/footballers/footballers.same-man.js', async (original) => ({ ...(await original<object>()), recordsOfOneMan: async (_what: string, loadAgain: () => unknown) => { map.late = loadAgain; return map.records; } }));
vi.mock('../../src/modules/content-gaps/content-gaps.recorder.js', async (original) => ({ ...(await original<object>()), contentGaps: { record } }));
const { installFootballerNames } = await import('../../src/modules/footballers/footballers.names.js');
const { dailyChallengesService, passChainNow } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

// Invented footballers and clubs.
rows.puzzle = { type: 'pass_chain', payload: { type: 'pass_chain', start_tm_id: 1, target_tm_id: 2, par: 2, solution: [{ tm_id: 3, via: { en: 'Club x' } }] } };
rows.players = [man('a', 1, 'Aro Bent', ['x']), man('b', 2, 'Cid Dorn', ['y']), man('c', 3, 'Eli Farr', ['x', 'y']), man('d', 4, 'Gus Holt', ['z'])];
const judge = (text: string, fromPlayerId = 'a', chain?: string[]) => dailyChallengesService.judgePassChainLink({ puzzleId: 'p1', fromPlayerId, targetPlayerId: 'b', chain, text });

describe('what Pass Chain writes down for the people who repair its data', () => {
  beforeEach(() => record.mockClear());

  it('notes a footballer who is known but shares nothing, with who he is and the end of the chain', async () => {
    expect((await judge('Gus Holt')).status).toBe('noLink');
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ game: 'pass_chain', verdict: 'miss', boardKey: 'p1#a', text: 'Gus Holt', resolvedId: 'd' }));
    await judge('Gus Holt');
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('notes a right answer on the puzzle itself, also when the same name was refused at another end', async () => {
    expect((await judge('Eli Farr', 'd')).status).toBe('noLink');
    expect((await judge('Eli Farr')).status).toBe('linked');
    await vi.waitFor(() => expect(record.mock.calls.map(([o]) => [o.verdict, o.boardKey])).toEqual([['miss', 'p1#d'], ['accepted', 'p1']]));
  });

  it('notes nothing for the chain’s own end, the target tried too early or somebody already in the chain', async () => {
    expect((await judge('Aro Bent')).status).toBe('noLink');
    expect((await judge('Cid Dorn')).status).toBe('noLink');
    expect((await judge('Gus Holt', 'a', ['d', 'a'])).status).toBe('noLink');
    expect(record).not.toHaveBeenCalled();
  });

  it('does the same on the route that asks for the puzzle by its id', async () => {
    const answer = await dailyChallengesService.linkPassChain('u1', { puzzleId: 'p2', fromPlayerId: 'a', text: 'Gus Holt' });
    expect(answer.status).toBe('noLink');
    await vi.waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'miss', boardKey: 'p2#a', resolvedId: 'd' })));
  });
});

describe('a footballer the pool holds twice', () => {
  const { players } = rows;
  // The universe is held for ten minutes, twice as long inside an attempt: each case starts after that.
  let now = Date.now();
  beforeEach(() => { vi.useFakeTimers({ now: (now += 21 * 60_000), toFake: ['Date'] }); map.records = [['a', 'a2'], ['b', 'b2']]; rows.players = [...players, man('a2', 5, 'Aro Bentil', ['x', 'y']), man('b2', 6, 'Cid Dornan', ['x']), man('e', 7, 'Ivo Marn', ['y'])]; });
  afterEach(() => { vi.useRealTimers(); rows.players = players; });

  it('is never linked to himself, also before the shared names have loaded', async () => {
    expect(await judge('Aro Bentil')).toMatchObject({ status: 'noLink', player: { id: 'a' } });
    expect((await judge('Eli Farr')).status).toBe('linked');
    map.records = [];
    vi.setSystemTime(now += 21 * 60_000);
    expect(await judge('Aro Bentil')).toMatchObject({ status: 'linked', player: { id: 'a2' } });
  });

  it('is judged by the pool warmed before the attempt was locked, also when that expired in between', async () => {
    await dailyChallengesService.warmPassChainUniverse();
    rows.players = [];
    vi.setSystemTime(now += 10 * 60_000 + 1_000);
    expect((await judge('Eli Farr')).status).toBe('linked');
    // The next one is read behind the answers.
    await dailyChallengesService.warmPassChainUniverse();
    await vi.waitFor(() => expect(judge('Eli Farr')).rejects.toThrow('Puzzle not found'));
  });

  it('is read under both ids by a name only the release gives one of them, whichever release a server holds', async () => {
    installFootballerNames({ holders: (text: string) => (text === 'Dorn Varel' ? ['b2'] : []), player: () => undefined } as unknown as Parameters<typeof installFootballerNames>[0]);
    try {
      // Only 'b' shares a club with this end of the chain.
      expect(await judge('Dorn Varel', 'e')).toMatchObject({ status: 'linked', player: { id: 'b' } });
    } finally {
      installFootballerNames(null);
    }
  });

  it('links by either of his records, whichever a name of the pool stands on', async () => {
    rows.players = [...players, man('a2', 5, 'Aro Bentil', ['z']), man('b2', 6, 'Cid Dornan', ['x']), man('e', 7, 'Ivo Marn', ['z'])];
    vi.setSystemTime(now += 21 * 60_000);
    // Only 'a2' shares a club with this end of the chain; the name typed is the other record's.
    expect(await judge('Aro Bent', 'e')).toMatchObject({ status: 'linked', player: { id: 'a' }, viaClub: 'Club z' });
    expect((await judge('Cid Dorn', 'e')).status).toBe('noLink');
  });

  it('ends the chain when one record has the club he comes by and the other the club of the target', async () => {
    map.records = [['c', 'c2']];
    rows.players = [...players.filter((row) => (row as { id: string }).id !== 'c'), man('c', 3, 'Eli Farr', ['x']), man('c2', 8, 'Farr Elio', ['y'])];
    vi.setSystemTime(now += 21 * 60_000);
    for (const text of ['Eli Farr', 'Farr Elio']) expect(await judge(text), text).toMatchObject({ status: 'linked', reachesTarget: true, viaClub: 'Club x', targetClub: 'Club y' });
    // The next man may be linked by the record that was not named.
    expect(await judge('Cid Dorn', 'c')).toMatchObject({ status: 'linked', viaClub: 'Club y' });
  });

  it('reads a name he shares with an outsider the same on servers with different releases', async () => {
    const shown: Record<string, object> = { b: { pid: 'b', name: 'Cid Dorn', fame: 40 }, b2: { pid: 'b2', name: 'Dorn Varel', fame: 40 }, out: { pid: 'out', name: 'Dorn Varel', fame: 40 } };
    const answers = [];
    for (const joined of [false, true]) {
      installFootballerNames({ holders: (text: string) => (text === 'Dorn Varel' ? ['b2', 'out'] : []), player: (id: string) => shown[id] && { ...shown[id], ...(joined && id !== 'out' ? { records: ['b', 'b2'] } : {}) } } as unknown as Parameters<typeof installFootballerNames>[0]);
      answers.push(await judge('Dorn Varel', 'e'));
    }
    installFootballerNames(null);
    expect(answers[0]).toEqual(answers[1]);
  });

  it('is the target under either id', async () => {
    expect(await judge('Cid Dornan')).toMatchObject({ status: 'linked', reachesTarget: true, player: { id: 'b' }, targetClub: 'Club x' });
  });

  it('is the used link when his other id already stands in the chain', async () => {
    expect(await judge('Aro Bentil', 'c', ['a', 'c'])).toMatchObject({ status: 'linked', player: { id: 'a' } });
  });

  it('is read as two footballers while it cannot be read who is held twice, and as one from the answer after that', async () => {
    const { records } = map;
    map.records = [];
    expect(await judge('Aro Bentil')).toMatchObject({ status: 'linked', player: { id: 'a2' } });
    map.records = records;
    await map.late!();
    expect(await judge('Aro Bentil')).toMatchObject({ status: 'noLink', player: { id: 'a' } });
    // A chain that holds both of his ids from before reads on.
    expect((await judge('Eli Farr', 'a', ['a', 'a2'])).status).toBe('linked');
  });

  it('is one answer to a surname, also while the shared names load', async () => {
    map.records = [['k1', 'k2']];
    rows.players = [...players, man('k1', 8, 'Jun Kim', ['x']), man('k2', 9, 'Jin Kim', ['y'])];
    installFootballerNames({ holders: () => [], pending: () => true } as unknown as Parameters<typeof installFootballerNames>[0]);
    try {
      expect(await judge('Kim')).toMatchObject({ status: 'linked', player: { name: expect.stringContaining('Kim') } });
      // Two men of that name stay two.
      map.records = [];
      rows.players = [...players, man('k1', 8, 'Jun Kim', ['x']), man('k2', 9, 'Jin Kim', ['x'])];
      vi.setSystemTime(now += 21 * 60_000);
      expect((await judge('Kim')).status).not.toBe('linked');
    } finally {
      installFootballerNames(null);
    }
  });
});

describe('the pool, read again every ten minutes', () => {
  const { players } = rows;
  let now = Date.now() + 24 * 60 * 60_000;
  beforeEach(() => { map.records = []; vi.useFakeTimers({ now: (now += 60 * 60_000), toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); rows.players = players; });

  it('is read behind the answers while the held one is still good, and waited for when it is too old', async () => {
    await dailyChallengesService.warmPassChainUniverse();
    rows.players = [...players, man('n', 9, 'Nemo Vult', ['x', 'y'])];
    vi.setSystemTime(now += 11 * 60_000);
    await dailyChallengesService.warmPassChainUniverse();
    expect((await judge('Nemo Vult')).status).toBe('unknown');
    await vi.waitFor(async () => expect((await judge('Nemo Vult')).status).toBe('linked'));
    rows.players = players;
    vi.setSystemTime(now += 21 * 60_000);
    await dailyChallengesService.warmPassChainUniverse();
    expect((await judge('Nemo Vult')).status).toBe('unknown');
  });

  it('is a minute old at most for the check of a new puzzle, also while players still get the held one', async () => {
    await dailyChallengesService.warmPassChainUniverse();
    rows.players = players.map((row) => ((row as { id: string }).id === 'c' ? man('c', 3, 'Eli Farr', ['x', 'y', 'w']) : row));
    vi.setSystemTime(now += 61_000);
    const { men } = await passChainNow({ start_tm_id: 1, target_tm_id: 2, solution: [{ tm_id: 3 }] });
    expect(men.find((m) => m.tm_id === 3)!.clubs).toHaveLength(3);
  });

  it('is waited for by a puzzle whose players the held one lacks', async () => {
    await dailyChallengesService.warmPassChainUniverse();
    rows.players = [...players, man('new', 9, 'Nemo Vult', ['x'])];
    await expect(judge('Eli Farr', 'new')).rejects.toThrow('Puzzle not found');
    vi.setSystemTime(now += 11 * 60_000);
    await dailyChallengesService.warmPassChainUniverse();
    expect((await judge('Eli Farr', 'new')).status).toBe('linked');
  });
});

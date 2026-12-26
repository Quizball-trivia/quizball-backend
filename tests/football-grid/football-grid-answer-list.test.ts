import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Invented footballers only: this repository is public.
type Person = { spellings: Array<[text: string, locale?: 'en' | 'ka', policy?: 'exact' | 'fuzzy']>; names: string[] };
type List = Map<string, Person>;
const lists = new Map<string, List>();
const within = (part: { from: string; to: string }, playerId: string) => playerId >= part.from && playerId <= part.to;

vi.mock('../../src/modules/football-grid/football-grid-eligibility.repo.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  footballGridEligibilityRepo: {
    // Ids differ from list to list, and rows come in no order.
    getAliasesPart: vi.fn(async (versionId: string, part: { from: string; to: string }) => shuffled([...lists.get(versionId)!].filter(([playerId]) => within(part, playerId))
      .flatMap(([playerId, person]) => person.spellings.map(([text, locale = 'en', acceptancePolicy = 'exact'], i) => ({
        id: `${versionId}:${playerId}:${i}`, playerId, alias: text, normalizedAlias: text.toLowerCase(), locale, acceptancePolicy,
      }))))),
    getNamesakesPart: vi.fn(async (versionId: string, part: { from: string; to: string }) => shuffled([...lists.get(versionId)!].filter(([playerId]) => within(part, playerId))
      .flatMap(([playerId, person]) => person.names.map((normalized) => ({ playerId, normalized }))))),
  },
}));

const { loadFootballGridAnswerListNames } = await import('../../src/modules/football-grid/football-grid-answer-list.js');
const { FOOTBALL_GRID_LIST_PARTS } = await import('../../src/modules/football-grid/football-grid-eligibility.repo.js');
const { footballGridMatchKey, footballGridNameUniverse } = await import('../../src/modules/football-grid/football-grid.answer-resolver.js');

let seed = 7;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (n: number) => Math.floor(random() * n);
function shuffled<T>(rows: T[]): T[] {
  for (let i = rows.length - 1; i > 0; i -= 1) { const j = pick(i + 1); [rows[i], rows[j]] = [rows[j], rows[i]]; }
  return rows;
}
const id = (n: number) => `${((n * 37) % 256).toString(16).padStart(2, '0')}abcdef-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** Few syllables, so that many footballers share a name; '-' alone is a name nobody can type. */
const word = () => ['var', 'lin', 'mø', 'tor', 'bek'][pick(5)] + ['a', 'os', 'ine', "'u"][pick(4)] + ['', 'x', 'ks'][pick(3)];
const person = (): Person => ({
  spellings: Array.from({ length: 1 + pick(4) }, () => [word(), pick(4) === 0 ? 'ka' : 'en', pick(3) === 0 ? 'fuzzy' : 'exact'] as [string, 'en' | 'ka', 'exact' | 'fuzzy']),
  names: pick(5) === 0 ? [] : [...new Set(Array.from({ length: 1 + pick(3) }, () => (pick(8) === 0 ? '-' : word())))],
});

type Names = Awaited<ReturnType<typeof loadFootballGridAnswerListNames>>;
const seen = (rows: readonly { playerId: string; raw: string }[] | undefined) => (rows ?? []).map((row) => `${row.playerId} ${row.raw}`).sort().join();
/** Everything a verdict can ask of two readings of one list. */
function expectSame(actual: Names, expected: Names, keys: Iterable<string>): void {
  const [a, b] = [footballGridNameUniverse([actual.aliasesByPlayer]), footballGridNameUniverse([expected.aliasesByPlayer])];
  const wrong = [...keys].filter((key) => seen(a.holders(key)) !== seen(b.holders(key)) || seen(actual.namesakes.get(key)) !== seen(expected.namesakes.get(key)));
  const plain = (names: Names, playerId: string) => names.aliasesByPlayer.get(playerId)?.map((row) => [row.alias, row.normalizedAlias, row.locale, row.acceptancePolicy].join('|')).sort().join();
  const wrongMen = [...expected.aliasesByPlayer.keys()].filter((playerId) => plain(actual, playerId) !== plain(expected, playerId));
  expect([wrong, wrongMen, actual.aliasesByPlayer.size]).toEqual([[], [], expected.aliasesByPlayer.size]);
}
const keysOf = (...versions: List[]) => new Set(versions.flatMap((list) => [...list.values()].flatMap((one) => [...one.spellings.map(([text]) => text.toLowerCase()), ...one.names])).map(footballGridMatchKey));

afterEach(() => lists.clear());

describe('the names of an answer list', () => {
  it('are read in ranges that hold every footballer id once', () => {
    expect(FOOTBALL_GRID_LIST_PARTS[0].from).toBe('00000000-0000-0000-0000-000000000000');
    expect(FOOTBALL_GRID_LIST_PARTS.at(-1)!.to).toBe('ffffffff-ffff-ffff-ffff-ffffffffffff');
    FOOTBALL_GRID_LIST_PARTS.slice(1).forEach((part, i) => {
      expect(BigInt(`0x${part.from.replaceAll('-', '')}`) - BigInt(`0x${FOOTBALL_GRID_LIST_PARTS[i].to.replaceAll('-', '')}`)).toBe(1n);
    });
  });

  it('read over another list are the ones read alone, whatever changed', async () => {
    const first: List = new Map(Array.from({ length: 200 }, (_, n) => [id(n), person()]));
    lists.set('v0', first);
    const all: List[] = [first];
    let base = await loadFootballGridAnswerListNames('v0', []);
    let wholes = 0;
    for (let v = 1; v <= 40; v += 1) {
      const list: List = new Map(all.at(-1));
      // Mostly a few footballers; now and then half of them, or none.
      const changes = v % 13 === 0 ? 100 : v % 7 === 0 ? 0 : 1 + pick(6);
      for (let i = 0; i < changes; i += 1) {
        const n = pick(215);
        const known = list.get(id(n));
        const what = pick(5);
        if (!known || what === 0) list.set(id(n), person());                                             // joined, or all new
        else if (what === 1) list.delete(id(n));                                                         // left
        else if (what === 2) list.set(id(n), { ...known, spellings: known.spellings.slice(1) });         // lost a spelling
        else if (what === 3) list.set(id(n), { ...known, names: person().names });                       // another name
        else list.set(id(n), all[pick(all.length)].get(id(n)) ?? known);                                 // back as he once was
      }
      lists.set(`v${v}`, list);
      all.push(list);
      const over = await loadFootballGridAnswerListNames(`v${v}`, [base.shared]);
      const alone = await loadFootballGridAnswerListNames(`v${v}`, []);
      expectSame(over, alone, keysOf(...all));
      if (over.shared !== base.shared) wholes += 1;
      base = over;
    }
    // Shared most of the time, whole again after a big change.
    expect(wholes).toBeGreaterThan(2);
    expect(wholes).toBeLessThan(30);
  }, 20_000);

  it('a list that is the same shares everything', async () => {
    const list: List = new Map(Array.from({ length: 50 }, (_, n) => [id(n), person()]));
    lists.set('v0', list).set('v1', list);
    const base = await loadFootballGridAnswerListNames('v0', []);
    const next = await loadFootballGridAnswerListNames('v1', [base.shared]);
    expect(next.changed).toBe(0);
    expect(next.shared).toBe(base.shared);
    expect(next.namesakes).toBe(base.namesakes);
    for (const [playerId, spellings] of base.aliasesByPlayer) expect(next.aliasesByPlayer.get(playerId)).toBe(spellings);
  });

  it('shares with the closest of the lists in memory', async () => {
    const old: List = new Map(Array.from({ length: 300 }, (_, n) => [id(n), person()]));
    const other: List = new Map(Array.from({ length: 300 }, (_, n) => [id(n), { spellings: [[`other${n}`]], names: [`other${n}`] }]));
    lists.set('other', other).set('old', old).set('older', new Map([...old].slice(3)));
    const bases = [(await loadFootballGridAnswerListNames('other', [])).shared, (await loadFootballGridAnswerListNames('old', [])).shared];
    expect((await loadFootballGridAnswerListNames('older', bases)).shared).toBe(bases[1]);
  });

  it('a name nobody can type hides no change', async () => {
    const others: Array<[string, Person]> = Array.from({ length: 30 }, (_, n) => [id(n + 1), { spellings: [[`other${n}`]], names: [`other${n}`] }]);
    lists.set('v0', new Map([...others, [id(0), { spellings: [['varlin']], names: ['varlin', 'torosx'] }]]));
    lists.set('v1', new Map([...others, [id(0), { spellings: [['varlin']], names: ['varlin', '-'] }]]));
    const base = await loadFootballGridAnswerListNames('v0', []);
    const next = await loadFootballGridAnswerListNames('v1', [base.shared]);
    expect(base.namesakes.get(footballGridMatchKey('torosx'))).toHaveLength(1);
    expect(next.namesakes.get(footballGridMatchKey('torosx'))).toBeUndefined();
    expect(next.namesakes.get(footballGridMatchKey('varlin'))).toHaveLength(1);
  });

  it('lets other requests run while a list is read', async () => {
    // All in one range: between two ranges the database is waited for anyway.
    lists.set('v0', new Map(Array.from({ length: 20_000 }, (_, n) => [id(n * 256), { spellings: [[`varlin${n}`], [`mørt${n}`]], names: [`varlin${n}`] }])));
    let turns = 0;
    let running = true;
    const count = () => { turns += 1; if (running) setImmediate(count); };
    setImmediate(count);
    await loadFootballGridAnswerListNames('v0', []);
    running = false;
    expect(turns).toBeGreaterThan(3);
  });
});

import { describe, expect, it } from 'vitest';
import '../setup.js';
import { LANGS } from '../../src/modules/harness/harness.days.facts.js';
import { georgianNames, inEveryLanguage, inGeorgian, KnownRounds, pastRounds, roundsOfDay } from '../../src/modules/harness/harness.duel-days.js';
import { letIn, whoIsAsked, type Came } from '../../src/modules/harness/harness.past-days.js';
import { inLetters, inventedGoal } from './minuto-hq.fixtures.js';
import { matchAnswer, type UltimoCategory } from '../../src/modules/ultimo/ultimo.match.js';
import { parsePoolFile } from '../../src/modules/duel/duel.seed.js';

// Invented footballers only: this repository is public.
const all = (s: string) => Object.fromEntries(LANGS.map((l) => [l, `${s} ${l}`]));
const name = (s: string) => Object.fromEntries(LANGS.map((l) => [l, s]));
const who = (s: string, over: object = {}) => ({
  id: 'r1', difficulty: 'easy', answer: { display: name(s), accepted: [s.toLowerCase()] },
  clues: Array.from({ length: 10 }, (_, c) => ({ kind: c < 3 ? 'position' : 'fact', icon: null, text: all(`clue ${c}`) })), ...over,
});
const mines = (claim: string) => ({ id: 'r1', difficulty: 'medium', prompt: all(claim), cards: Array.from({ length: 16 }, (_, i) => ({ id: `c${i}`, name: `Man ${i}`, img: `/p/${i}.webp` })) });
const twelve = Array.from({ length: 12 }, (_, i) => `c${i}`);
const day = (d: string, content: unknown, answers: unknown = null) => ({ day: d, content, answers });

describe('rounds of past days for friend duels', () => {
  it('takes a day apart in its own order and gives each round a name no other day has', () => {
    const rounds = roundsOfDay('buscaminas', '2026-10-03', { rounds: [mines('Alpha'), { ...mines('Beta'), id: 'r2' }] }, { r1: twelve, r2: ['c15'] }) as Array<{ id: string; ok: string[] }>;
    expect(rounds.map((r) => [r.id, r.ok.length])).toEqual([['d20261003-1', 12], ['d20261003-2', 1]]);
    expect(roundsOfDay('pistas', '2026-10-03', null, null)).toEqual([]);
  });

  it('gives an old goal the Georgian name of its scorer, and holds one whose name nobody knows', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const latin = (i: number, photo: string | null = null) => {
      const g = inventedGoal(i, 'easy');
      const added = (n: Record<string, string>, l: string) => inLetters(n.en!, l);
      const full = (n: Record<string, string>) => ({ ...n, ...Object.fromEntries(LANGS.filter((l) => !(l in n)).map((l) => [l, added(n, l)])) });
      return { ...g, home: { ...g.home, name: full(g.home.name) }, away: { ...g.away, name: full(g.away.name) }, scorer: { photo, name: { ...full(g.scorer.name), ka: g.scorer.name.en } } };
    };
    const goals = [latin(1), latin(2, `football-grid/v1/players/${id}.webp`), latin(3)];
    const known = { ka: new Map([[goals[0]!.scorer.name.en!, 'დარო ერთი'], [id, 'დარო ორი']]), people: new Set<string>() };
    const mended = goals.map((g) => inGeorgian('minuto', g, known)) as typeof goals;
    expect(mended.map((g) => g.scorer.name.ka)).toEqual(['დარო ერთი', 'დარო ორი', goals[2]!.scorer.name.en]);
    expect(goals[0]!.scorer.name.ka).toBe(goals[0]!.scorer.name.en);
    // His own id counts before his name, which another man may have too; a name mended in the copy before both.
    const his = { ka: new Map([...known.ka, [goals[1]!.scorer.name.en!, 'სხვა კაცი']]), people: new Set<string>() };
    const ka = (round: unknown) => (round as (typeof goals)[number]).scorer.name.ka;
    expect(ka(inGeorgian('minuto', goals[1], his))).toBe('დარო ორი');
    const here = (en: string) => ({ ...goals[1]!, scorer: { ...goals[1]!.scorer, name: { ...goals[1]!.scorer.name, en, ka: 'დარო მეორე' } } });
    expect(ka(inGeorgian('minuto', goals[1], his, here(goals[1]!.scorer.name.en!)))).toBe('დარო მეორე');
    expect(ka(inGeorgian('minuto', goals[1], his, here('Somebody Else')))).toBe('დარო ორი');
    expect(ka(inGeorgian('minuto', goals[1], his, goals[1]))).toBe('დარო ორი');
    expect((await pastRounds('minuto', [day('2026-10-04', goals)], [], new Map(), known)).map((r) => r.lacks)).toEqual([false, false, true]);
  });

  it('knows a Georgian name only where there is no doubt whose it is', () => {
    const man = (id: string, en: string, ka: string | null) => ({ id, en, ka });
    const ours = [
      man('1', 'Berko Tarn', 'ბერკო ტარნი'), man('2', 'Berko Tarn', 'ბერკო ტარნი'),        // two men, one name in both
      man('3', 'Kelvo Umbrio', 'კელვო უმბრიო'), man('4', 'Kelvo Umbrio', 'კელვო დე უმბრიო'),   // two men, written apart
      man('5', 'Dorvo Lent', 'დორვო ლენტი როსი'), man('6', 'Mirko Vane', 'ვანე'), man('7', 'Talvo Rusk', null), man('8', 'Zarko Pell', 'Zarko პელი'),
      man('9', 'Arvo Quint', 'არვო კვინტი'), man('10', 'Arvo Quint', 'კვინტი'),
    ];
    const byName = georgianNames(ours, [], true);
    expect([...byName]).toEqual([['1', 'ბერკო ტარნი'], ['2', 'ბერკო ტარნი'], ['3', 'კელვო უმბრიო'], ['9', 'არვო კვინტი'], ['Berko Tarn', 'ბერკო ტარნი']]);
    expect([...georgianNames(ours, [], false).keys()]).toEqual(['1', '2', '3', '9']);
    // What other rounds show counts when they all show the same.
    const shown = (en: string, ka: string) => ({ en, ka });
    const both = georgianNames(ours, [shown('Kelvo Umbrio', 'კელვო უმბრიო'), shown('Mirko Vane', 'მირკო ვანე'), shown('Mirko Vane', 'მირკო ვეინი'), shown('Berko Tarn', 'ბერკო თარნი')], true);
    expect([both.get('Kelvo Umbrio'), both.get('Mirko Vane'), both.get('Berko Tarn')]).toEqual(['კელვო უმბრიო', undefined, 'ბერკო თარნი']);
  });

  it('shows the footballers of an old list in Georgian letters and accepts all it accepted; clubs stay as they are', async () => {
    const men = ['Berko Tarn', 'Kelvo Umbrio', 'Dorvo Lent', 'Mirko Vane', 'Talvo Rusk', 'Zarko Pell', 'Arvo Quint', 'Selmo Brode'];
    const list = (names: readonly string[], ka: (en: string) => string = (en) => en): UltimoCategory => ({
      id: 'men', difficulty: 'easy', title: name('Invented men'), hint: name('None of them is real'),
      answers: names.map((en, i) => ({ id: `a${i}`, display: { ...name(en), ru: inLetters(en, 'ru'), el: inLetters(en, 'el'), ar: inLetters(en, 'ar'), ka: ka(en) }, aliases: [en.split(' ')[1]!] })),
    }) as unknown as UltimoCategory;
    const georgian = (en: string) => inLetters(en, 'ka');
    const known = { ka: new Map(men.slice(0, 7).map((m) => [m, georgian(m)])), people: new Set(men.slice(0, 3)) };
    const old = list(men, (en) => (en === 'Berko Tarn' ? 'B. Tarn' : en));
    const mended = inGeorgian('ultimo', old, known) as UltimoCategory;
    expect(mended.answers.map((a) => a.display.ka)).toEqual([...men.slice(0, 7).map(georgian), 'Selmo Brode']);
    expect({ ...mended, answers: mended.answers.map((a, i) => ({ ...a, display: { ...a.display, ka: old.answers[i]!.display.ka }, aliases: a.aliases.filter((x) => x !== 'B. Tarn') })) }).toEqual(old);
    for (const [i, a] of old.answers.entries()) for (const typed of [...Object.values(a.display), ...a.aliases, mended.answers[i]!.display.ka]) expect(matchAnswer(mended, typed, null)).toEqual({ kind: 'answer', index: i });
    for (const typed of ['Nobody Atall', 'Berko Vane', 'Tar']) expect(matchAnswer(mended, typed, null)).toEqual(matchAnswer(old, typed, null));
    // Two of ten names of clubs are also a footballer's: the list is one of clubs.
    expect(inGeorgian('ultimo', old, { ...known, people: new Set(men.slice(0, 2)) })).toBe(old);
    // A name mended in the copy stays there, whatever the list is of and whatever else is known.
    const here = { ...old, answers: old.answers.map((a, i) => (i === 7 ? { ...a, display: { ...a.display, ka: 'სელმო' } } : a)) };
    expect((inGeorgian('ultimo', old, { ka: new Map(), people: new Set() }, here) as UltimoCategory).answers[7]!.display.ka).toBe('სელმო');
    // One Georgian name for two: only the first of them gets it, and the list still counts.
    const twins = inGeorgian('ultimo', old, { ...known, ka: new Map([[men[1]!, 'კელვო'], [men[2]!, 'კელვო'], [men[3]!, 'მირკო']]) }) as UltimoCategory;
    expect(twins.answers.slice(1, 4).map((a) => a.display.ka)).toEqual(['კელვო', 'Dorvo Lent', 'მირკო']);
    const [came] = await pastRounds('ultimo', [day('2026-10-04', [old])], [], new Map(), known);
    expect([(came!.payload as UltimoCategory).answers[0]!.display.ka, came!.own.a0]).toEqual([georgian('Berko Tarn'), ['Tarn']]);
  });

  it('says where each round comes from, which others ask the same, and whether a language is missing', async () => {
    const noGreek = who('Dorvo Lent', { clues: who('x').clues.map((c, i) => (i === 4 ? { ...c, text: { ...c.text, el: '' } } : c)) });
    const { el: _, ...eleven } = all('clue 4');
    const rounds = await pastRounds('pistas', [
      day('2026-10-04', [who('Berko Tarn'), who('Kelvo Umbrio')]),
      day('2026-10-03', [who('Berko Tarn'), noGreek, who('Dorvo Lent', { clues: who('x').clues.map((c, i) => (i === 4 ? { ...c, text: eleven } : c)) }), { broken: true }]),
    ], parsePoolFile('pistas', { game: 'pistas', items: [who('Kelvo Umbrio', { id: 'pool-1' })] }));
    expect(rounds.map((r) => [r.itemId, r.dayPart, r.lacks, r.twins])).toEqual([
      ['d20261004-1', '2026-10-04:0', false, []], ['d20261004-2', '2026-10-04:1', false, ['pool-1']],
      // An empty text is no round at all; a missing one waits.
      ['d20261003-1', '2026-10-03:0', false, ['d20261004-1']], ['d20261003-3', '2026-10-03:2', true, []],
    ]);
  });

  it('keeps the spellings added here, each with its own answer, and sees a repeat by them', async () => {
    const list = (extra: Record<number, string[]> = {}) => ({ id: 'quill-cups', difficulty: 'easy', title: all('Quill cups'), hint: all('hint'),
      answers: Array.from({ length: 8 }, (_, i) => ({ id: `a${i}`, display: name(`Vesper ${'abcdefgh'[i]}`), aliases: [`v${i}`, ...(extra[i] ?? [])] })) });
    const ask = (stored?: unknown) => pastRounds('ultimo', [{ ...day('2026-10-04', [list()]), same: true }], [], new Map(stored ? [['quill-cups', stored]] : []));
    const aliases = (rows: Awaited<ReturnType<typeof ask>>) => (rows[0]!.payload as { answers: Array<{ aliases: string[] }> }).answers.map((a) => a.aliases);
    expect(aliases(await ask())[2]).toEqual(['v2']);
    expect(aliases(await ask({ ...list({ 2: ['vespr c'] }), title: all('Other words') }))).toEqual(list({ 2: ['vespr c'] }).answers.map((a) => a.aliases));
    expect((await ask({ ...list(), title: all('Other words') }))[0]!.payload).toMatchObject({ title: all('Quill cups') });
    // Another footballer stands in the answer's place now: what was added for the first one is not his.
    const first = list({ 2: ['vespr c'] });
    expect(aliases(await ask({ ...first, answers: first.answers.map((x, i) => (i === 2 ? { ...x, display: name('Orlo Brandt') } : x)) }))[2]).toEqual(['v2']);
    // A spelling that by now is another answer's name does not fit any more: the round is taken as its day has it.
    expect(aliases(await ask(list({ 2: ['Vesper d'] })))[2]).toEqual(['v2']);
    // What the day itself had and has no more was taken out by somebody, whatever the copy still says.
    const before = (spellings: Record<string, Record<string, string[]>> | null, same: boolean) => pastRounds('ultimo', [{ ...day('2026-10-04', [list()]), same, spellings }], [], new Map([['quill-cups', list({ 2: ['taken out', 'vespr c'] })]]));
    expect(aliases(await before({ 'quill-cups': { a2: ['v2', 'taken out'] } }, false))[2]).toEqual(['v2', 'vespr c']);
    expect(aliases(await before(null, true))[2]).toEqual(['v2', 'taken out', 'vespr c']);
    // The day changed and nobody wrote down what it had: no wrong spelling comes back.
    expect(aliases(await before(null, false))[2]).toEqual(['v2']);
    const pistas = await pastRounds('pistas', [{ ...day('2026-10-04', [who('Berko Tarn')]), same: true }], parsePoolFile('pistas', { game: 'pistas', items: [who('Berco Tarn', { id: 'pool-1' })] }),
      new Map([['d20261004-1', who('Berko Tarn', { answer: { display: name('Berko Tarn'), accepted: ['berko tarn', 'berco tarn'] } })]]));
    expect(pistas.map((r) => r.twins)).toEqual([['pool-1']]);
  });

  it('a day with a hole in it still gives its other rounds', async () => {
    expect((await pastRounds('buscaminas', [day('2026-10-04', { rounds: [null, mines('Alpha')] }, { r1: twelve })], [])).map((r) => r.itemId)).toEqual(['d20261004-2']);
  });

  it('knows the same claim, whatever its footballers', async () => {
    const rounds = await pastRounds('buscaminas', [day('2026-10-04', { rounds: [mines('Alpha')] }, { r1: twelve }), day('2026-10-03', { rounds: [mines('Alpha'), { ...mines('Beta'), id: 'r2' }] }, { r1: twelve, r2: twelve })], []);
    expect(rounds.map((r) => r.twins)).toEqual([[], ['d20261004-1'], []]);
    // Without its answers a round is no round.
    expect(await pastRounds('buscaminas', [day('2026-10-02', { rounds: [mines('Gamma')] }, {})], [])).toEqual([]);
  });

  it('tells footballers as the daily game does: by a whole name, or a name the other is accepted under', () => {
    const [a, b, c] = parsePoolFile('pistas', { game: 'pistas', items: [
      who('Berko Tarn', { id: '1' }), who('Tarnito', { id: '2', answer: { display: name('Tarnito'), accepted: ['tarnito', 'berko tarn'] } }),
      who('Mirko Tarn', { id: '3', answer: { display: name('Mirko Tarn'), accepted: ['mirko tarn', 'tarn'] } })] });
    const known = new KnownRounds('pistas');
    known.add('a', a!);
    expect([known.like(b!), known.like(c!)]).toEqual([['a'], []]);
  });

  it('looks for all twelve languages wherever a text stands', () => {
    expect(inEveryLanguage({ rounds: [{ prompt: all('x'), cards: [{ name: 'Man', img: 'x' }] }] })).toBe(true);
    expect(inEveryLanguage({ rounds: [{ deep: { es: 'x', en: 'x', ka: 'x', tr: 'x' } }] })).toBe(false);
  });
});

describe('who of the rounds of past days is asked', () => {
  const came = (id: string, over: Partial<Came> = {}): Came => ({ id, enabled: false, held: null, good: true, twins: [], ...over });
  const shows = (rows: Came[], loaded: string[] = [], on = true) => [...whoIsAsked(rows, loaded, on)].map(([id, s]) => [id, s.enabled, s.held]);

  it('of those that ask the same the loaded one, then the one asked already, then the first', () => {
    expect(shows([came('a', { twins: ['mine'] }), came('b')], ['mine'])).toEqual([['a', false, 'repeat'], ['b', true, null]]);
    expect(shows([came('a'), came('b', { enabled: true, twins: ['a'] })])).toEqual([['a', false, 'repeat'], ['b', true, null]]);
    expect(shows([came('a'), came('b', { twins: ['a'] })])).toEqual([['a', true, null], ['b', false, 'repeat']]);
  });

  it('a weak, waiting or switched off one keeps none out', () => {
    expect(shows([came('a', { good: false }), came('b', { twins: ['a', 'gone'] }), came('c', { held: 'language', twins: ['b'] })])).toEqual([['a', false, 'repeat'], ['b', true, null], ['c', false, 'language']]);
    expect(shows([came('a', { enabled: true }), came('b')], [], false)).toEqual([['a', false, null], ['b', false, null]]);
  });

  it('lets in only what was read as it is, and then its like', async () => {
    const written: unknown[] = [];
    const asked: string[][] = [];
    const rows = [came('a'), came('b', { twins: ['a'] }), came('c', { enabled: true, good: false })];
    const moved = await letIn(rows, [], true, async (ids) => { asked.push(ids); return ['a']; }, async (c) => void written.push(...c));
    expect(asked).toEqual([['a'], ['b']]);
    expect(moved).toEqual({ asked: 1, out: 1 });
    expect(written).toMatchObject([{ id: 'a', enabled: false, held: 'repeat' }, { id: 'b', enabled: true, held: null }, { id: 'c', enabled: false }]);
  });

  it('reads a page of them at a time, however many there are', async () => {
    const pages: number[] = [];
    const rows = Array.from({ length: 65 }, (_, i) => came(`r${i}`));
    expect(await letIn(rows, [], true, async (ids) => { pages.push(ids.length); return []; }, async () => undefined)).toEqual({ asked: 65, out: 0 });
    expect(pages).toEqual([30, 30, 5]);
  });
});

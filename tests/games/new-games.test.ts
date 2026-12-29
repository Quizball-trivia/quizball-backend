import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { NewGame } from '../../src/modules/games/new-games.js';
import type { AnyNewGame } from '../../src/modules/new-games/new-games.code.js';
import { dayLanguageFaults, deal, makerFor, newDayReader, NEW_MAKERS, rulesFor } from '../../src/modules/harness/harness.days.new.js';
import { checkLocalizedText, lackingDeclaredTexts, lackingLanguages, localizedTextSchema } from '../../src/modules/games/languages.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';
import { countDailyGameRegistrations, hasActiveTest, hasExecutableTable, stripSqlComments } from './check-helpers.js';
import { buildMoonPuzzles, defaultMoonRecords, MOON_BALL, MOON_CODE, moon, moonPuzzleFitsRecords } from './moon-ball.js';

const { NEW_GAMES, newGames, newGameKeys, byNewGame, listNewGames } = await import('../../src/modules/games/new-games.js');
const { NEW_GAME_CODE, codeOf } = await import('../../src/modules/new-games/new-games.code.js');
const { NEW_GAME_SERVICES, startNewGamesReadinessCheck } = await import('../../src/modules/new-games/new-games.service.js');
const { newGamesRoutes } = await import('../../src/http/routes/new-games.routes.js');

const sqlFiles = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8'));
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (d: unknown): d is string => typeof d === 'string' && DAY.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const blank = (v: unknown): boolean => typeof v !== 'string' || !v.trim();
const wholeAbove = (v: unknown, min: number, max = Infinity): boolean => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const FLOW_INPUTS = new Set(['pages', 'memory', 'facts', 'own', 'answers', 'matchdata', 'records', 'pictures']);
const defaultRead = (file: string): string | null => (existsSync(file) ? readFileSync(file, 'utf8') : null);

/** What is missing before a new game can go live, each in one sentence naming the missing piece. */
function missing(key: string, g: NewGame, code: AnyNewGame | undefined, migrations: readonly string[] = sqlFiles, read: (file: string) => string | null = defaultRead): string[] {
  const no = (bad: boolean, says: string) => (bad ? [`${g.name || key || '(unnamed)'}: ${says}`] : []);
  const [listed] = listNewGames({ [key]: g }).newGames;
  const registrations = realDate(g.starts) && wholeAbove(g.ahead, 1) ? countDailyGameRegistrations(migrations, key, g.ahead, g.starts) : 0;
  const testRef = typeof g.facts?.test === 'string' ? g.facts.test : '';
  const hash = testRef.indexOf('#');
  const [file, title] = hash >= 0 ? [testRef.slice(0, hash), testRef.slice(hash + 1)] : [testRef, ''];
  const weak = g.reading?.weak && typeof g.reading.weak === 'object' ? Object.entries(g.reading.weak) : [];
  const typedValid = g.typed === false || (typeof g.typed === 'object' && g.typed !== null && !blank(g.typed.check));
  const clockedValid = typeof g.clocked === 'boolean';
  return [
    ...no(!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(key) || key.length > 30, 'its key may only have small letters, digits and single hyphens, up to 30.'),
    ...no(!code, 'its code is not in new-games.code.ts.'),
    ...no(registrations !== 1, `its tables are missing or registered more than once (found ${registrations}). Write one migration with: SELECT harness.add_daily_game('${key}', '${g.name}', ${g.ahead}, '${g.starts}');`),
    ...no(blank(g.name), 'its name is missing.'),
    ...no(blank(g.what), 'its one-line description (what) is missing.'),
    ...no(!realDate(g.starts), 'its first day (starts) has to be a real date (YYYY-MM-DD).'),
    ...no(!realDate(g.ranked) || (realDate(g.starts) && g.ranked < g.starts), 'its first ranked day (ranked) has to be a real date, no earlier than starts.'),
    ...no(!wholeAbove(g.puzzles, 1), 'puzzles per day (puzzles) must be a whole number above 0.'),
    ...no(!wholeAbove(g.best, 1), 'best score (best) must be a whole number above 0.'),
    ...no(!wholeAbove(g.ahead, 7, 90), 'days ahead (ahead) must be a whole number between 7 and 90.'),
    ...no(!wholeAbove(g.rest, 1), 'days of rest (rest) must be a whole number above 0.'),
    ...no(!typedValid, 'whether players type answers (typed) must be false or { check } naming its daily refused-answer check.'),
    ...no(!clockedValid, 'whether a run has a clock (clocked) must be true or false.'),
    ...no(!!code && g.clocked === true && typeof code.timeout !== 'function', 'its clock can run out (clocked: true), so new-games.code.ts must provide timeout(state).'),
    ...no(!!code && g.clocked === false && typeof code.timeout === 'function', 'it provides timeout(state), so clocked must be true.'),
    ...no(!!code && typeof code.texts !== 'function', 'new-games.code.ts must declare its localized texts via texts(part).'),
    ...no(blank(g.content), 'its content summary (content) is missing.'),
    ...no(blank(g.how), 'how its days are made (how) is missing.'),
    ...no(!FLOW_INPUTS.has(g.from), 'where its content comes from (from) must be one of the known inputs.'),
    ...no(!Array.isArray(g.shares), 'shares must be a list of what it shares content with (empty if none).'),
    ...no(blank(g.reading?.about), 'the Day Judge is not told how it is played (reading.about).'),
    ...no(blank(g.reading?.good), 'the Day Judge is not told what makes a good puzzle (reading.good).'),
    ...no(weak.length === 0 || weak.some(([k, v]) => blank(k) || blank(v)), 'the Day Judge is not told what makes a puzzle weak (reading.weak).'),
    ...no(!Array.isArray(g.rules) || g.rules.length === 0 || g.rules.some(blank), 'nothing says what counts as right in it (rules).'),
    ...no(!/^tests\/.+\.test\.ts#./.test(testRef) || !hasActiveTest(file, title, read), `there is no active asserting test ${testRef || '(missing)'} for its facts. Write it as file#title.`),
    ...no(blank(g.facts?.source), 'nothing says which records its facts come from (facts.source).'),
    ...no(!!listed && [listed.days, listed.runs].some((t) => hasExecutableTable(migrations, t)), 'another game has tables of that name already.'),
  ];
}

describe('the empty new-games registry changes nothing for live games', () => {
  it('mounts no routes, starts no sweep, adds no makers, and returns nothing for existing games', () => {
    expect(Object.keys(NEW_GAMES)).toEqual([]);
    expect(newGames).toEqual([]);
    expect(newGameKeys).toEqual([]);
    expect(Object.keys(NEW_GAME_CODE)).toEqual([]);
    expect(NEW_GAME_SERVICES).toEqual([]);
    expect(Object.keys(NEW_MAKERS)).toEqual([]);
    expect(byNewGame((g) => g.name)).toEqual({});
    expect((newGamesRoutes() as unknown as { stack: unknown[] }).stack).toHaveLength(0);
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      startNewGamesReadinessCheck();
      expect(interval).not.toHaveBeenCalled();
    } finally {
      interval.mockRestore();
    }
    for (const existing of ['pistas', 'conexiones', 'dato-falso', 'tenable', 'buscaminas', 'football-race', 'codenames', 'draft', 'name-chain']) {
      expect(codeOf(existing)).toBeUndefined();
      expect(rulesFor(existing)).toEqual({});
    }
  });
});

describe('the games in new-games.ts', () => {
  it('have all that a game needs', () => {
    expect(Object.entries(NEW_GAMES as Record<string, NewGame>).flatMap(([key, g]) => missing(key, g, (NEW_GAME_CODE as Record<string, AnyNewGame>)[key]))).toEqual([]);
  });

  const line = ["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-01-04');"];
  it('are refused with a sentence naming what is missing when each required entry is removed once', () => {
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, line)).toEqual([]);
    const omit = (field: keyof NewGame) => { const copy = { ...MOON_BALL }; delete copy[field]; return copy; };
    const cases: Array<[string, () => string[], string]> = [
      ['key', () => missing('', MOON_BALL, MOON_CODE, line), 'its key may only have'],
      ['code', () => missing('moon-ball', MOON_BALL, undefined, line), 'its code is not in new-games.code.ts'],
      ['migration', () => missing('moon-ball', MOON_BALL, MOON_CODE, []), 'its tables are missing'],
      ['name', () => missing('moon-ball', omit('name') as NewGame, MOON_CODE, line), 'its name is missing'],
      ['what', () => missing('moon-ball', omit('what') as NewGame, MOON_CODE, line), 'description (what) is missing'],
      ['starts', () => missing('moon-ball', omit('starts') as NewGame, MOON_CODE, line), 'first day (starts)'],
      ['ranked', () => missing('moon-ball', omit('ranked') as NewGame, MOON_CODE, line), 'first ranked day (ranked)'],
      ['puzzles', () => missing('moon-ball', omit('puzzles') as NewGame, MOON_CODE, line), 'puzzles per day (puzzles)'],
      ['best', () => missing('moon-ball', omit('best') as NewGame, MOON_CODE, line), 'best score (best)'],
      ['ahead', () => missing('moon-ball', omit('ahead') as NewGame, MOON_CODE, line), 'days ahead (ahead)'],
      ['rest', () => missing('moon-ball', omit('rest') as NewGame, MOON_CODE, line), 'days of rest (rest)'],
      ['typed', () => missing('moon-ball', omit('typed') as NewGame, MOON_CODE, line), '(typed)'],
      ['clocked', () => missing('moon-ball', omit('clocked') as NewGame, MOON_CODE, line), '(clocked)'],
      ['content', () => missing('moon-ball', omit('content') as NewGame, MOON_CODE, line), 'content summary (content)'],
      ['how', () => missing('moon-ball', omit('how') as NewGame, MOON_CODE, line), 'how its days are made (how)'],
      ['from', () => missing('moon-ball', omit('from') as NewGame, MOON_CODE, line), 'where its content comes from (from)'],
      ['shares', () => missing('moon-ball', omit('shares') as NewGame, MOON_CODE, line), 'shares must be a list'],
      ['reading.about', () => missing('moon-ball', { ...MOON_BALL, reading: { ...MOON_BALL.reading, about: '' } }, MOON_CODE, line), '(reading.about)'],
      ['reading.good', () => missing('moon-ball', { ...MOON_BALL, reading: { ...MOON_BALL.reading, good: '' } }, MOON_CODE, line), '(reading.good)'],
      ['reading.weak', () => missing('moon-ball', { ...MOON_BALL, reading: { ...MOON_BALL.reading, weak: {} } }, MOON_CODE, line), '(reading.weak)'],
      ['rules', () => missing('moon-ball', { ...MOON_BALL, rules: [] }, MOON_CODE, line), 'what counts as right in it (rules)'],
      ['facts.test', () => missing('moon-ball', { ...MOON_BALL, facts: { ...MOON_BALL.facts, test: '' } }, MOON_CODE, line), 'there is no active asserting test'],
      ['facts.source', () => missing('moon-ball', { ...MOON_BALL, facts: { ...MOON_BALL.facts, source: '' } }, MOON_CODE, line), '(facts.source)'],
    ];
    for (const [label, run, expected] of cases) {
      const errors = run();
      expect(errors.length, `removing ${label} must fail`).toBeGreaterThan(0);
      expect(errors.join(' '), `removing ${label} must say what is missing`).toContain(expected);
    }
    const says = (g: Partial<NewGame>, key = 'moon-ball', sql = line, code: AnyNewGame | undefined = MOON_CODE) => missing(key, { ...MOON_BALL, ...g }, code, sql).join();
    expect(says({}, 'Moon_Ball')).toContain('its key may only have');
    expect(says({ starts: '2027-02-30' })).toContain('first day (starts)');
    expect(says({ ranked: '2027-01-01' })).toContain('first ranked day (ranked)');
    expect(says({ rest: 0 })).toContain('days of rest (rest)');
    expect(says({ ahead: 3 })).toContain('between 7 and 90');
    expect(says({ reading: { ...MOON_BALL.reading, weak: { unknown: '   ' } } })).toContain('(reading.weak)');
    expect(says({ rules: ['   '] })).toContain('(rules)');
    expect(says({ clocked: true }, 'moon-ball', line, { ...MOON_CODE, timeout: undefined })).toContain('must provide timeout(state)');
    expect(says({ clocked: false }, 'moon-ball', line, MOON_CODE)).toContain('clocked must be true');
    expect(says({ typed: { check: '   ' } })).toContain('(typed)');
    for (const test of ['tests/moon.test.ts#moon', 'tests/games/new-games.test.ts', 'tests/games/new-games.test.ts#no moon ' + 'rule']) expect(says({ facts: { test, source: 'the moon' } })).toContain(`there is no active asserting test ${test}`);
    expect(says({}, 'moon-ball', [...line, 'CREATE TABLE public.moon_ball_days (day date);'])).toContain('tables of that name');
  });

  it('refuses commented migrations, duplicate registrations, skipped tests, comments and unrelated tests (planted faults)', () => {
    const reg = "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-01-04');";
    // Planted fault 1: migration inside a multiline SQL comment
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, [`/*\n${reg}\n*/`]).join()).toContain('found 0');
    // Planted fault 2: migration inside a single-line SQL comment
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, [`-- ${reg}`]).join()).toContain('found 0');
    // Planted fault 3: two executable registrations in the SAME file (must count registrations, not files)
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, [`${reg}\n${reg}`]).join()).toContain('found 2');
    // Planted fault 4: wrong starts date in migration
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, ["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-02-01');"]).join()).toContain('found 0');
    // Quoted SQL strings containing -- or /* stay intact
    expect(stripSqlComments("SELECT '-- not a comment', '/* also not */'; -- real comment")).toContain("'-- not a comment'");
    expect(stripSqlComments("SELECT '-- not a comment'; -- real comment")).not.toContain('real comment');

    const withFakeTest = (source: string) => missing(
      'moon-ball',
      { ...MOON_BALL, facts: { test: 'tests/games/fake.test.ts#checks planted facts', source: 'moon records' } },
      MOON_CODE,
      line,
      () => source,
    ).join();
    // Planted fault 5: test title only inside a comment
    expect(withFakeTest("// it('checks planted facts', () => { expect(1).toBe(1); });")).toContain('no active asserting test');
    expect(withFakeTest("/* it('checks planted facts', () => { expect(1).toBe(1); }); */")).toContain('no active asserting test');
    // Planted fault 6: skipped test or skipped suite
    expect(withFakeTest("it.skip('checks planted facts', () => { expect(1).toBe(1); });")).toContain('no active asserting test');
    expect(withFakeTest("describe.skip('suite', () => { it('checks planted facts', () => { expect(1).toBe(1); }); });")).toContain('no active asserting test');
    expect(withFakeTest("describe.skipIf(!process.env.DB)('suite', () => { it('checks planted facts', () => { expect(1).toBe(1); }); });")).toContain('no active asserting test');
    // Planted fault 7: unrelated test containing the title text
    expect(withFakeTest("it('unrelated', () => { const s = 'checks planted facts'; expect(s).toBeTruthy(); });")).toContain('no active asserting test');
    expect(withFakeTest("it('unrelated: checks planted facts extra', () => { expect(1).toBe(1); });")).toContain('no active asserting test');
    // Control: active asserting test with exact title passes
    expect(withFakeTest("it('checks planted facts', () => { expect(1).toBe(1); });")).toBe('');
  });

  it('the compiler also refuses a new game whose code or required fields are omitted', () => {
    // @ts-expect-error every key in NEW_GAMES must have its code in NEW_GAME_CODE
    const _missingCode: Readonly<Record<'moon-ball', AnyNewGame>> = {};
    // @ts-expect-error a NewGame entry cannot omit required fields like name or facts
    const _missingFields: NewGame = { what: 'incomplete' };
    // @ts-expect-error from must be one of the known FlowInput values
    const _badFrom: NewGame = { ...MOON_BALL, from: 'invented' };
    expect([_missingCode, _missingFields, _badFrom]).toHaveLength(3);
  });
});

describe('the days of a new game', () => {
  const [game] = listNewGames({ 'moon-ball': MOON_BALL }).newGames;
  const maker = makerFor(game!, MOON_CODE);
  const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2027, 0, 4 + i)).toISOString().slice(0, 10));
  const stored = (rows: Array<{ day?: string; content: unknown }> = []) => ({ unsafe: async () => rows }) as never;
  const keys = (rows: ReadonlyArray<{ content: object }>) => rows.flatMap((r) => (r.content as { parts: Array<{ key: string }> }).parts.map((p) => p.key));

  it('checks moon records: every puzzle names a club all three players played for and no wrong club does', () => {
    const records = [
      { club: 'Crater Alpha', players: ['Vento 1', 'Vento 2', 'Vento 3'] },
      { club: 'Crater Beta', players: ['Vento 1', 'Vento 2', 'Vento 3'] }, // shares all 3: must NEVER be used as distractor for Alpha
      { club: 'Crater Gamma', players: ['Orro 1', 'Orro 2', 'Orro 3'] },
      { club: 'Crater Delta', players: ['Quarn 1', 'Quarn 2', 'Quarn 3'] },
    ];
    let n = 0;
    const built = buildMoonPuzzles(records, { count: 10, random: () => (n += 0.1) % 1, taken: new Set() });
    expect(built.length).toBeGreaterThan(0);
    for (const p of built) {
      const clubNames = p.clubs.map((c) => c.en);
      expect(moonPuzzleFitsRecords({ players: p.players, clubNames, answer: p.answer }, records)).toBe(true);
      if (clubNames[p.answer] === 'Crater Alpha') expect(clubNames).not.toContain('Crater Beta');
    }
    // False answer (player did not play for club) is rejected
    expect(moonPuzzleFitsRecords({ players: ['Vento 1', 'Vento 2', 'Orro 1'], clubNames: ['Crater Alpha', 'Crater Gamma', 'Crater Delta'], answer: 0 }, records)).toBe(false);
    // Ambiguous distractor (all 3 players also played for a wrong club) is rejected
    expect(moonPuzzleFitsRecords({ players: ['Vento 1', 'Vento 2', 'Vento 3'], clubNames: ['Crater Alpha', 'Crater Beta', 'Crater Gamma'], answer: 0 }, records)).toBe(false);
    // Records with fewer than 2 valid distractors produce no puzzles
    expect(buildMoonPuzzles(records.slice(0, 2), { count: 10, random: () => 0.5, taken: new Set() })).toEqual([]);
  });

  it('are full, ask nothing twice while it rests, and are the same for the same draw', async () => {
    const made = await maker.rows(stored(), days, '2027-01-04', () => 7);
    expect(made.map((d) => d.day)).toEqual(days);
    expect(made[0]!.number).toBe(1);
    expect(new Set(keys(made)).size).toBe(90);
    expect(await maker.rows(stored(), days, '2027-01-04', () => 7)).toEqual(made);
    const next = await maker.rows(stored(made), ['2027-02-03'], '2027-01-04', () => 7);
    expect(keys(next).filter((k) => keys(made).includes(k))).toEqual([]);
  });

  it('stop where the good puzzles stop', async () => {
    moon.clubs = 8;
    const made = await maker.rows(stored(), days, '2027-01-04').finally(() => { moon.clubs = 200; });
    expect(made).toHaveLength(2);
  });

  it('keep what was good of a day that is made again, and never what was turned down', async () => {
    const [first] = await maker.rows(stored(), [days[0]!], days[0]!, () => 7);
    const [a, b, c] = keys([first!]) as [string, string, string];
    const [again] = await maker.rows(stored(), [days[0]!], days[0]!, () => 7, new Set([c]), new Map([[days[0]!, { row: first!, keys: new Set([a, b]) }]]));
    expect(keys([again!]).slice(0, 2)).toEqual([a, b]);
    expect(keys([again!])).not.toContain(c);
  });

  it('are refused when one text lacks one language', async () => {
    moon.lacks = 'ka';
    await expect(maker.rows(stored(), [days[0]!], days[0]!).finally(() => { moon.lacks = ''; })).rejects.toThrow();
  });

  it('two puzzles that may not stand together do not', () => {
    const parts = ['a1', 'a2', 'b1', 'c1'].map((key) => ({ key }));
    expect(deal({ clash: (a, b) => a.key[0] === b.key[0] }, 3, parts, [], new Set())!.map((p) => p.key)).toEqual(['a1', 'b1', 'c1']);
    expect(deal({ clash: (a, b) => a.key[0] === b.key[0] }, 4, parts, [], new Set())).toBeNull();
    expect(deal({ arrange: (p) => [...p].reverse() }, 2, parts, [], new Set(['a1']))!.map((p) => p.key)).toEqual(['b1', 'a2']);
  });

  it('ask a puzzle again once it has rested, and one nobody was asked before that', async () => {
    const small = (clubs: number) => {
      const recs = defaultMoonRecords(Math.max(clubs, 3));
      moon.records = recs.slice(0, clubs).concat(clubs < 3 ? recs.slice(clubs).map((r) => ({ ...r, players: ['X'] })) : []);
      // Ensure distractors exist even when only 1 or 2 clubs have 3 players
      if (clubs < 3) moon.records = [...defaultMoonRecords(clubs), { club: 'Dummy A', players: ['Only 1'] }, { club: 'Dummy B', players: ['Only 2'] }];
      return makerFor({ ...game!, puzzles: 1, rest: 1 }, MOON_CODE).rows(stored(), days.slice(0, 10), '2027-01-04', () => 7).finally(() => { moon.records = null; });
    };
    const two = keys(await small(2));
    expect(two).toHaveLength(10);
    expect(two.every((k, i) => k !== two[i - 1])).toBe(true);
    expect(keys(await small(1))).toHaveLength(1);
    expect(new Set(keys(await small(10))).size).toBe(10);
  });

  it('do not go in beside a day that got the same puzzle meanwhile', async () => {
    const [made] = await maker.rows(stored(), ['2027-02-10'], '2027-01-04', () => 7);
    const spoilt = async (day: string) => [...await maker.spoilt!(stored([{ day, content: made!.content }]), [made!])];
    expect(await spoilt('2027-02-12')).toEqual(['2027-02-10']);
    expect(await spoilt('2027-03-02')).toEqual(['2027-02-10']);
    expect(await spoilt('2027-03-03')).toEqual([]);
    expect(await spoilt('2027-02-10')).toEqual([]);
  });

  it('are read in HQ with their answers and the languages they have', async () => {
    const [day] = await maker.rows(stored(), [days[0]!], days[0]!, () => 7);
    const read = newDayReader(MOON_CODE).read(day!.content as Record<string, unknown>, () => '', {});
    expect(read.sections).toHaveLength(3);
    expect(read.sections[0]!.lines[0]).toMatch(/^Right: Crater /);
    expect([...read.languages!].sort()).toEqual([...ROOM_LOCALES].sort());
  });
});

describe('localized text checks (explicit schema and defense-in-depth)', () => {
  const all = Object.fromEntries(ROOM_LOCALES.map((l) => [l, 'x']));

  it('rejects empty objects, standalone strings, malformed maps and unknown keys on declared fields', () => {
    expect(localizedTextSchema.safeParse(all).success).toBe(true);
    expect(localizedTextSchema.safeParse({}).success).toBe(false);
    expect(localizedTextSchema.safeParse('plain string').success).toBe(false);
    expect(localizedTextSchema.safeParse({ ...all, xx: 'extra' }).success).toBe(false);
    expect(localizedTextSchema.safeParse({ ...all, ka: '   ' }).success).toBe(false);

    expect(checkLocalizedText({}, 'title')).toEqual([`title: ${ROOM_LOCALES.join(', ')}`]);
    expect(checkLocalizedText('just english', 'title')).toEqual(['title: must be a 12-language map']);
    expect(checkLocalizedText({ ...all, zz: 'bad' }, 'title')).toEqual(['title: unknown language keys (zz)']);
    expect(lackingDeclaredTexts({ clubs: [] }, 'parts[0]')).toEqual(['parts[0].clubs: empty list of localized texts']);
    expect(lackingDeclaredTexts({ clubs: [all, {}, 'plain'] }, 'parts[0]')).toEqual([
      `parts[0].clubs[1]: ${ROOM_LOCALES.join(', ')}`,
      'parts[0].clubs[2]: must be a 12-language map',
    ]);
    // dayLanguageFaults rejects empty object or standalone string returned by code.texts
    expect(dayLanguageFaults({ texts: () => ({ title: {} as never }) }, [{ key: 'k1' }])).toEqual([`parts[0].title: ${ROOM_LOCALES.join(', ')}`]);
    expect(dayLanguageFaults({ texts: () => ({ title: 'bare string' as never }) }, [{ key: 'k1' }])).toEqual(['parts[0].title: must be a 12-language map']);
  });

  it('catches missing or non-string entries in translation-like objects during fallback scan', () => {
    expect(lackingLanguages({ a: [all, { b: all }], n: 3, s: 'x' })).toEqual([]);
    expect(lackingLanguages({ a: [all, { b: { ...all, ka: ' ', el: undefined } }] })).toEqual(['a[1].b: ka, el']);
    const { en: _en, ...rest } = all;
    expect(lackingLanguages({ a: rest, b: { ...all, en: null } })).toEqual(['a: en', 'b: en']);
    // Non-string values inside a locale-keyed object must not bypass the check
    expect(lackingLanguages({ a: { ka: 123, es: 'x' } })).toHaveLength(1);
    expect(lackingLanguages({ id: 'club-1' })).toEqual([]);
  });
});

import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { NewGame } from '../../src/modules/games/new-games.js';
import type { AnyNewGame } from '../../src/modules/new-games/new-games.code.js';
import { dayLanguageFaults, deal, makerFor, newDayReader, NEW_MAKERS, rulesFor } from '../../src/modules/harness/harness.days.new.js';
import { checkLocalizedText, lackingDeclaredTexts, lackingLanguages, localizedTextSchema, undeclaredTextFaults, type LocalizedText } from '../../src/modules/games/languages.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';
import { checkDailyGameRegistration, hasExecutableTable, runFactsTests, stripSqlComments } from './check-helpers.js';
import { defaultMoonRecords, MOON_BALL, MOON_CODE, moon } from './moon-ball.js';

const { NEW_GAMES, newGames, newGameKeys, listNewGames } = await import('../../src/modules/games/new-games.js');
const { NEW_GAME_CODE, codeOf } = await import('../../src/modules/new-games/new-games.code.js');
const { NEW_GAME_SERVICES, startNewGamesReadinessCheck } = await import('../../src/modules/new-games/new-games.service.js');
const { newGamesRoutes } = await import('../../src/http/routes/new-games.routes.js');

const sqlFiles = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8'));
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (d: unknown): d is string => typeof d === 'string' && DAY.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const blank = (v: unknown): boolean => typeof v !== 'string' || !v.trim();
const wholeAbove = (v: unknown, min: number, max = Infinity): boolean => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const FLOW_INPUTS = new Set(['pages', 'memory', 'facts', 'own', 'answers', 'matchdata', 'records', 'pictures']);

/** What is missing before a new game can go live, each in one sentence naming the missing piece. */
function missing(
  key: string,
  g: NewGame,
  code: AnyNewGame | undefined,
  migrations: readonly string[] = sqlFiles,
  executedFacts?: ReadonlyMap<string, string | null>,
): string[] {
  const no = (bad: boolean, says: string) => (bad ? [`${g.name || key || '(unnamed)'}: ${says}`] : []);
  const [listed] = listNewGames({ [key]: g }).newGames;
  const regError = realDate(g.starts) && wholeAbove(g.ahead, 1)
    ? checkDailyGameRegistration(migrations, { key, name: g.name ?? '', ahead: g.ahead, starts: g.starts })
    : `its tables are missing (found 0 top-level registrations for '${key}').`;
  const testRef = typeof g.facts?.test === 'string' ? g.facts.test : '';
  let factsError: string | null = null;
  if (!/^tests\/.+\.test\.ts#./.test(testRef)) {
    factsError = `there is no active asserting test ${testRef || '(missing)'} for its facts. Write it as file#title.`;
  } else if (executedFacts && executedFacts.has(testRef)) {
    factsError = executedFacts.get(testRef) ?? null;
  } else {
    const hash = testRef.indexOf('#');
    const res = runFactsTests([{ file: testRef.slice(0, hash), title: testRef.slice(hash + 1) }]);
    factsError = res.failures.get(testRef) ?? null;
  }
  const weak = g.reading?.weak && typeof g.reading.weak === 'object' ? Object.entries(g.reading.weak) : [];
  const typedValid = g.typed === false || (typeof g.typed === 'object' && g.typed !== null && !blank(g.typed.check));
  const clockedValid = typeof g.clocked === 'boolean';
  return [
    ...no(!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(key) || key.length > 30, 'its key may only have small letters, digits and single hyphens, up to 30.'),
    ...no(!code, 'its code is not in new-games.code.ts.'),
    ...no(regError !== null, regError ?? ''),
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
    ...no(factsError !== null, factsError ?? ''),
    ...no(blank(g.facts?.source), 'nothing says which records its facts come from (facts.source).'),
    ...no(!!listed && [listed.days, listed.runs].some((t) => hasExecutableTable(migrations, t)), 'another game has tables of that name already.'),
  ];
}

// Execute Moon Ball's real facts test once so omit-entry checks stay fast while still verifying real execution.
const MOON_FACT_RUN = (() => {
  const ref = MOON_BALL.facts.test;
  const hash = ref.indexOf('#');
  const res = runFactsTests([{ file: ref.slice(0, hash), title: ref.slice(hash + 1) }]);
  return new Map<string, string | null>([[ref, res.failures.get(ref) ?? null]]);
})();

describe('an isolated empty registry changes nothing for live games (and real registry stays internally consistent)', () => {
  it('mounts no routes, starts no sweep, and returns nothing when empty (without breaking when a real game is later added)', () => {
    const empty = listNewGames({});
    expect(empty.newGames).toEqual([]);
    expect(empty.newGameKeys).toEqual([]);
    expect(empty.byNewGame((g) => g.name)).toEqual({});
    expect((newGamesRoutes([]) as unknown as { stack: unknown[] }).stack).toHaveLength(0);
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      startNewGamesReadinessCheck([]);
      expect(interval).not.toHaveBeenCalled();
    } finally {
      interval.mockRestore();
    }
    // Live registry stays 1:1 consistent across code, services, and makers, and never collides with existing games.
    expect(Object.keys(NEW_GAME_CODE).sort()).toEqual([...newGameKeys].sort());
    expect(NEW_GAME_SERVICES.map((s) => s.game.key).sort()).toEqual([...newGameKeys].sort());
    expect(Object.keys(NEW_MAKERS).sort()).toEqual([...newGameKeys].sort());
    expect(newGames).toHaveLength(Object.keys(NEW_GAMES).length);
    for (const existing of ['pistas', 'conexiones', 'dato-falso', 'tenable', 'buscaminas', 'football-race', 'codenames', 'draft', 'name-chain']) {
      expect(codeOf(existing)).toBeUndefined();
      expect(rulesFor(existing)).toEqual({});
    }
  });
});

describe('the games in new-games.ts', () => {
  it('have all that a game needs (running every registered facts test in Vitest)', () => {
    const entries = Object.entries(NEW_GAMES as Record<string, NewGame>);
    if (entries.length > 0) {
      expect(
        sqlFiles.some((sql) => /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+harness\.add_daily_game\b/i.test(stripSqlComments(sql))),
        'promote supabase/templates/new_daily_games.sql into supabase/migrations/ when registering the first new daily game',
      ).toBe(true);
    }
    expect(entries.flatMap(([key, g]) => missing(key, g, (NEW_GAME_CODE as Record<string, AnyNewGame>)[key]))).toEqual([]);
  });

  const line = ["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-01-04');"];
  it('are refused with a sentence naming what is missing when each required entry is removed once', () => {
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, line, MOON_FACT_RUN)).toEqual([]);
    const omit = (field: keyof NewGame) => { const copy = { ...MOON_BALL }; delete copy[field]; return copy; };
    const cases: Array<[string, () => string[], string]> = [
      ['key', () => missing('', MOON_BALL, MOON_CODE, line, MOON_FACT_RUN), 'its key may only have'],
      ['code', () => missing('moon-ball', MOON_BALL, undefined, line, MOON_FACT_RUN), 'its code is not in new-games.code.ts'],
      ['migration', () => missing('moon-ball', MOON_BALL, MOON_CODE, [], MOON_FACT_RUN), 'its tables are missing'],
      ['name', () => missing('moon-ball', omit('name') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'its name is missing'],
      ['what', () => missing('moon-ball', omit('what') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'description (what) is missing'],
      ['starts', () => missing('moon-ball', omit('starts') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'first day (starts)'],
      ['ranked', () => missing('moon-ball', omit('ranked') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'first ranked day (ranked)'],
      ['puzzles', () => missing('moon-ball', omit('puzzles') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'puzzles per day (puzzles)'],
      ['best', () => missing('moon-ball', omit('best') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'best score (best)'],
      ['ahead', () => missing('moon-ball', omit('ahead') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'days ahead (ahead)'],
      ['rest', () => missing('moon-ball', omit('rest') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'days of rest (rest)'],
      ['typed', () => missing('moon-ball', omit('typed') as NewGame, MOON_CODE, line, MOON_FACT_RUN), '(typed)'],
      ['clocked', () => missing('moon-ball', omit('clocked') as NewGame, MOON_CODE, line, MOON_FACT_RUN), '(clocked)'],
      ['content', () => missing('moon-ball', omit('content') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'content summary (content)'],
      ['how', () => missing('moon-ball', omit('how') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'how its days are made (how)'],
      ['from', () => missing('moon-ball', omit('from') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'where its content comes from (from)'],
      ['shares', () => missing('moon-ball', omit('shares') as NewGame, MOON_CODE, line, MOON_FACT_RUN), 'shares must be a list'],
      ['reading.about', () => missing('moon-ball', { ...MOON_BALL, reading: { ...MOON_BALL.reading, about: '' } }, MOON_CODE, line, MOON_FACT_RUN), '(reading.about)'],
      ['reading.good', () => missing('moon-ball', { ...MOON_BALL, reading: { ...MOON_BALL.reading, good: '' } }, MOON_CODE, line, MOON_FACT_RUN), '(reading.good)'],
      ['reading.weak', () => missing('moon-ball', { ...MOON_BALL, reading: { ...MOON_BALL.reading, weak: {} } }, MOON_CODE, line, MOON_FACT_RUN), '(reading.weak)'],
      ['rules', () => missing('moon-ball', { ...MOON_BALL, rules: [] }, MOON_CODE, line, MOON_FACT_RUN), 'what counts as right in it (rules)'],
      ['facts.test', () => missing('moon-ball', { ...MOON_BALL, facts: { ...MOON_BALL.facts, test: '' } }, MOON_CODE, line, MOON_FACT_RUN), 'there is no active asserting test'],
      ['facts.source', () => missing('moon-ball', { ...MOON_BALL, facts: { ...MOON_BALL.facts, source: '' } }, MOON_CODE, line, MOON_FACT_RUN), '(facts.source)'],
    ];
    for (const [label, run, expected] of cases) {
      const errors = run();
      expect(errors.length, `removing ${label} must fail`).toBeGreaterThan(0);
      expect(errors.join(' '), `removing ${label} must say what is missing`).toContain(expected);
    }
    const says = (g: Partial<NewGame>, key = 'moon-ball', sql = line, code: AnyNewGame | undefined = MOON_CODE) => missing(key, { ...MOON_BALL, ...g }, code, sql, MOON_FACT_RUN).join();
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
    expect(says({ facts: { test: 'tests/moon.test.ts#moon', source: 'the moon' } })).toContain('does not exist');
    expect(says({ facts: { test: 'tests/games/new-games.test.ts', source: 'the moon' } })).toContain('there is no active asserting test');
    expect(says({}, 'moon-ball', [...line, 'CREATE TABLE public.moon_ball_days (day date);'])).toContain('tables of that name');
  });

  it('refuses SQL comments, string literals, dollar-quoted strings, duplicate registrations with different args, and mismatched args (planted SQL faults)', () => {
    const reg = "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-01-04');";
    const check = (sqls: string[]) => missing('moon-ball', MOON_BALL, MOON_CODE, sqls, MOON_FACT_RUN).join(' ');

    // Planted fault 1: multiline SQL comment
    expect(check([`/*\n${reg}\n*/`])).toContain('found 0 top-level registrations');
    // Planted fault 2: single-line SQL comment
    expect(check([`-- ${reg}`])).toContain('found 0 top-level registrations');
    // Planted fault 3: single-quoted SQL string literal containing the call
    expect(check([`SELECT 'SELECT harness.add_daily_game(''moon-ball'', ''Moon Ball'', 30, ''2027-01-04'');';`])).toContain('found 0 top-level registrations');
    // Planted fault 4: dollar-quoted string literal ($$...$$ and $tag$...$tag$) containing the call
    expect(check([`SELECT $$${reg}$$;`])).toContain('found 0 top-level registrations');
    expect(check([`SELECT $q$${reg}$q$;`])).toContain('found 0 top-level registrations');
    // Planted fault 5: two registrations for the same key with IDENTICAL args in one file
    expect(check([`${reg}\n${reg}`])).toContain('found 2 top-level registrations');
    // Planted fault 6: two registrations for the same key with DIFFERENT ahead values (must count by key!)
    expect(check([reg, "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 14, '2027-01-04');"])).toContain('found 2 top-level registrations');
    // Planted fault 7: two registrations for the same key with DIFFERENT starts dates
    expect(check([reg, "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-02-01');"])).toContain('found 2 top-level registrations');
    // Planted fault 8: duplicate registration using PostgreSQL default arguments (2-arg and 3-arg forms)
    expect(check([reg, "SELECT harness.add_daily_game('moon-ball', 'Moon Ball');"])).toContain('found 2 top-level registrations');
    expect(check([reg, "SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30);"])).toContain('found 2 top-level registrations');
    expect(check(["SELECT harness.add_daily_game('moon-ball', 'Moon Ball');"])).toContain('expected 4 explicit arguments');
    expect(check(["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30);"])).toContain('expected 4 explicit arguments');
    // Planted fault 9: single registration with mismatched ahead / starts / name
    expect(check(["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 14, '2027-01-04');"])).toContain('ahead is 14, expected 30');
    expect(check(["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-02-01');"])).toContain("starts is '2027-02-01', expected '2027-01-04'");
    expect(check(["SELECT harness.add_daily_game('moon-ball', 'Wrong Name', 30, '2027-01-04');"])).toContain("name is 'Wrong Name', expected 'Moon Ball'");
    // Planted fault 10: CREATE TABLE inside a dollar-quoted string must NOT falsely collide
    expect(check([reg, 'SELECT $$CREATE TABLE public.moon_ball_days (day date);$$;'])).toBe('');
    // Quoted SQL strings containing -- or /* stay intact when stripping comments
    expect(stripSqlComments("SELECT '-- not a comment', '/* also not */'; -- real comment")).toContain("'-- not a comment'");
    expect(stripSqlComments("SELECT '-- not a comment'; -- real comment")).not.toContain('real comment');
  });

  it('runs the named facts test in Vitest and proves a planted wrong record makes it fail (and rejects skip, if(false), bare expect(1))', () => {
    const ref = MOON_BALL.facts.test;
    const hash = ref.indexOf('#');
    const [file, title] = [ref.slice(0, hash), ref.slice(hash + 1)];
    // 1. Real Moon Ball facts test passes against good records
    const good = runFactsTests([{ file, title }]);
    expect(good.ok).toBe(true);
    expect(good.failures.size).toBe(0);
    // 2. Planting a wrong record MUST make the named facts test fail
    const plantedWrong = runFactsTests([{ file, title }], { PLANT_WRONG_MOON_RECORD: '1' });
    expect(plantedWrong.ok).toBe(false);
    expect(plantedWrong.failures.get(ref)).toContain('did not pass (failed');

    // 3. Synthetic bypass tests (if(false), {skip:true}, bare expect(1)) all fail when executed
    const tmpFile = `tests/games/__planted_newgame_${randomUUID().slice(0, 8)}.test.ts`;
    writeFileSync(tmpFile, `
      import { expect, it } from 'vitest';
      if (false) it('bypass-if-false', () => { expect(1).toBe(1); });
      it('bypass-opt-skip', { skip: true }, () => { expect(1).toBe(1); });
      it('bypass-bare-expect', () => { expect(1); });
    `, 'utf8');
    try {
      const res = runFactsTests([
        { file: tmpFile, title: 'bypass-if-false' },
        { file: tmpFile, title: 'bypass-opt-skip' },
        { file: tmpFile, title: 'bypass-bare-expect' },
      ]);
      expect(res.ok).toBe(false);
      expect(res.failures.get(`${tmpFile}#bypass-if-false`)).toContain('no executed test');
      expect(res.failures.get(`${tmpFile}#bypass-opt-skip`)).toContain('did not pass (skipped');
      expect(res.failures.get(`${tmpFile}#bypass-bare-expect`)).toContain('did not pass (failed');
    } finally {
      rmSync(tmpFile, { force: true });
    }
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

describe('localized text checks (explicit schema, non-empty texts(), and undeclared-field guard)', () => {
  const all = Object.fromEntries(ROOM_LOCALES.map((l) => [l, 'x']));

  it('rejects empty objects, standalone strings, malformed maps, unknown keys, and empty texts() declarations', () => {
    expect(localizedTextSchema.safeParse(all).success).toBe(true);
    expect(localizedTextSchema.safeParse({}).success).toBe(false);
    expect(localizedTextSchema.safeParse('plain string').success).toBe(false);
    expect(localizedTextSchema.safeParse({ ...all, xx: 'extra' }).success).toBe(false);
    expect(localizedTextSchema.safeParse({ ...all, ka: '   ' }).success).toBe(false);

    expect(checkLocalizedText({}, 'title')).toEqual([`title: ${ROOM_LOCALES.join(', ')}`]);
    expect(checkLocalizedText('just english', 'title')).toEqual(['title: must be a 12-language map']);
    expect(checkLocalizedText({ ...all, zz: 'bad' }, 'title')).toEqual(['title: unknown language keys (zz)']);
    expect(lackingDeclaredTexts({}, 'parts[0]')).toEqual(['parts[0]: texts() must declare at least one localized text field']);
    expect(lackingDeclaredTexts({ clubs: [] }, 'parts[0]')).toEqual(['parts[0].clubs: empty list of localized texts']);
    expect(lackingDeclaredTexts({ clubs: [all, {}, 'plain'] }, 'parts[0]')).toEqual([
      `parts[0].clubs[1]: ${ROOM_LOCALES.join(', ')}`,
      'parts[0].clubs[2]: must be a 12-language map',
    ]);
    // LATER 1: texts() returning {} cannot hide player-facing strings or empty objects inside part
    expect(dayLanguageFaults({ texts: () => ({}) }, [{ key: 'k1', title: 'English only', clue: {} } as never])).toEqual([
      'parts[0]: texts() must declare at least one localized text field',
      'parts[0].title: standalone string in text field (must be a 12-language map returned by texts())',
      'parts[0].clue: empty object (possible missing 12-language map)',
    ]);
    // Partially declared texts() cannot omit another text field in the part
    expect(undeclaredTextFaults({ key: 'k1', clubs: [all], prompt: 'Forgot to declare prompt' }, { clubs: [all] }, 'parts[0]')).toEqual([
      'parts[0].prompt: standalone string in text field (must be a 12-language map returned by texts())',
    ]);
    expect(undeclaredTextFaults({ key: 'k1', clubs: [all], hint: all }, { clubs: [all] }, 'parts[0]')).toEqual([
      'parts[0].hint: text field was not returned by texts()',
    ]);
    // Valid declared part passes cleanly
    expect(dayLanguageFaults({ texts: (p) => ({ clubs: (p as unknown as { clubs: LocalizedText[] }).clubs }) }, [{ key: 'k1', players: ['A', 'B', 'C'], clubs: [all], answer: 0 } as never])).toEqual([]);
  });

  it('catches missing or non-string entries in translation-like objects during fallback scan', () => {
    expect(lackingLanguages({ a: [all, { b: all }], n: 3, s: 'x' })).toEqual([]);
    expect(lackingLanguages({ a: [all, { b: { ...all, ka: ' ', el: undefined } }] })).toEqual(['a[1].b: ka, el']);
    const { en: _en, ...rest } = all;
    expect(lackingLanguages({ a: rest, b: { ...all, en: null } })).toEqual(['a: en', 'b: en']);
    expect(lackingLanguages({ a: { ka: 123, es: 'x' } })).toHaveLength(1);
    expect(lackingLanguages({ id: 'club-1' })).toEqual([]);
  });
});

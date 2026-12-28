import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import type { NewGame } from '../../src/modules/games/new-games.js';
import type { AnyNewGame } from '../../src/modules/new-games/new-games.code.js';
import { deal, makerFor, newDayReader } from '../../src/modules/harness/harness.days.new.js';
import { lackingLanguages } from '../../src/modules/games/languages.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';
import { MOON_BALL, MOON_CODE, moon } from './moon-ball.js';

const { NEW_GAMES, listNewGames } = await import('../../src/modules/games/new-games.js');
const { NEW_GAME_CODE } = await import('../../src/modules/new-games/new-games.code.js');

const sqlFiles = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql')).map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8'));
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What is missing before a new game can go live, each in one sentence. */
function missing(key: string, g: NewGame, code: AnyNewGame | undefined, migrations: readonly string[] = sqlFiles, read: (file: string) => string = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')): string[] {
  const no = (bad: boolean, says: string) => (bad ? [`${g.name || key}: ${says}`] : []);
  const [listed] = listNewGames({ [key]: g }).newGames;
  const items = migrations.filter((sql) => new RegExp(`^SELECT harness\\.add_daily_game\\('${key}', '(?:[^']|'')+', ${g.ahead}\\);`, 'm').test(sql)).length;
  const [file, title] = g.facts.test.split(/#(.*)/s);
  return [
    ...no(!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(key) || key.length > 30, 'its key may only have small letters, digits and single hyphens, up to 30.'),
    ...no(!code, 'its code is not in new-games.code.ts.'),
    ...no(items !== 1, `its tables are missing. Write a migration with: SELECT harness.add_daily_game('${key}', '${g.name}', ${g.ahead});`),
    ...no(!DAY.test(g.starts) || !DAY.test(g.ranked) || g.ranked < g.starts, 'its first day has to be a date, and no later than the first one that counts.'),
    ...no(!(g.puzzles > 0 && g.best > 0 && g.rest > 0), 'it needs at least one puzzle a day, points, and days of rest.'),
    ...no(g.ahead < 7 || g.ahead > 90, 'HQ keeps between 7 and 90 days ready.'),
    ...no([g.name, g.what, g.content, g.how, g.reading.about, g.reading.good, g.facts.source].some((t) => !t.trim()), 'one of its texts is empty.'),
    ...no(Object.keys(g.reading.weak).length === 0, 'the Day Judge is not told what makes a puzzle weak.'),
    ...no(g.rules.length === 0, 'nothing says what counts as right in it.'),
    ...no(!/^tests\/.+\.test\.ts#./.test(g.facts.test) || !read(file!).includes(title!), `there is no test ${g.facts.test} for its facts. Write it as file#title.`),
    ...no(!!listed && [listed.days, listed.runs].some((t) => migrations.some((sql) => new RegExp(`CREATE TABLE\\s+(?:IF NOT EXISTS\\s+)?(?:public\\.)?${t}\\b`, 'i').test(sql))), 'another game has tables of that name already.'),
  ];
}

describe('the games in new-games.ts', () => {
  it('have all that a game needs', () => {
    expect(Object.entries(NEW_GAMES as Record<string, NewGame>).flatMap(([key, g]) => missing(key, g, (NEW_GAME_CODE as Record<string, AnyNewGame>)[key]))).toEqual([]);
  });

  const line = ["SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30);"];
  it('are refused with a sentence for each thing that was forgotten', () => {
    expect(missing('moon-ball', MOON_BALL, MOON_CODE, line)).toEqual([]);
    expect(missing('moon-ball', MOON_BALL, undefined, [])).toEqual([
      'Moon Ball: its code is not in new-games.code.ts.',
      "Moon Ball: its tables are missing. Write a migration with: SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30);",
    ]);
    const says = (g: Partial<NewGame>, key = 'moon-ball', sql = line) => missing(key, { ...MOON_BALL, ...g }, MOON_CODE, sql).join();
    expect(says({}, 'Moon_Ball')).toContain('its key may only have');
    expect(says({ ranked: '2027-01-01' })).toContain('its first day');
    expect(says({ rest: 0 })).toContain('days of rest');
    expect(says({ ahead: 3 })).toContain('between 7 and 90');
    expect(says({ what: ' ' })).toContain('one of its texts is empty');
    expect(says({ reading: { ...MOON_BALL.reading, weak: {} } })).toContain('the Day Judge is not told');
    expect(says({ rules: [] })).toContain('what counts as right');
    for (const test of ['tests/moon.test.ts#moon', 'tests/games/new-games.test.ts', 'tests/games/new-games.test.ts#no moon ' + 'rule']) expect(says({ facts: { test, source: 'the moon' } })).toContain(`there is no test ${test}`);
    expect(says({}, 'moon-ball', [...line, 'CREATE TABLE public.moon_ball_days (day date);'])).toContain('tables of that name');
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
    await expect(maker.rows(stored(), [days[0]!], days[0]!).finally(() => { moon.lacks = ''; })).rejects.toThrow(/^Moon Ball: not in all twelve languages, parts\[0\]\.clubs\[0\]: ka/);
  });

  it('two puzzles that may not stand together do not', () => {
    const parts = ['a1', 'a2', 'b1', 'c1'].map((key) => ({ key }));
    expect(deal({ clash: (a, b) => a.key[0] === b.key[0] }, 3, parts, [], new Set())!.map((p) => p.key)).toEqual(['a1', 'b1', 'c1']);
    expect(deal({ clash: (a, b) => a.key[0] === b.key[0] }, 4, parts, [], new Set())).toBeNull();
    expect(deal({ arrange: (p) => [...p].reverse() }, 2, parts, [], new Set(['a1']))!.map((p) => p.key)).toEqual(['b1', 'a2']);
  });

  it('ask a puzzle again once it has rested, and one nobody was asked before that', async () => {
    const small = (clubs: number) => { moon.clubs = clubs; return makerFor({ ...game!, puzzles: 1, rest: 1 }, MOON_CODE).rows(stored(), days.slice(0, 10), '2027-01-04', () => 7).finally(() => { moon.clubs = 200; }); };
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
    const read = newDayReader(MOON_CODE).read(day!.content, 'day');
    expect(read.sections).toHaveLength(3);
    expect(read.sections[0]!.lines[0]).toMatch(/^Right: Crater /);
    expect([...read.languages!].sort()).toEqual([...ROOM_LOCALES].sort());
  });
});

it('a text is anything in languages, and lacks what is empty, English too', () => {
  const all = Object.fromEntries(ROOM_LOCALES.map((l) => [l, 'x']));
  expect(lackingLanguages({ a: [all, { b: all }], n: 3, s: 'x' })).toEqual([]);
  expect(lackingLanguages({ a: [all, { b: { ...all, ka: ' ', el: undefined } }] })).toEqual(['a[1].b: ka, el']);
  const { en: _en, ...rest } = all;
  expect(lackingLanguages({ a: rest, b: { ...all, en: null } })).toEqual(['a: en', 'b: en']);
  expect(lackingLanguages({ id: 'club-1' })).toEqual([]);
});

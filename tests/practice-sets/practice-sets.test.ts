import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '../../src/core/errors.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { createPracticeSets, practiceSetRows, type PracticeSet } from '../../src/modules/practice-sets/practice-sets.service.js';

const setOf = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/practice-sets/practice-sets.service.js', async (real) => ({ ...(await real<object>()), practiceSetOf: setOf }));
const { practiceSetsRoutes } = await import('../../src/http/routes/practice-sets.routes.js');

// Invented clubs and people only.
const daily = { title: 'Zorq', description: 'Zorq' };
const timed = { ...daily, questionCount: 1, secondsPerQuestion: 20 };
const person = { displayAnswer: 'Varelo', acceptedAnswers: ['varelo'] };
const ask = (n: number) => ({ id: `z${n}`, category: 'Zorq', difficulty: 'easy', prompt: `Who was it in ${n}?` });
const bank = (easy = 10, medium = 6, hard = 2) => ([['easy', easy], ['medium', medium], ['hard', hard]] as const).flatMap(([difficulty, n]) => Array.from({ length: n }, (_, i) => ({ ...ask(i), id: `${difficulty}${i}`, difficulty, options: ['Aurora', 'Brisa', 'Nube', 'Trueno'], answer: 2 })));
const reel = (family: string) => ({ family, id: `r-${family}`, key: 'aurora', label_en: 'Aurora', label_ka: 'აურორა', asset_key: null });
const order = (n: number) => ({ id: `i${n}`, label: `Varelo ${n}`, details: null, emoji: null, sortValue: n });
const file = () => ({
  questions: { en: { questions: bank() } },
  'squad-spin': { en: { combos: [{ id: 'c1', tier: 't3e', reels: ['club', 'country', 'position'].map(reel), answers: [{ id: 'p1', name_en: 'Tomás Varelo', name_ka: null, image_url: null }], aliases: [{ player_id: 'p1', alias: 'Varelo', locale: 'en', policy: 'ok' }] }] } },
  'true-false': Object.fromEntries([['en', 'True', 'False'], ['ka', 'კი', 'არა']].map(([locale, trueLabel, falseLabel]) => [locale, { ...timed, challengeType: 'trueFalse', questions: [{ ...ask(1), trueLabel, falseLabel, correctAnswer: true }] }])),
  clues: { en: { ...daily, challengeType: 'clues', questionCount: 1, secondsPerClueStep: 12, questions: [{ id: 'z', category: 'Zorq', difficulty: 'easy', ...person, clues: [{ type: 'text', content: 'I am invented.' }, { type: 'text', content: 'I play for Aurora.' }] }] } },
  countdown: { en: { ...daily, challengeType: 'countdown', roundCount: 1, secondsPerRound: 30, rounds: [{ id: 'z', category: 'Zorq', prompt: 'Name them', answerGroups: [1, 2].map((n) => ({ id: `g${n}`, display: `Varelo ${n}`, acceptedAnswers: [`varelo ${n}`] })) }] } },
  'put-in-order': { en: { ...daily, challengeType: 'putInOrder', roundCount: 1, itemsPerRound: 2, rounds: [{ id: 'z', category: 'Zorq', prompt: 'Order them', direction: 'asc', items: [order(1), order(2)] }] } },
  imposter: { en: { ...timed, challengeType: 'imposter', questions: [{ ...ask(1), options: ['o1', 'o2', 'o3'].map((id) => ({ id, text: `Varelo ${id}` })), correctOptionIds: ['o1', 'o2'] }] } },
  'career-path': { en: { ...timed, challengeType: 'careerPath', questions: [{ ...ask(1), clubs: ['Aurora', 'Brisa'], ...person }] } },
  'high-low': { en: { ...daily, challengeType: 'highLow', roundCount: 1, secondsPerRound: 30, rounds: [{ ...ask(1), statLabel: 'Goals', matchups: [{ id: 'm', leftName: 'A', leftValue: 1, rightName: 'B', rightValue: 2 }] }] } },
  'football-logic': { en: { ...timed, challengeType: 'footballLogic', questions: [{ ...ask(1), imageAUrl: '/a.png', imageBUrl: '/b.png', ...person, explanation: 'He moved.' }] } },
}) as Record<string, Record<string, unknown>>;

describe('the private file', () => {
  it('gives a row a game and language, and the same version for the same content whatever its order', () => {
    const rows = practiceSetRows(file());
    expect(rows).toHaveLength(11);
    const turned = JSON.parse(JSON.stringify(file(), (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)));
    expect(new Set(practiceSetRows(turned).map((r) => r.version))).toEqual(new Set(rows.map((r) => r.version)));
  });

  it('is refused whole when a round could not be played, and the message repeats nothing of it', () => {
    const broken: Array<[string, (f: ReturnType<typeof file>) => void]> = [
      ['no practice round', (f) => { f.zorq = { en: {} }; }], ['English is missing', (f) => { f.questions = { ka: f.questions!.en }; }], ['no language', (f) => { f.questions!.xx = f.questions!.en; }], ['not in the file: clues', (f) => { delete f.clues; }],
      ['questions en: questions.0.options', (f) => { (f.questions!.en as { questions: Array<{ options: string[] }> }).questions[0]!.options[1] = 'Aurora'; }],
      ['imposter en: questions.0', (f) => { (f.imposter!.en as { questions: Array<{ correctOptionIds: string[] }> }).questions[0]!.correctOptionIds = ['gone']; }],
      ['clues en: questions', (f) => { (f.clues!.en as { questions: unknown[] }).questions = []; }],
    ];
    for (const [why, spoil] of broken) {
      const f = file(); spoil(f);
      expect(() => practiceSetRows(f), why).toThrow(new RegExp(why));
      try { practiceSetRows(f); } catch (e) { expect((e as Error).message).not.toMatch(/Aurora|Varelo/); }
    }
  });
});

describe('a set a screen could not play', () => {
  type Any = Record<string, never> & { [key: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const cases: Array<[string, string, (set: Any) => void]> = [
    ['no clock in Countdown', 'countdown', (s) => { delete s.secondsPerRound; }], ['no clock in True or False', 'true-false', (s) => { delete s.secondsPerQuestion; }], ['no clock in Clues', 'clues', (s) => { delete s.secondsPerClueStep; }],
    ['two groups of the same names', 'countdown', (s) => { s.rounds[0].answerGroups[1].acceptedAnswers = ['Varelo 1']; }], ['a clock of nothing', 'career-path', (s) => { s.secondsPerQuestion = 0; }], ['more rounds than there are', 'put-in-order', (s) => { s.roundCount = 2; }], ['another number of questions', 'imposter', (s) => { s.questionCount = 3; }],
    ['another number of items', 'put-in-order', (s) => { s.itemsPerRound = 4; }], ['two on the same place', 'put-in-order', (s) => { s.rounds[0].items[1].sortValue = 1; }],
    ['a right option twice', 'imposter', (s) => { s.questions[0].correctOptionIds = ['o1', 'o1']; }], ['nobody wrong', 'imposter', (s) => { s.questions[0].correctOptionIds = ['o1', 'o2', 'o3']; }], ['an id twice', 'imposter', (s) => { s.questions[0].options[1].id = 'o1'; }],
    ['nobody has more', 'high-low', (s) => { s.rounds[0].matchups[0].rightValue = 1; }], ['an unknown reel', 'squad-spin', (s) => { s.combos[0].reels[0].family = 'zorq'; }], ['no label', 'squad-spin', (s) => { delete s.combos[0].reels[0].label_ka; }],
    ['too few reels', 'squad-spin', (s) => { s.combos[0].tier = 't4'; }], ['a name of nobody', 'squad-spin', (s) => { s.combos[0].aliases[0].player_id = 'gone'; }],
    ['no question for the shoot-out', 'questions', (s) => { s.questions = bank(6, 4, 2); }], ['one question twice', 'questions', (s) => { s.questions[1].id = s.questions[0].id; }],
    ['what a real attempt carries', 'countdown', (s) => { s.attempt = { id: 'a' }; }], ['an unknown field inside', 'career-path', (s) => { s.questions[0].zorq = 1; }],
  ];
  it.each(cases)('%s is refused (%s)', (_why, game, spoil) => {
    const f = file(); spoil(f[game]!.en as Any);
    expect(() => practiceSetRows(f)).toThrow(new RegExp(`^${game} en: `));
  });
});

describe('what a server keeps', () => {
  const row = { game: 'questions', locale: 'en', version: 'a', set: {} } as PracticeSet;
  it('reads once for everybody, again after ten minutes, and goes on with what it has when that fails', async () => {
    let now = 0;
    const read = vi.fn(async () => row);
    const get = createPracticeSets(read, () => now);
    expect(await Promise.all([get('questions', 'en'), get('questions', 'en')])).toEqual([row, row]);
    expect(read).toHaveBeenCalledTimes(1);
    now = 11 * 60_000;
    read.mockRejectedValueOnce(new Error('away'));
    expect(await get('questions', 'en')).toBe(row);
    expect(await get('questions', 'en')).toBe(row);
    expect(read).toHaveBeenCalledTimes(3);
  });
  it('asks again after seconds when there was no set yet: the seed comes after the first start', async () => {
    let now = 0;
    const read = vi.fn<() => Promise<PracticeSet | null>>(async () => null);
    const get = createPracticeSets(read, () => now);
    await expect(get('questions', 'en')).rejects.toMatchObject({ statusCode: 404 });
    read.mockResolvedValue(row);
    await expect(get('questions', 'en')).rejects.toMatchObject({ statusCode: 404 });
    now = 6_000;
    expect(await get('questions', 'en')).toBe(row);
  });
  it('without a set says so, and with no answer from the database that it is away', async () => {
    await expect(createPracticeSets(async () => null)('questions', 'en')).rejects.toMatchObject({ statusCode: 404 });
    await expect(createPracticeSets(async () => { throw new Error('away'); })('questions', 'en')).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe('GET /practice-sets/:game', () => {
  const app = express().use('/p', practiceSetsRoutes).use(errorHandler);
  beforeEach(() => setOf.mockReset().mockImplementation(async (game: string, locale: string) => ({ game, locale, version: 'a', set: { questions: [] } })));
  it('is the same for everybody and may be kept', async () => {
    const answer = await request(app).get('/p/true-false?locale=ka');
    expect([answer.status, answer.body.locale]).toEqual([200, 'ka']);
    expect(answer.headers['cache-control']).toBe('public, max-age=300');
    expect(answer.headers['set-cookie']).toBeUndefined();
    await request(app).get('/p/questions');
    expect(setOf).toHaveBeenLastCalledWith('questions', 'en');
  });
  it('knows its games and languages, and keeps no error', async () => {
    for (const path of ['/p/zorq', '/p/questions?locale=xx', '/p/questions?locale=en&more=1']) { const { status, headers } = await request(app).get(path); expect(status, path).toBeGreaterThanOrEqual(400); expect(headers['cache-control'], path).toBe('no-store'); }
    expect(setOf).not.toHaveBeenCalled();
    setOf.mockRejectedValueOnce(new NotFoundError('none'));
    const none = await request(app).get('/p/questions');
    expect([none.status, none.headers['cache-control']]).toEqual([404, 'no-store']);
  });
});

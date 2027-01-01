import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { createPracticeSets, practiceSetRows, type PracticeSet } from '../../src/modules/practice-sets/practice-sets.service.js';

const setOf = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/practice-sets/practice-sets.service.js', async (real) => ({ ...(await real<object>()), practiceSetOf: setOf }));
const { practiceSetsRoutes } = await import('../../src/http/routes/practice-sets.routes.js');

// Invented clubs and people only.
const daily = { title: 'Zorq', description: 'Zorq' };
const ask = (n: number) => ({ id: `z${n}`, category: 'Zorq', difficulty: 'easy', prompt: `Who was it in ${n}?` });
const file = () => ({
  questions: { en: { questions: [{ ...ask(1), options: ['Aurora', 'Brisa', 'Nube', 'Trueno'], answer: 2 }] } },
  'squad-spin': { en: { combos: [{ id: 'c1', tier: 't4', reels: [{ family: 'club', id: 'r1', key: 'aurora', label_en: 'Aurora' }], answers: [{ id: 'p1', name_en: 'Tomás Varelo' }], aliases: [{ player_id: 'p1', alias: 'Varelo', locale: 'en', policy: 'ok' }] }] } },
  'true-false': { en: { ...daily, challengeType: 'trueFalse', questions: [{ ...ask(1), trueLabel: 'True', falseLabel: 'False', correctAnswer: true }] }, ka: { ...daily, challengeType: 'trueFalse', questions: [{ ...ask(1), trueLabel: 'კი', falseLabel: 'არა', correctAnswer: true }] } },
  clues: { en: { ...daily, challengeType: 'clues', questions: [{ id: 'z', displayAnswer: 'Varelo', acceptedAnswers: ['varelo'], clues: [{ content: 'I am invented.' }] }] } },
  countdown: { en: { ...daily, challengeType: 'countdown', rounds: [{ id: 'z', prompt: 'Name them', answerGroups: [{ id: 'g', display: 'Varelo', acceptedAnswers: ['varelo'] }] }] } },
  'put-in-order': { en: { ...daily, challengeType: 'putInOrder', rounds: [{ id: 'z', prompt: 'Order them', direction: 'asc', items: [{ id: 'i', label: 'Varelo', sortValue: 1 }] }] } },
  imposter: { en: { ...daily, challengeType: 'imposter', questions: [{ ...ask(1), options: [{ id: 'o1', text: 'Varelo' }], correctOptionIds: ['o1'] }] } },
  'career-path': { en: { ...daily, challengeType: 'careerPath', questions: [{ id: 'z', clubs: ['Aurora'], displayAnswer: 'Varelo', acceptedAnswers: ['varelo'] }] } },
  'high-low': { en: { ...daily, challengeType: 'highLow', rounds: [{ id: 'z', prompt: 'Who has more?', statLabel: 'Goals', matchups: [{ id: 'm', leftName: 'A', leftValue: 1, rightName: 'B', rightValue: 2 }] }] } },
  'football-logic': { en: { ...daily, challengeType: 'footballLogic', questions: [{ ...ask(1), imageAUrl: '/a.png', imageBUrl: '/b.png', displayAnswer: 'Varelo', acceptedAnswers: ['varelo'], explanation: 'He moved.' }] } },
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
    expect(answer.headers['cache-control']).toContain('s-maxage=3600');
    expect(answer.headers['set-cookie']).toBeUndefined();
    await request(app).get('/p/questions');
    expect(setOf).toHaveBeenLastCalledWith('questions', 'en');
  });
  it('knows its games and languages, and keeps no error', async () => {
    for (const path of ['/p/zorq', '/p/questions?locale=xx', '/p/questions?locale=en&more=1']) { const { status, headers } = await request(app).get(path); expect(status, path).toBeGreaterThanOrEqual(400); expect(headers['cache-control'] ?? '').not.toContain('s-maxage'); }
    expect(setOf).not.toHaveBeenCalled();
  });
});

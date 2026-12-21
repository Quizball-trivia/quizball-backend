import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const db = vi.hoisted(() => {
  const state = { rows: [] as unknown[], text: '' };
  const sql = Object.assign(async (strings: TemplateStringsArray) => { state.text += `${strings.join('?')}\n`; return state.rows; }, { array: (v: unknown) => v });
  return { state, sql };
});
vi.mock('../../src/db/index.js', async (orig) => ({ ...(await orig<typeof import('../../src/db/index.js')>()), sql: db.sql }));
vi.mock('../../src/http/middleware/guest-http-budget.js', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { guestHttpBudget: () => pass, requireGuestHttpEnabled: pass };
});

const { config } = await import('../../src/core/config.js');
const { dealPracticeSet, PRACTICE_MIX, toPracticeQuestion } = await import('../../src/modules/practice-questions/practice-questions.js');
const { practiceQuestionsRoutes } = await import('../../src/http/routes/practice-questions.routes.js');
type Row = import('../../src/modules/practice-questions/practice-questions.js').PracticeRow;

const row = (id: string, difficulty: Row['difficulty'] = 'easy', patch: Partial<Row> = {}): Row => ({
  id, difficulty,
  prompt: { en: `Invented question ${id}`, es: `Pregunta inventada ${id}` },
  payload: { options: ['Aurora', 'Brisa', 'Nube', 'Trueno'].map((name, i) => ({ id: String(i), text: { en: name, es: `${name} FC` }, is_correct: i === 0 })) },
  ...patch,
});
const bank = (n: number) => (['easy', 'medium', 'hard'] as const).flatMap((d) => Array.from({ length: n }, (_, i) => row(`${d}-${i}`, d)));
const options = (names: string[], right: number[]) => ({ options: names.map((name, i) => ({ text: { en: name }, is_correct: right.includes(i) })) });

describe('practice questions', () => {
  beforeEach(() => { db.state.rows = bank(50); db.state.text = ''; config.SEASON3_FOOTBALL_CHESS_ENABLED = true; });
  afterAll(() => { config.SEASON3_FOOTBALL_CHESS_ENABLED = false; });

  it('keeps the right answer through the shuffle, in the player\'s language', () => {
    const q = toPracticeQuestion(row('a'), 'es', () => 0)!;
    expect(q.prompt).toBe('Pregunta inventada a');
    expect(q.options[q.answer]).toBe('Aurora FC');
    expect(q.answer).not.toBe(0);
  });

  it('falls back to English for the whole question, never half of it', () => {
    const half = row('a', 'easy', { prompt: { en: 'Invented question a', ka: 'გამოგონილი' } });
    const q = toPracticeQuestion(half, 'ka')!;
    expect(q.prompt).toBe('Invented question a');
    expect(q.options).toContain('Aurora');
  });

  it.each([
    ['two right answers', options(['A', 'B', 'C', 'D'], [0, 1])],
    ['no right answer', options(['A', 'B', 'C', 'D'], [])],
    ['three options', options(['A', 'B', 'C'], [0])],
    ['the same option twice', options(['A', 'B', 'b', 'D'], [0])],
    ['a picture', { ...options(['A', 'B', 'C', 'D'], [0]), image: { url: 'https://example.test/x.png' } }],
    ['no payload', null],
  ])('refuses a question with %s', (_name, payload) => {
    expect(toPracticeQuestion(row('a', 'easy', { payload }), 'en')).toBeNull();
  });

  it.each(['chess', 'treble'] as const)('deals a full %s match without repeating a question', (game) => {
    const set = dealPracticeSet([row('broken', 'easy', { payload: null }), ...bank(50), row('twin', 'easy', { prompt: { en: 'Invented question easy-0' } })], game, 'en')!;
    const all = [...set.questions, ...set.scouting];
    const size = (mix: Record<string, number>) => Object.values(mix).reduce((a, b) => a + b, 0);
    expect(set.questions).toHaveLength(size(PRACTICE_MIX[game].questions));
    expect(set.scouting).toHaveLength(size(PRACTICE_MIX[game].scouting));
    expect(new Set(all.map((q) => q.id)).size).toBe(all.length);
    expect(new Set(all.map((q) => q.prompt)).size).toBe(all.length);
  });

  it('serves a match, reads only published public questions, and is not cached', async () => {
    const app = express().use('/p', practiceQuestionsRoutes);
    const res = await request(app).get('/p?game=chess&lang=en').expect(200);
    expect(res.body.questions).toHaveLength(24);
    expect(res.headers['cache-control']).toBe('no-store');
    for (const rule of ["q.status = 'published'", "q.visibility = 'public'", "NOT LIKE 'daily-challenges%'", 'FROM wl_questions', 'wl_show_packs', 'show_prompts', 'md5(q.id::text)']) expect(db.state.text).toContain(rule);
    await request(app).get('/p?game=other&lang=en').expect((r) => { if (r.status === 200) throw new Error('unknown game accepted'); });
  });

  it('deals no Football Chess questions while the game is hidden (the default); Treble is unaffected', async () => {
    config.SEASON3_FOOTBALL_CHESS_ENABLED = false;
    const app = express().use('/p', practiceQuestionsRoutes).use(((e, _q, s, _n) => { s.status(e.statusCode ?? 500).json({ code: e.code }); }) as express.ErrorRequestHandler);
    // More than the burst limit: a refused request spends none of the allowance Treble shares.
    for (let i = 0; i < 15; i += 1) {
      const res = await request(app).get('/p?game=chess&lang=en').expect(404);
      expect(res.body.code).toBe('feature_disabled');
    }
    expect(db.state.text).toBe('');
    await request(app).get('/p?game=treble&lang=en').expect(200);
  });

  it('refuses instead of dealing a short match, and limits bursts', async () => {
    db.state.rows = bank(3);
    const app = express().use('/p', practiceQuestionsRoutes).use(((_e, _q, s, _n) => { s.status(_e.statusCode ?? 500).end(); }) as express.ErrorRequestHandler);
    await request(app).get('/p?game=chess&lang=en').expect(503);
    let last = 0;
    for (let i = 0; i < 12; i += 1) last = (await request(app).get('/p?game=chess&lang=en')).status;
    expect(last).toBe(429);
  });
});

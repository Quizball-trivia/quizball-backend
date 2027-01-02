import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: Object.assign(vi.fn(), { json: (v: unknown) => v }) }));
const { dayInGeorgia, lineOf, madeQuerySchema, notInKickOff, stepsOf, textsOf, typesSteps } = await import('../../src/modules/harness/harness.made.js');
const { kickOffWhy } = await import('../../src/modules/harness/harness.content-care.js');
type Track = Parameters<typeof stepsOf>[0];

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 25, 8, minutes));
const job = (id: string, kind: string, status = 'done', minutes = 10) => ({ id, kind, status, agent: `${kind}-agent`, item_id: 'q', brief_id: null, day_round_id: null, at: status === 'done' ? at(minutes) : null });
const verdict = (kind: 'fact' | 'quality' | 'locale', decision: 'pass' | 'revise' | 'reject', minutes: number, over: object = {}) => ({ item_id: 'q', job_id: null, kind, decision, score: null, issues: [] as unknown, at: at(minutes), ...over });
const steps = (t: Partial<Track>) => stepsOf({ turn: [], state: 'moving', jobs: [], verdicts: [], madeAt: at(0), ...t }, (slug) => slug.toUpperCase(), (id) => `model of ${id}`);
const states = (t: Partial<Track>) => steps(t).map((s) => s.state).join(' ');

describe('the steps of a question', () => {
  it('shows what is done, what an agent is on, and what comes later', () => {
    expect(states({ turn: ['write'] })).toBe('waits next next next next');
    expect(states({ turn: ['quality', 'facts'], jobs: [job('a', 'make'), job('b', 'quality_judge', 'running')] })).toBe('done now next next next');
    expect(states({ turn: ['quality', 'facts'], jobs: [job('a', 'make'), job('b', 'quality_judge'), job('c', 'fact_check', 'queued')], verdicts: [verdict('quality', 'pass', 5)] })).toBe('done done waits next next');
    // Begun when both were asked at once.
    expect(states({ turn: ['quality', 'facts'], jobs: [job('b', 'fact_check', 'running'), job('c', 'quality_judge', 'queued')] })).toBe('done waits now next next');
    expect(states({ turn: ['languages'], verdicts: [verdict('fact', 'pass', 5), verdict('quality', 'pass', 6)] })).toBe('done done done waits next');
    expect(states({ turn: ['game'] })).toBe('done done done done waits');
    expect(states({ state: 'live', liveAt: at(30) })).toBe('done done done done done');
  });

  it('names who did it, on which AI and when', () => {
    const [write, , facts, , game] = steps({ state: 'live', liveAt: at(30), jobs: [job('a', 'make', 'done', 2), job('b', 'fact_check', 'done', 5)], verdicts: [verdict('fact', 'pass', 6)] });
    expect(write).toMatchObject({ who: 'MAKE-AGENT', model: 'model of a', at: at(2).toISOString() });
    expect(facts).toMatchObject({ who: 'FACT_CHECK-AGENT', at: at(6).toISOString(), says: '' });
    expect(game!.at).toBe(at(30).toISOString());
  });

  it('says why a question went out, and where', () => {
    const issues = [{ problem: 'Two moons fit' }];
    const thrown = steps({ state: 'out', verdicts: [verdict('quality', 'reject', 6, { score: 3, issues })] });
    expect(thrown.map((s) => s.state)).toEqual(['done', 'out', 'next', 'next', 'next']);
    expect(thrown[1]!.says).toBe('3 of 10. Two moons fit');
    // Our own rules leave no verdict: the reason stands at the last step it came through.
    const rule = steps({ state: 'out', note: 'Same as another question' });
    expect(rule[0]).toMatchObject({ state: 'out', says: 'Same as another question' });
  });

  it('says that a question was sent back, and shows the writer at work again', () => {
    const back = [verdict('fact', 'revise', 5, { issues: [{ problem: 'No proof' }] }), verdict('quality', 'pass', 6)];
    expect(states({ turn: ['write'], jobs: [job('a', 'make', 'running')], verdicts: back })).toBe('now done next next next');
    const [, , facts] = steps({ state: 'live', verdicts: [...back, verdict('fact', 'pass', 9)] });
    expect(facts).toMatchObject({ state: 'done', says: 'Sent back once and fixed.' });
  });

  it('shows where a question stopped that waits for a person', () => {
    // The judge said no: he is no green tick, and the facts were never asked for.
    const stopped = steps({ state: 'person', note: 'timeout after 240000 ms', jobs: [job('a', 'make')], verdicts: [verdict('quality', 'reject', 6, { score: 3, issues: [{ problem: 'Asked before' }] })] });
    expect(stopped.map((s) => s.state)).toEqual(['done', 'out', 'next', 'next', 'next']);
    expect(stopped[1]!.says).toBe('3 of 10. Asked before');
    // He passed it and the fact check never came back.
    const silent = steps({ state: 'person', note: 'timeout after 240000 ms', jobs: [job('a', 'make')], verdicts: [verdict('quality', 'pass', 6)] });
    expect(silent.map((s) => s.state)).toEqual(['done', 'done', 'waits', 'next', 'next']);
    expect(silent[2]!.says).not.toBe('');
    expect(states({ state: 'person', verdicts: [verdict('fact', 'pass', 5), verdict('quality', 'pass', 6)] })).toBe('done done done waits next');
  });

  it('calls a ready question waiting only when Kick Off can still take it', () => {
    expect(notInKickOff('waits')).toMatchObject({ state: 'waits', says: expect.stringContaining('It waits for its turn') });
    expect(notInKickOff('practice')).toMatchObject({ state: 'done', says: expect.stringContaining('practice games') });
    expect(notInKickOff(undefined)).toMatchObject({ state: 'done', says: expect.stringContaining('Kick Off does not ask it') });
    // A hidden category reaches nobody, whatever Kick Off would say of the question.
    expect(notInKickOff('waits', 'hidden')).toEqual({ state: 'done', says: 'Its category is hidden, so no game asks it until somebody puts the category live.' });
    expect(notInKickOff(undefined, 'off').says).toMatch(/not published now/);
  });
  it('gives the reason by the rules of the daily check', () => {
    // The md5 of the second starts with 0: the quarter kept for practice.
    const [free, practice] = ['moon-2', 'moon-4'];
    const q = { bankId: free!, open: true, pooled: false, asked: false, judged: undefined, made: true, inCategory: 12 };
    expect([q, { ...q, pooled: true }, { ...q, pooled: true, pending: true }, { ...q, bankId: practice! }, { ...q, open: false }, { ...q, asked: true }, { ...q, judged: 'medium' }, { ...q, made: false }, { ...q, judged: 'good', made: false }, { ...q, inCategory: 0 }, { ...q, inCategory: 300 }].map(kickOffWhy))
      .toEqual(['waits', 'off', 'waits', 'practice', 'shape', 'said-no', 'not-good', 'not-judged', 'waits', 'no-category', 'full']);
  });
  it('leaves out a step this kind does not have', () => {
    expect(states({ turn: ['facts'], without: ['quality'], jobs: [job('a', 'round_write'), job('b', 'round_check', 'running')] })).toBe('done none now next next');
  });
});

describe('the steps of a draft for the Daily Challenges', () => {
  const draft = (over: Partial<Parameters<typeof typesSteps>[0]> = {}) => typesSteps({
    id: 'd', question_id: 'q', kind: 'true_false', state: 'judge', before: {}, after: {}, said: {}, reason: '', undone_by: null, running: false, written_at: at(0), updated_at: at(20), published_at: null, ...over }, (slug) => slug);
  const read = (over: Partial<Parameters<typeof typesSteps>[0]>) => draft(over).map((s) => s.state).join(' ');
  const judge = { why: 'A nice one', model: 'opus' };

  it('is read before its facts are looked up', () => {
    expect(read({})).toBe('done waits next next next');
    expect(read({ state: 'answer', running: true, said: { judge } })).toBe('done done now next next');
    expect(read({ state: 'read', said: { judge, answer: {}, facts: {}, write: {} } })).toBe('done done done waits next');
    expect(read({ state: 'ready' })).toBe('done done done done waits');
    expect(read({ state: 'published', published_at: at(30) })).toBe('done done done done done');
  });

  it('names who did it and says why it went out', () => {
    const [, quality, facts, languages] = draft({ state: 'refused', reason: 'No page says so', said: { judge, answer: { model: 'opus' }, facts: { model: 'sol' }, ended: 'facts' } });
    expect(facts).toMatchObject({ state: 'out', who: 'fact-checker', model: 'sol', says: 'No page says so', at: at(20).toISOString() });
    expect(quality).toMatchObject({ state: 'done', who: 'quality-reader', model: 'opus', says: 'A nice one' });
    expect(languages).toMatchObject({ state: 'next', who: '' });
    expect(draft({ state: 'undone', undone_by: 'Bo called it bad' })[4]).toMatchObject({ state: 'out', says: 'Taken out: Bo called it bad' });
  });
});

describe('what is at each step now', () => {
  it('puts questions and puzzles at the step whose turn it is', () => {
    expect(lineOf([{ source: 'bank', stage: 'draft', n: 3 }, { source: 'bank', stage: 'validated', n: 5 }, { source: 'bank', stage: 'checking', n: 8 }, { source: 'round', stage: 'written', n: 2 }, { source: 'bank', stage: 'verified', n: 1 }, { source: 'round', stage: 'localized', n: 4 }, { source: 'bank', stage: 'approved', n: 6 }]))
      .toEqual({ write: 3, quality: 5, facts: 10, languages: 5, game: 6 });
  });
});

describe('the day of the list', () => {
  it('is the day in Georgia', () => {
    expect([dayInGeorgia(new Date('2026-12-24T19:59:00Z')), dayInGeorgia(new Date('2026-12-24T20:01:00Z'))]).toEqual(['2026-12-24', '2026-12-25']);
    expect(madeQuerySchema.safeParse({ day: '2026-13-40' }).success).toBe(false);
    expect(madeQuerySchema.parse({})).toEqual({ page: 0 });
  });
});

describe('a question in its languages', () => {
  it('has only those it is written in, with the right answer marked', () => {
    const payload = { prompt: { en: 'Which moon is green?', ka: 'რომელი მთვარეა მწვანე?', es: ' ' }, options: [{ text: { en: 'Blip', ka: 'ბლიპი' } }, { text: { en: 'Zorb', ka: 'ზორბი' }, is_correct: true }], explanation: { en: 'It is.' } };
    const texts = textsOf(payload);
    expect(Object.keys(texts)).toEqual(['en', 'ka']);
    expect(texts.ka).toEqual({ title: 'რომელი მთვარეა მწვანე?', lines: [{ text: 'ბლიპი', mark: 'wrong' }, { text: 'ზორბი', mark: 'right' }], note: '' });
    expect([textsOf(null), textsOf({})]).toEqual([{}, {}]);
  });
});

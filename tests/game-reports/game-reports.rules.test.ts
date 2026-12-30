import { describe, expect, it } from 'vitest';
import '../setup.js';

const { keptText } = await import('../../src/modules/game-reports/game-reports.service.js');
const { roundsOfMatch, roundsOfRun } = await import('../../src/modules/game-reports/game-reports.resolver.js');
const { gameReportSchema } = await import('../../src/modules/game-reports/game-reports.schemas.js');
const { affordable, DAY_CENTS, forPerson, leftOver, statement, wordOf } = await import('../../src/modules/harness/harness.player-reports.js');

const match = '6f0c2a52-93a5-4c7e-8f0e-1d2b3c4d5e6f';
const said = (verdict: 'ok' | 'wrong' | 'unsure', checker = 'codex') => ({ checker, model: checker === 'codex' ? 'gpt-5' : 'claude-x', verdict, how: 'web' as const, note: null, url: 'https://example.org/a' });

describe('a report as it is sent', () => {
  const body = { game: 'pistas', place: 'daily', context: '2027-03-02', round: 1, kind: 'question_wrong', locale: 'ka' };
  it('takes a day for a daily game and a match id for a match', () => {
    expect(gameReportSchema.safeParse(body).success).toBe(true);
    expect(gameReportSchema.safeParse({ ...body, place: 'room', context: match }).success).toBe(true);
    expect(gameReportSchema.safeParse({ ...body, place: 'room' }).success).toBe(false);
    expect(gameReportSchema.safeParse({ ...body, context: '2027-02-31' }).success).toBe(false);
  });
  it('refuses what is not in the lists, and anything extra', () => {
    for (const bad of [{ game: 'chess' }, { kind: 'rude' }, { locale: 'xx' }, { round: -1 }, { round: 200 }, { comment: 'x'.repeat(301) }, { userId: match }]) expect(gameReportSchema.safeParse({ ...body, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });
});

describe('the words that are kept', () => {
  it('leaves out how to reach somebody', () => {
    for (const text of ['write me milo@vantar.example', 'call +995 555 12 34 56', 'call 555 123 456', 'tel 5551234', 'see https://vantar.example/a', 'I am @milo_vantar', 'call ٥٥٥١٢٣٤٥٦', 'call ۰۲۱ ۵۵۵ ۱۲۳۴', 'call +९९५ ५५५ १२३ ४५६', 'tel (٢١٢) ٥٥٥-٠١٢٣']) {
      const kept = keptText(text, 300)!;
      expect(kept, text).toMatch(/\[(email|number|link|handle)\]/);
      expect(kept, text).not.toMatch(/\p{Nd}{3}|vantar\.example|milo_vantar/u);
    }
  });
  it('keeps football as it is, and nothing when nothing is left', () => {
    expect(keptText('  He won it in 2014,\n not 2015-16 ', 300)).toBe('He won it in 2014, not 2015-16');
    expect(keptText('Vántar 9', 60)).toBe('Vántar 9');
    expect(keptText('555 123 456', 60)).toBeNull();
    expect(keptText(' ?! ', 60)).toBeNull();
    expect(keptText(undefined, 60)).toBeNull();
  });
});

describe('how far a player got', () => {
  it('counts the rounds of a daily run that were on screen', () => {
    const run = (game: string, state: object, done = false) => roundsOfRun(game, { state: state as never, done });
    expect([run('pistas', { res: [1, 2] }), run('sky-shot', { res: [1], open: true }), run('sky-shot', { res: [1], open: false }), run('ultimo', {})]).toEqual([2, 2, 1, 0]);
    expect([run('tenable', { k: 0 }), run('tenable', { k: 1 }), run('conexiones', { t0: null }), run('conexiones', { t0: 5 }), run('codenames', { flips: [] })]).toEqual([0, 1, 0, 1, 0]);
    expect([run('grid-daily', { t0: 1 }), run('grid-daily', { t0: null }), run('name-chain', { n: [3], open: true }), run('name-chain', { n: [3], ch: [1], open: false }), run('draft', { picks: [null] })]).toEqual([9, 0, 2, 1, 0]);
  });
  it('and those of a match, whatever the kits put around its state', () => {
    expect([{ results: [1] }, { game: { results: [1, 2] } }, { inner: { results: [] } }, { game: { inner: { closed: [1] } } }, { list: 1 }, { leg: 0 }, { board: 2 }, { round: 1 }].map(roundsOfMatch)).toEqual([1, 2, 0, 1, 2, 1, 3, 2]);
    expect([null, {}, { phase: 'over' }].map(roundsOfMatch)).toEqual([null, null, null]);
  });
});

describe('what becomes of a reported item', () => {
  it('is for a person where the checkers cannot see what is wrong', () => {
    expect(forPerson(['other'], 'bank', true)).toContain('something else');
    expect(forPerson(['picture_or_name_wrong'], 'packs', false)).toContain('picture');
    expect(forPerson(['question_wrong'], 'none', false)).toContain('where it was played');
    expect(forPerson(['question_wrong'], 'boards', false)).toContain('Two clues');
    expect(forPerson(['translation_wrong'], 'days', false)).toContain('translation');
    expect(forPerson(['translation_wrong'], 'bank', true)).toBeNull();
    expect(forPerson(['question_wrong', 'other'], 'days', false)).toBeNull();
  });
  it('goes out only when two makers’ checkers both call it wrong', () => {
    expect(wordOf([said('wrong'), said('wrong', 'claude')], false, ['question_wrong']).state).toBe('out');
    expect(wordOf([said('wrong'), said('wrong', 'claude')], true, ['question_wrong']).state).toBe('person');
    expect(wordOf([said('wrong'), said('ok', 'claude')], false, ['question_wrong']).state).toBe('person');
    expect(wordOf([said('unsure'), said('ok', 'claude')], false, ['question_wrong']).state).toBe('person');
    expect(wordOf([said('ok'), said('ok', 'claude')], false, ['question_wrong']).state).toBe('fine');
  });
  it('keeps a picture or a translation open when the English words are right', () => {
    expect(leftOver(['picture_or_name_wrong'], true)).toContain('picture');
    expect(leftOver(['translation_wrong'], false)).toContain('translations');
    expect(leftOver(['translation_wrong'], true)).toBeNull();
    expect(leftOver(['question_wrong', 'other'], true)).toContain('read it');
    expect(wordOf([said('ok'), said('ok', 'claude')], false, ['picture_or_name_wrong']).state).toBe('person');
  });
  it('shows a checker which answer is ours, and which are wrong on purpose', () => {
    const text = statement({ title: 'Who captained North Field?', tags: ['easy'], lines: [{ text: 'Milo Vantar', mark: 'right' }, { text: 'Teo Grana', mark: 'wrong' }] }, 'Four options');
    expect(text).toContain('[the right answer] Milo Vantar');
    expect(text).toContain('[a wrong answer on purpose] Teo Grana');
    expect(text).toContain('How it is played: Four options');
  });
});

describe('the day’s money', () => {
  it('never orders a round whose highest price does not fit', () => {
    for (let cents = 0; cents <= DAY_CENTS + 50; cents += 7) for (const perItem of [12.3, 16, 31, 40]) {
      const n = affordable(8, { cents, perItem });
      // Both checkers, each question at five times the dearest price so far.
      expect(n === 0 || cents + 2 * n * perItem * 5 <= DAY_CENTS, `${cents} at ${perItem}`).toBe(true);
    }
    expect(affordable(8, { cents: 0, perItem: 12.3 })).toBe(4);
    expect(affordable(8, { cents: 254, perItem: 12.3 })).toBe(2);
    expect(affordable(8, { cents: 255, perItem: 12.3 })).toBe(0);
    expect(affordable(8, { cents: 0, perItem: 26 })).toBe(0);
  });
});

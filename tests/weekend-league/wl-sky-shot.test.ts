import { describe, expect, it } from 'vitest';
import { showPackSchema, showPackSlots } from '../../src/modules/weekend-league/show-packs/show-pack.js';
import { wlLiveEngineInternals } from '../../src/modules/weekend-league/wl-live-engine.js';
import { wlSkyAnswerName, wlSkyBotAnswer, wlSkyJudgedAnswer, wlSkyRevealEvaluation, wlSkyScore } from '../../src/modules/weekend-league/wl-sky-shot.js';

// Invented universe: none of these clubs or players exist.
const evaluation = {
  people: true,
  answers: [
    { n: { en: 'Zorvan Peltik', ka: 'ზორვან პელტიკი' }, a: ['Peltiks'], t: 0 },
    { n: { en: 'Amri Volesko', ka: 'ამრი ვოლესკო' }, a: [], t: 2 },
    { n: { en: 'Tibor Quennel', ka: 'ტიბორ კვენელი' }, a: [], t: 4 },
    { n: { en: 'Lio Quennel', ka: 'ლიო კვენელი' }, a: [], t: 1 },
  ],
};

describe('sky shot in a show', () => {
  it('scores a stored answer by its tier, in any language', () => {
    expect(wlSkyScore(evaluation, 'Zorvan Peltik')).toMatchObject({ correct: true, points: 10, index: 0 });
    expect(wlSkyScore(evaluation, 'ტიბორ კვენელი')).toMatchObject({ correct: true, points: 100, index: 2 });
    expect(wlSkyScore(evaluation, 'peltiks')).toMatchObject({ correct: true, index: 0 });
  });

  it('forgives a typo, takes a surname, and credits the best known one on a shared surname', () => {
    expect(wlSkyScore(evaluation, 'Amri Volesco')).toMatchObject({ correct: true, index: 1 });
    expect(wlSkyScore(evaluation, 'volesko')).toMatchObject({ correct: true, index: 1 });
    expect(wlSkyScore(evaluation, 'Quennel')).toMatchObject({ correct: true, index: 3, points: 30 });
  });

  it('rejects unknown, empty and non-string answers', () => {
    expect(wlSkyScore(evaluation, 'Nobody Atall').correct).toBe(false);
    expect(wlSkyScore(evaluation, '  ').correct).toBe(false);
    expect(wlSkyScore(evaluation, { guess: 'x' }).correct).toBe(false);
  });

  it('is scored by the engine like any kind', () => {
    expect(wlLiveEngineInternals.scoreAnswer('sky_shot', evaluation, 'Amri Volesko', 9_000)).toEqual({ correct: true, points: 60 });
    expect(wlLiveEngineInternals.scoreAnswer('sky_shot', evaluation, 'nope', 1_000)).toEqual({ correct: false, points: 0 });
  });

  it('reveals the most named answers and the rarest missed ones, never the full list', () => {
    const r = wlSkyRevealEvaluation(evaluation, { '"0"': 5, '"1"': 2 });
    expect((r['sky_found'] as Array<{ id: string }>).map((x) => x.id)).toEqual(['0', '1']);
    expect((r['sky_missed'] as Array<{ id: string }>).map((x) => x.id)).toEqual(['2', '3']);
    expect(r).not.toHaveProperty('answers');
  });

  it('keeps an answer the live check accepted by name and rarity, in the reveal too', () => {
    const id = wlSkyJudgedAnswer('Naro "N" Fintz', 3);
    expect(wlSkyAnswerName(evaluation, id)).toEqual({ name: { en: 'Naro "N" Fintz' }, tier: 3 });
    expect(wlSkyAnswerName(evaluation, '1')).toMatchObject({ tier: 2 });
    expect(wlSkyAnswerName(evaluation, 'nonsense')).toBeNull();
    const r = wlSkyRevealEvaluation(evaluation, { [id]: 3, '1': 2 });
    expect(r['sky_found']).toMatchObject([{ id, name: { en: 'Naro "N" Fintz' }, tier: 3, points: 85, count: 3 }, { id: '1', count: 2 }]);
  });

  it('tells how many answers fit only when the list is complete', () => {
    expect(wlSkyRevealEvaluation({ ...evaluation, open: false }, {})['sky_total']).toBe(4);
    expect(wlSkyRevealEvaluation(evaluation, {})).not.toHaveProperty('sky_total');
  });

  it('hands the checker what it reads', () => {
    const pack = showPackSchema.parse({
      slug: 'orshabatoba', eventDate: '2026-12-14',
      rounds: [{ kind: 'sky_shot', questions: [{ prompt: { ka: 'დაასახელე' }, sky: { ...evaluation, kind: 'footballer', rule: 'Only red shirts.', open: false } }] }],
    });
    expect(showPackSlots(pack)[0]!.evaluation).toMatchObject({ kind: 'footballer', rule: 'Only red shirts.', open: false });
  });

  it('bots name a well-known answer or nothing', () => {
    const named = wlSkyBotAnswer(evaluation, true, 7);
    expect(['Zorvan Peltik', 'Lio Quennel']).toContain(named);
    expect(wlSkyBotAnswer(evaluation, false, 7)).toBeNull();
  });

  it('loads from a show pack as sky_shot slots with the answers kept server-side', () => {
    const pack = showPackSchema.parse({
      slug: 'orshabatoba',
      eventDate: '2026-12-14',
      rounds: [{ kind: 'sky_shot', title: { ka: 'სკაი შოთი' }, questions: [
        { prompt: { ka: 'დაასახელე მოთამაშე' }, sky: evaluation },
        { prompt: { ka: 'კიდევ ერთი' }, sky: { answers: evaluation.answers } },
      ] }],
    });
    const slots = showPackSlots(pack);
    expect(slots).toHaveLength(2);
    expect(slots[0]).toMatchObject({ kind: 'sky_shot', payload: { prompt: { ka: 'დაასახელე მოთამაშე' } } });
    expect(slots[0]!.payload).not.toHaveProperty('answers');
    expect(slots[1]!.evaluation).toMatchObject({ people: false });
  });

  it('a checked name is stored without what Postgres refuses in JSON', () => {
    expect(wlSkyJudgedAnswer('Naro\u0000 Fi\ud83dntz', 3)).toBe('j:3:Naro Fi ntz');
    expect(wlSkyJudgedAnswer('\u0000', 9)).toBe('j:4:?');
  });

  it('the reveal shows one checked answer once, however its name was spelled', () => {
    const reveal = wlSkyRevealEvaluation(evaluation, { 'j:3:Náro Fintz': 2, 'j:3:Naro Fintz': 3, '"0"': 1 });
    expect((reveal['sky_found'] as Array<{ count: number }>).map((r) => r.count)).toEqual([5, 1]);
  });

  it('refuses a sky_shot question without answers', () => {
    const bad = showPackSchema.safeParse({
      slug: 'orshabatoba', eventDate: '2026-12-14',
      rounds: [{ kind: 'sky_shot', questions: [{ prompt: { ka: 'x' } }] }],
    });
    expect(bad.success).toBe(false);
  });
});

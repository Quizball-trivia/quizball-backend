import { describe, expect, it } from 'vitest';
import '../setup.js';
import { LANGS } from '../../src/modules/harness/harness.days.facts.js';
import { inEveryLanguage, KnownRounds, pastRounds, roundsOfDay } from '../../src/modules/harness/harness.duel-days.js';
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

  it('says where each round comes from and what holds it back', async () => {
    const noGreek = who('Dorvo Lent', { clues: who('x').clues.map((c, i) => (i === 4 ? { ...c, text: { ...c.text, el: '' } } : c)) });
    const { el: _, ...eleven } = all('clue 4');
    const rounds = await pastRounds('pistas', [
      day('2026-10-04', [who('Berko Tarn'), who('Kelvo Umbrio')]),
      day('2026-10-03', [who('Berko Tarn'), noGreek, who('Dorvo Lent', { clues: who('x').clues.map((c, i) => (i === 4 ? { ...c, text: eleven } : c)) }), { broken: true }]),
    ], parsePoolFile('pistas', { game: 'pistas', items: [who('Kelvo Umbrio', { id: 'pool-1' })] }));
    expect(rounds.map((r) => [r.itemId, r.dayPart, r.held])).toEqual([
      ['d20261004-1', '2026-10-04:0', null], ['d20261004-2', '2026-10-04:1', 'repeat'],
      // An empty text is no round at all; a missing one waits.
      ['d20261003-1', '2026-10-03:0', 'repeat'], ['d20261003-3', '2026-10-03:2', 'language'],
    ]);
  });

  it('a round that waits for a language, or was called weak, keeps no complete one out', async () => {
    const { el: _, ...eleven } = all('clue 4');
    const lacks = who('Berko Tarn', { clues: who('x').clues.map((c, i) => (i === 4 ? { ...c, text: eleven } : c)) });
    const rounds = await pastRounds('pistas', [day('2026-10-04', [lacks]), day('2026-10-03', [who('Berko Tarn')]), day('2026-10-02', [who('Kelvo Umbrio')])],
      [{ itemId: 'd20260901-1', fingerprint: '', payload: { answer: who('Kelvo Umbrio').answer }, counts: false }]);
    expect(rounds.map((r) => r.held)).toEqual(['language', null, null]);
  });

  it('a day with a hole in it still gives its other rounds', async () => {
    expect((await pastRounds('buscaminas', [day('2026-10-04', { rounds: [null, mines('Alpha')] }, { r1: twelve })], [])).map((r) => r.itemId)).toEqual(['d20261004-2']);
  });

  it('knows the same claim, whatever its footballers', async () => {
    const rounds = await pastRounds('buscaminas', [day('2026-10-04', { rounds: [mines('Alpha')] }, { r1: twelve }), day('2026-10-03', { rounds: [mines('Alpha'), { ...mines('Beta'), id: 'r2' }] }, { r1: twelve, r2: twelve })], []);
    expect(rounds.map((r) => r.held)).toEqual([null, 'repeat', null]);
    // Without its answers a round is no round.
    expect(await pastRounds('buscaminas', [day('2026-10-02', { rounds: [mines('Gamma')] }, {})], [])).toEqual([]);
  });

  it('tells footballers as the daily game does: by a whole name, or a name the other is accepted under', () => {
    const [a, b, c] = parsePoolFile('pistas', { game: 'pistas', items: [
      who('Berko Tarn', { id: '1' }), who('Tarnito', { id: '2', answer: { display: name('Tarnito'), accepted: ['tarnito', 'berko tarn'] } }),
      who('Mirko Tarn', { id: '3', answer: { display: name('Mirko Tarn'), accepted: ['mirko tarn', 'tarn'] } })] });
    const known = new KnownRounds('pistas');
    known.add(a!);
    expect([known.has(b!), known.has(c!)]).toEqual([true, false]);
  });

  it('looks for all twelve languages wherever a text stands', () => {
    expect(inEveryLanguage({ rounds: [{ prompt: all('x'), cards: [{ name: 'Man', img: 'x' }] }] })).toBe(true);
    expect(inEveryLanguage({ rounds: [{ deep: { es: 'x', en: 'x', ka: 'x', tr: 'x' } }] })).toBe(false);
  });
});

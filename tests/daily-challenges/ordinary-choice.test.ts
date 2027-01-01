import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: Object.assign(vi.fn(async () => []), { json: (v: unknown) => v, array: (v: unknown) => v }), withStatementTimeout: vi.fn() }));
const { pickChallengeQuestions } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
const { weightedOrder } = await import('../../src/modules/markets/index.js');

// ── the choice as it was before the countries had questions of their own (be#1682), word for word ──
function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy;
}

interface PickOptions<T> {
  idOf: (item: T) => string;
  recentlyServedIds?: Set<string>;
  recentlyServedAnswerKeys?: Set<string>;
  answerKeysOf?: (item: T) => string[];
  // Per-difficulty quota (e.g. 4 easy / 3 medium / 3 hard). Soft: when a
  // tier runs dry the remaining slots are filled from whatever is left.
  difficultyQuota?: Record<string, number>;
  difficultyOf?: (item: T) => string;
  /** How likely each item is for this player's country; left out: all the same. */
  weightOf?: (item: T) => number;
}

// Random pick that (a) prefers questions the user hasn't been served recently —
// by question id AND by answer, so "Zidane again under a different question id"
// counts as seen — and (b) avoids serving two questions with the same answer in
// one session. All soft preferences: when the pool is too small the pick falls
// back to duplicates/recently-served rather than failing availability.
function pickBefore<T>(
  items: T[],
  count: number,
  options: PickOptions<T>
): T[] {
  const { weightOf } = options;
  const shuffled = weightOf ? weightedOrder(items, weightOf, Math.random) : shuffle(items);
  // tier 0: fresh question, fresh answer; tier 1: fresh question, recently
  // served answer; tier 2: recently served question. A candidate matches on
  // ANY of its locale keys, so differing locale coverage between history and
  // candidate ({en} vs {en,ka}) still counts as the same answer.
  const tierOf = (item: T): number => {
    if (options.recentlyServedIds?.has(options.idOf(item))) return 2;
    const answerKeys = options.answerKeysOf?.(item) ?? [];
    if (answerKeys.some((key) => options.recentlyServedAnswerKeys?.has(key))) return 1;
    return 0;
  };
  const ordered = options.recentlyServedIds?.size || options.recentlyServedAnswerKeys?.size
    ? [0, 1, 2].flatMap((tier) => shuffled.filter((item) => tierOf(item) === tier))
    : shuffled;

  const picked: T[] = [];
  const usedAnswerKeys = new Set<string>();
  const remainingQuota = options.difficultyQuota ? { ...options.difficultyQuota } : null;

  // Takes what fits, in order, and answers what it left.
  const take = (from: T[], byDifficulty: boolean): T[] => {
    const left: T[] = [];
    for (const item of from) {
      const answerKeys = options.answerKeysOf?.(item) ?? [];
      if (picked.length >= count || answerKeys.some((key) => usedAnswerKeys.has(key))) {
        left.push(item);
        continue;
      }
      if (byDifficulty && remainingQuota && options.difficultyOf) {
        const difficulty = options.difficultyOf(item);
        if ((remainingQuota[difficulty] ?? 0) <= 0) {
          left.push(item);
          continue;
        }
        remainingQuota[difficulty] -= 1;
      }
      answerKeys.forEach((key) => usedAnswerKeys.add(key));
      picked.push(item);
    }
    return left;
  };

  let skipped: T[];
  if (weightOf && items.some((item) => !(weightOf(item) > 0))) {
    // A country's "never" weighs more than the mix of difficulties, and less than a question the player had lately.
    const first = (item: T) => weightOf(item) > 0 && tierOf(item) === 0;
    const left = take(take(ordered.filter(first), true), false);
    const rest = take(ordered.filter((item) => !first(item)), false);
    skipped = [...left, ...rest];
  } else {
    skipped = take(ordered, true);
  }

  for (const item of skipped) {
    if (picked.length >= count) break;
    picked.push(item);
  }

  return shuffle(picked);
}

// ───────────────────────────────────────────────────────────────────────────────────────────────

interface Q { id: string; level: string; answers: string[]; weight: number }
const LEVELS = ['easy', 'medium', 'hard'];
const seeded = (from: number) => { let seed = from; return () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }; };
/** Both with the same random numbers. */
const same = (seed: number, run: () => Q[]) => { vi.spyOn(Math, 'random').mockImplementation(seeded(seed)); try { return run().map((q) => q.id); } finally { vi.restoreAllMocks(); } };
afterEach(() => { vi.restoreAllMocks(); });

describe('the ordinary choice of a daily', () => {
  it('is the same as before, question by question and in the same order, for a player who had none of a country\'s own', () => {
    for (let round = 1; round <= 3_000; round += 1) {
      const next = seeded(round * 7919); const of = (n: number) => Math.floor(next() * n);
      const items = Array.from({ length: 3 + of(38) }, (_, i): Q => ({ id: `q${i}`, level: LEVELS[of(3)]!, answers: of(4) ? [`man ${of(20)}`] : [], weight: of(5) ? 1 + of(3) : 0 }));
      const some = (n: number) => new Set(items.filter(() => of(n) === 0).map((q) => q.id));
      const options = {
        idOf: (q: Q) => q.id, recentlyServedIds: of(2) ? some(3) : new Set<string>(),
        ...(of(2) && { answerKeysOf: (q: Q) => q.answers, recentlyServedAnswerKeys: new Set(of(2) ? [`man ${of(20)}`, `man ${of(20)}`] : []) }),
        ...(of(2) && { difficultyQuota: { easy: of(4), medium: of(3), hard: of(3) }, difficultyOf: (q: Q) => q.level }),
        ...(of(3) === 0 && { weightOf: (q: Q) => q.weight }),
      };
      const count = 1 + of(6);
      const before = same(round, () => pickBefore(items, count, options));
      expect(same(round, () => pickChallengeQuestions(items, count, options))).toEqual(before);
      expect(same(round, () => pickChallengeQuestions(items, count, { ...options, hadLocallyIds: new Set() }))).toEqual(before);
    }
  });

  const quota = { difficultyQuota: { easy: 2, medium: 2, hard: 1 }, difficultyOf: (q: Q) => q.level };
  const q = (id: string, level: string): Q => ({ id, level, answers: [], weight: 1 });
  const fresh = Array.from({ length: 8 }, (_, i) => q(`fresh ${i}`, i % 2 ? 'easy' : 'medium'));

  it('leaves out what the player had from the country\'s draw before it looks at how hard, also the only hard one', () => {
    const items = [...fresh, q('had', 'hard')];
    for (let seed = 1; seed <= 100; seed += 1) {
      expect(same(seed, () => pickBefore(items, 5, { idOf: (x) => x.id, recentlyServedIds: new Set(['had']), ...quota }))).toContain('had');
      const now = same(seed, () => pickChallengeQuestions(items, 5, { idOf: (x) => x.id, recentlyServedIds: new Set(['had']), hadLocallyIds: new Set(['had']), ...quota }));
      expect([now.length, new Set(now).size, now.includes('had')]).toEqual([5, 5, false]);
    }
  });

  it('brings it again only when nothing else is left, and only as many as are missing', () => {
    const items = [...fresh.slice(0, 3), q('had a', 'hard'), q('had b', 'easy'), q('had c', 'medium')];
    const had = new Set(['had a', 'had b', 'had c']);
    for (let seed = 1; seed <= 50; seed += 1) {
      const now = same(seed, () => pickChallengeQuestions(items, 5, { idOf: (x) => x.id, recentlyServedIds: new Set(['fresh 0']), hadLocallyIds: had, ...quota }));
      expect(now).toEqual(expect.arrayContaining(['fresh 0', 'fresh 1', 'fresh 2']));
      expect([now.length, now.filter((id) => had.has(id)).length]).toEqual([5, 2]);
    }
  });
});

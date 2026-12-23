import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';

import { generateRoster, normalizeForExclusion } from '../../scripts/persistent-bot-roster/roster.js';
import { fieldRng } from '../../scripts/persistent-bot-roster/prng.js';
import { makeExclusion, makeNamePools, makePatterns } from './fixtures.js';

const names = makeNamePools();

describe('roster generator — determinism', () => {
  it('same seed produces the identical roster', () => {
    const patterns = makePatterns();
    const a = generateRoster({ seed: 12345, count: 200, patterns, names });
    const b = generateRoster({ seed: 12345, count: 200, patterns, names });
    expect(a.length).toBe(200);
    expect(JSON.stringify(a, bigintReplacer)).toBe(JSON.stringify(b, bigintReplacer));
  });
});

describe('roster generator — uniqueness & exclusion', () => {
  it('all names mutually unique (case-insensitive)', () => {
    const bots = generateRoster({ seed: 42, count: 1000, patterns: makePatterns(), names });
    const keys = new Set(bots.map((b) => normalizeForExclusion(b.nickname)));
    expect(keys.size).toBe(1000);
  });

  it('never emits a name in the frozen exclusion set (case-insensitive)', () => {
    // Seed the exclusion set (hashed) with names the generator would produce.
    const sample = generateRoster({ seed: 9, count: 300, patterns: makePatterns(), names });
    const excluded = sample.slice(0, 150).map((b) => b.nickname);
    const excludedKeys = new Set(excluded.map((n) => normalizeForExclusion(n)));
    const patterns = makePatterns({ exclusion: makeExclusion(excluded) });
    const bots = generateRoster({ seed: 9, count: 300, patterns, names });
    for (const b of bots) {
      expect(excludedKeys.has(normalizeForExclusion(b.nickname))).toBe(false);
    }
  });
});

describe('taken-names set', () => {
  it('holds salted hashes that match its digest, never the names', () => {
    const exclusion = makeExclusion(['Invented One', 'invented one', 'Invented Two']);
    expect(exclusion.count).toBe(2);
    for (const h of exclusion.hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(createHash('sha256').update(exclusion.hashes.join('\n')).digest('hex')).toBe(exclusion.sha256);
    expect(JSON.stringify(exclusion).toLowerCase()).not.toContain('invented');
  });
});

describe('roster generator — distribution tolerances vs patterns', () => {
  const patterns = makePatterns();
  const bots = generateRoster({ seed: 2026, count: 2000, patterns, names });
  const N = bots.length;

  it('skill bands follow the 20/30/30/15/5 split within tolerance', () => {
    const counts = [0, 0, 0, 0, 0];
    for (const b of bots) counts[b.skillBand]!++;
    const target = [0.2, 0.3, 0.3, 0.15, 0.05];
    for (let i = 0; i < 5; i++) {
      expect(Math.abs(counts[i]! / N - target[i]!)).toBeLessThan(0.04);
    }
  });
});

describe('roster generator — field validity', () => {
  const bots = generateRoster({ seed: 8, count: 500, patterns: makePatterns(), names });

  it('personality_seed is a JS-safe integer (< 2^53)', () => {
    for (const b of bots) {
      expect(b.personalitySeed).toBeGreaterThanOrEqual(0n);
      expect(b.personalitySeed).toBeLessThan(2n ** 53n);
    }
  });

  it('daily cap is drawn from the chosen archetype\'s own quantile set (finding #6)', () => {
    const patterns = makePatterns();
    const capsByArch = new Map(
      patterns.activity.scheduleArchetypes.map((a) => [a.key, new Set(a.dailyCapQuantiles.map(([, v]) => v))]),
    );
    for (const b of bots) {
      expect(capsByArch.get(b.schedule.archetype)!.has(b.dailyCap)).toBe(true);
    }
  });

  it('category affinities: 2-4 strengths + 2-4 weaknesses, keyed on real slugs (finding #5)', () => {
    const validSlugs = new Set(makePatterns().categorySlugs);
    for (const b of bots) {
      const entries = Object.entries(b.categoryAffinities);
      for (const [slug] of entries) {
        expect(validSlugs.has(slug)).toBe(true); // real hyphenated slug
        expect(slug.includes('_')).toBe(false); // never invented underscore keys
      }
      const vals = entries.map(([, v]) => v);
      const strengths = vals.filter((v) => v > 0).length;
      const weaknesses = vals.filter((v) => v < 0).length;
      expect(strengths).toBeGreaterThanOrEqual(2);
      expect(strengths).toBeLessThanOrEqual(4);
      expect(weaknesses).toBeGreaterThanOrEqual(2);
      expect(weaknesses).toBeLessThanOrEqual(4);
      for (const v of vals) expect(Math.abs(v)).toBeLessThanOrEqual(0.2);
    }
  });
});

describe('prng primitives', () => {
  it('adjacent field keys yield uncorrelated first draws', () => {
    // A weak PRNG seeded with seed+i correlates; xmur3 mixing must decorrelate.
    const firsts: number[] = [];
    for (let i = 0; i < 200; i++) firsts.push(fieldRng(1000, i, 'name')());
    const mean = firsts.reduce((a, b) => a + b, 0) / firsts.length;
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.06);
    // No two adjacent draws should be suspiciously identical.
    let adjClose = 0;
    for (let i = 1; i < firsts.length; i++) if (Math.abs(firsts[i]! - firsts[i - 1]!) < 0.001) adjClose++;
    expect(adjClose).toBeLessThan(5);
  });
});

describe('name safety (finding #8)', () => {
  const bots = generateRoster({ seed: 314159, count: 3000, patterns: makePatterns(), names });

  it('never emits a bare famous-athlete token (always decorated)', () => {
    for (const b of bots) {
      expect(names.athleteTokens).not.toContain(b.nickname.toLowerCase());
    }
    expect(bots.some((b) => names.athleteTokens.some((t) => b.nickname.toLowerCase().startsWith(t)))).toBe(true);
  });
});

describe('per-field seed isolation (finding #7)', () => {
  it('golden digest: fixed seed reproduces a stable canonical roster hash', () => {
    // Guards cross-version drift. If the generator changes, this hash changes and
    // the test must be updated deliberately (with a re-approval).
    const bots = generateRoster({ seed: 777, count: 100, patterns: makePatterns(), names });
    const canon = bots
      .map((b) => `${b.index}|${b.nickname}|${b.country}|${b.skillBand}|${b.dailyCap}|${b.schedule.archetype}|${b.personalitySeed}`)
      .join('\n');
    const digest = createHash('sha256').update(canon).digest('hex');
    // Recorded once; a change here is intentional and must be reviewed.
    expect(digest).toBe(GOLDEN_DIGEST_SEED_777_N100);
  });
});

const GOLDEN_DIGEST_SEED_777_N100 = 'ebac1bb87ee98a74afbb51c9cfe20601e218c6cb4d867322631940c8cadbb279';

function bigintReplacer(_k: string, v: unknown): unknown {
  return typeof v === 'bigint' ? v.toString() : v;
}

/**
 * Sky Shot inside a show night: one question with many right answers, typed. A wrong answer is not stored (the
 * player types again after a short lock); the first right one is, and is worth its rarity tier's points.
 *
 * evaluation: { people: boolean, answers: [{ n: { ka, en, ... }, a: [other spellings], t: tier 0..4 }] }
 */

import { surnameOf, withinEdits } from '../footballers/footballers.text.js';
import { normalizeAnswer, typoToleranceFor } from '../pistas/pistas.normalize.js';

export const WL_SKY_TIER_POINTS = [10, 30, 60, 85, 100] as const;
export const WL_SKY_WRONG_LOCK_MS = 1_000;
export const WL_SKY_REVEAL_HOLD_MS = 4_000;

export interface WlSkyAnswer { n: Record<string, string | undefined>; a?: string[]; t: number }

function answersOf(evaluation: Record<string, unknown>): WlSkyAnswer[] {
  return Array.isArray(evaluation['answers']) ? (evaluation['answers'] as WlSkyAnswer[]) : [];
}

const answerKey = (text: string): string => normalizeAnswer(text).replace(/ /g, '');
const TYPO_MIN_KEY = 5;

interface Matcher { find(typed: string): number | null }

function buildMatcher(answers: readonly WlSkyAnswer[], people: boolean): Matcher {
  const exact = new Map<string, number>();
  const better = (a: number, b: number): number => (answers[a]!.t < answers[b]!.t || (answers[a]!.t === answers[b]!.t && a < b) ? a : b);
  const add = (key: string, index: number, into: Map<string, number>) => {
    if (!key) return;
    const held = into.get(key);
    into.set(key, held === undefined ? index : better(held, index));
  };
  const surnames = new Map<string, number>();
  answers.forEach((answer, index) => {
    const spellings = [...Object.values(answer.n ?? {}), ...(answer.a ?? [])].filter((s): s is string => typeof s === 'string');
    for (const spelling of spellings) {
      add(answerKey(spelling), index, exact);
      if (!people) continue;
      const words = normalizeAnswer(spelling).split(' ').filter(Boolean);
      // "Junior" / "Filho" never name anybody on their own.
      if (words.length > 1) add(answerKey(surnameOf(spelling)), index, surnames);
    }
  });
  // A full spelling wins over a surname ("Ronaldo" typed in full is that answer, not another one's surname).
  for (const [key, index] of surnames) if (!exact.has(key) && key.length >= 4) exact.set(key, index);
  // One typo forgiven on keys of five letters or more, looked up by length only: a miss stays cheap however long.
  const byLength = new Map<number, string[]>();
  for (const key of exact.keys()) {
    if (key.length < TYPO_MIN_KEY) continue;
    const list = byLength.get(key.length) ?? [];
    list.push(key);
    byLength.set(key.length, list);
  }
  return {
    find(typed: string): number | null {
      const key = answerKey(typed);
      if (!key) return null;
      const hit = exact.get(key);
      if (hit !== undefined) return hit;
      if (typoToleranceFor(key.length) === 0) return null;
      let found: number | null = null;
      const candidates = [...(byLength.get(key.length - 1) ?? []), ...(byLength.get(key.length) ?? []), ...(byLength.get(key.length + 1) ?? [])];
      for (const candidate of candidates) {
        if (!withinEdits(candidate, key, 1)) continue;
        const index = exact.get(candidate)!;
        // A typo that could be two different answers is nobody's.
        if (found !== null && found !== index) return null;
        found = index;
      }
      return found;
    },
  };
}

const matchers = new Map<Record<string, unknown>, Matcher>();

function matcherFor(evaluation: Record<string, unknown>): Matcher {
  let m = matchers.get(evaluation);
  if (!m) {
    if (matchers.size >= 50) matchers.clear();
    m = buildMatcher(answersOf(evaluation), evaluation['people'] === true);
    matchers.set(evaluation, m);
  }
  return m;
}

/** Normalized form of a typed guess, to tell a resent wrong guess from a new one. */
export const wlSkyGuessKey = (typed: string): string => answerKey(typed).slice(0, 120);

export function wlSkyScore(evaluation: Record<string, unknown>, answer: unknown): { correct: boolean; points: number; index: number | null } {
  if (typeof answer !== 'string' || answer.trim() === '' || answer.length > 120) return { correct: false, points: 0, index: null };
  const index = matcherFor(evaluation).find(answer);
  if (index == null) return { correct: false, points: 0, index: null };
  const tier = Math.min(Math.max(Math.floor(Number(answersOf(evaluation)[index]?.t) || 0), 0), WL_SKY_TIER_POINTS.length - 1);
  return { correct: true, points: WL_SKY_TIER_POINTS[tier]!, index };
}

export function wlSkyAnswerName(evaluation: Record<string, unknown>, index: number): { name: Record<string, string>; tier: number } | null {
  const a = answersOf(evaluation)[index];
  if (!a) return null;
  const name: Record<string, string> = {};
  for (const [k, v] of Object.entries(a.n ?? {})) if (typeof v === 'string') name[k] = v;
  return { name, tier: a.t };
}

/**
 * The reveal's answer key: the answers players named most, and the rarest ones nobody found. Never the full list
 * (it can hold thousands of answers, and it is broadcast to every player).
 */
export function wlSkyRevealEvaluation(evaluation: Record<string, unknown>, distribution: Record<string, number>): Record<string, unknown> {
  const answers = answersOf(evaluation);
  const row = (i: number, count: number) => ({ id: String(i), name: answers[i]!.n, tier: answers[i]!.t, points: WL_SKY_TIER_POINTS[answers[i]!.t] ?? 0, count });
  const indexOf = (k: string): number => Number(k.replace(/"/g, ''));
  const found = Object.entries(distribution)
    .map(([k, count]) => ({ i: indexOf(k), count }))
    .filter((f) => Number.isInteger(f.i) && answers[f.i])
    .sort((x, y) => y.count - x.count || answers[y.i]!.t - answers[x.i]!.t)
    .slice(0, 5)
    .map((f) => row(f.i, f.count));
  const foundIds = new Set(Object.keys(distribution).map((k) => String(indexOf(k))));
  const missed = answers
    .map((a, i) => ({ a, i }))
    .filter(({ i }) => !foundIds.has(String(i)))
    .sort((x, y) => y.a.t - x.a.t || x.i - y.i)
    .slice(0, 3)
    .map(({ i }) => row(i, 0));
  return { sky_found: found, sky_missed: missed };
}

/** A weak bot names a well-known answer (tier 0-1), picked by its own seed; a wrong bot says nothing. */
export function wlSkyBotAnswer(evaluation: Record<string, unknown>, correct: boolean, seed: number): string | null {
  if (!correct) return null;
  const answers = answersOf(evaluation);
  const pool = answers.filter((a) => a.t <= 1);
  if (pool.length === 0) return null;
  const pick = pool[Math.abs(seed) % pool.length];
  return pick?.n?.['en'] ?? pick?.n?.['ka'] ?? null;
}

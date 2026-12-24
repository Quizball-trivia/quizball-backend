/**
 * Human accuracy priors by difficulty LABEL, for bot correctness.
 *
 * SOURCE: production, human players only, after every question was tagged again
 * (2026-12-24): 1.0 million answers to 5,269 questions with 50+ answers each,
 * grouped by the tag a question gets without looking at its own answers, since
 * these numbers mostly stand in where question_stats has none. Re-measure the
 * same way when the tags change.
 *
 * Why: without fresh question_stats the accuracy backoff lands on
 * category_type/type/global, so every question in a category looked equally
 * hard to the persistent model and its correctness ignored the label. The
 * ephemeral model's hand-set 1.35 / 1 / 0.65 multipliers are replaced by the
 * measured ratios relative to medium (easy ~1.30, hard ~0.68).
 */

export type AccuracyDifficulty = 'easy' | 'medium' | 'hard';

export const HUMAN_ACCURACY_PRIORS: Readonly<Record<AccuracyDifficulty, number>> = {
  easy: 0.742,
  medium: 0.569,
  hard: 0.389,
};

/** Unknown / missing difficulty labels use the medium prior. */
export function accuracyDifficulty(difficulty: string | null | undefined): AccuracyDifficulty {
  return difficulty === 'easy' || difficulty === 'hard' ? difficulty : 'medium';
}

export function humanAccuracyPrior(difficulty: string | null | undefined): number {
  return HUMAN_ACCURACY_PRIORS[accuracyDifficulty(difficulty)];
}

/** Human accuracy for the label relative to medium — the ephemeral model's difficulty multiplier. */
export function humanAccuracyRatioToMedium(difficulty: string | null | undefined): number {
  return humanAccuracyPrior(difficulty) / HUMAN_ACCURACY_PRIORS.medium;
}

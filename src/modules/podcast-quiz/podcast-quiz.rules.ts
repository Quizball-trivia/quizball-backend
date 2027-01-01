import { createHash } from 'node:crypto';
import { matchesAccepted } from '../weekend-league/wl-live-engine.js';
import type { PodcastQuizQuestion } from './podcast-quiz.content.js';

/** Long enough to think, too short to look the episode up. */
export const ANSWER_SECONDS = 30;
/** The answer was sent in time and travelled for a while. */
export const ANSWER_GRACE_MS = 3_000;

export type Answer = number | boolean | string | number[] | null;
export interface SettledAnswer { a: Answer; ok: boolean; ms: number }

/**
 * The order a run sees an 'order' question's lines in: place on screen → place in the right order. Different for each
 * run, the same every time that run asks.
 */
export function mixedOrder(runId: string, q: PodcastQuizQuestion & { kind: 'order' }): number[] {
  const weight = (i: number) => createHash('sha256').update(`${runId}:${q.id}:${i}`).digest('hex');
  const mixed = q.options.map((_, i) => i).sort((a, b) => (weight(a) < weight(b) ? -1 : 1));
  // Never handed over already solved.
  return mixed.every((v, i) => v === i) ? [...mixed.slice(1), mixed[0]!] : mixed;
}

/** The question as a player sees it: nothing in it tells the answer, or that there is a clip. */
export function publicQuestion(runId: string, q: PodcastQuizQuestion) {
  return {
    kind: q.kind,
    prompt: q.prompt,
    options: q.kind === 'choice' ? q.options : q.kind === 'order' ? mixedOrder(runId, q).map((i) => q.options[i]!) : null,
    unit: q.kind === 'number' ? q.unit ?? null : null,
    clues: q.kind === 'typed' ? q.clues ?? null : null,
  };
}

export function isRight(runId: string, q: PodcastQuizQuestion, answer: Answer): boolean {
  switch (q.kind) {
    case 'choice': return answer === q.right;
    case 'true_false': return answer === q.right;
    case 'number': return typeof answer === 'number' && Math.abs(answer - q.right) <= q.within;
    case 'typed': return matchesAccepted(answer, { accepted_answers: q.accepted, display_answer: { ka: q.answer } });
    case 'order': {
      if (!Array.isArray(answer) || answer.length !== q.options.length) return false;
      const mixed = mixedOrder(runId, q);
      return answer.every((shown, place) => mixed[shown] === place);
    }
  }
}

/** What the result of a question shows. Only ever sent for a question this player has settled. */
export function solution(runId: string, q: PodcastQuizQuestion) {
  const order = q.kind === 'order' ? mixedOrder(runId, q) : null;
  return {
    text: q.answer,
    right: 'right' in q ? q.right : null,
    /** Places on screen, in the right order. */
    order: order ? order.map((_, place) => order.indexOf(place)) : null,
    episode: q.episode,
    clip: q.clip ?? null,
  };
}

/** A late answer is no answer, whatever it says. */
export function settle(runId: string, q: PodcastQuizQuestion, answer: Answer, elapsedMs: number): SettledAnswer {
  const limit = ANSWER_SECONDS * 1000;
  const inTime = elapsedMs <= limit + ANSWER_GRACE_MS;
  const a = inTime ? answer : null;
  return { a, ok: a !== null && isRight(runId, q, a), ms: Math.round(Math.min(Math.max(0, elapsedMs), limit)) };
}

import { createHash } from 'node:crypto';

/**
 * Kick Off tells a player right or wrong the moment they tap (owner 2026-12-22: "optimistic", as the ranked quiz was).
 * The ranked quiz sent the right option with the question; this sends a check the screen can only hold a tap against.
 * It keeps the answer out of sight, not out of reach: four guesses against it find it. The server alone scores.
 * `answerTag` is the same function as the web's src/features/zone-match/zoneMatch.instant.ts.
 */
export interface AnswerCheck { key: number; salt: string; tag: number }

/** One number for a question's salt and an option: the server sends the right option's, the screen compares the tapped one's. */
export function answerTag(salt: string, index: number): number {
  let h = 2166136261;
  for (const ch of `${salt}|${index}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return (h ^ (h >>> 13)) >>> 0;
}

export const answerCheck = (questionId: string, key: number, correctIndex: number): AnswerCheck => {
  const salt = createHash('sha256').update(`${questionId}:${key}`).digest('base64url').slice(0, 12);
  return { key, salt, tag: answerTag(salt, correctIndex) };
};

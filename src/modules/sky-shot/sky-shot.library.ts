import { z } from 'zod';
import { answerKey, buildMatcher } from './sky-shot.match.js';
import { ANSWER_KINDS, isPeople, skyShotAnswerSchema, skyShotPromptSchema, type SkyShotAnswer, type SkyShotPrompt } from './sky-shot.rules.js';

/** The pure part of the Sky Shot question library: what a question is, when it may be played, how an answer joins it. */

// A question as HQ sends it: the stored question without its id.
export const questionContentSchema = z.object({
  kind: z.enum(ANSWER_KINDS),
  question: skyShotPromptSchema.innerType().shape.question,
  rule: z.string().trim().max(1_000).default(''),
  open: z.boolean(),
  answers: z.array(skyShotAnswerSchema).max(4_000),
}).strict();
export type QuestionContent = z.infer<typeof questionContentSchema>;
/** Pure: why a question may not be played yet; empty when it may. */
export function problemsOf(id: string, content: QuestionContent): string[] {
  const problems: string[] = [];
  const parsed = skyShotPromptSchema.safeParse({ ...content, id });
  if (!parsed.success) problems.push(...parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || 'question'}: ${issue.message}`));
  // Two answers that read the same would make one of them unreachable.
  const seen = new Map<string, string>();
  for (const answer of content.answers) {
    for (const spelling of [...Object.values(answer.name), ...answer.alt]) {
      const key = answerKey(spelling ?? '');
      const other = seen.get(key);
      if (key && other && other !== answer.id) problems.push(`"${spelling}" is a spelling of two answers (${other} and ${answer.id})`);
      if (key) seen.set(key, answer.id);
    }
  }
  if (!content.answers.some((a) => a.tier === 0)) problems.push('No answer is marked as the obvious one (rarity 0)');
  return problems.slice(0, 12);
}

/** Pure: a URL-safe id from a question's English text. */
export const slugOf = (text: string): string => {
  const slug = text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug.length >= 3 ? slug : `question-${slug}`.padEnd(12, '0');
};

/**
 * Pure: the question with a judged answer taken into its list. An answer the list already holds (found by `name`)
 * gains the typed text as a spelling; otherwise it is added as a new answer of the given rarity.
 */
export function mergeAnswer(id: string, content: QuestionContent, judged: { typed: string; name: string; tier: number }): QuestionContent {
  const prompt = { ...content, id } as SkyShotPrompt;
  const at = buildMatcher(prompt.answers, isPeople(prompt.kind)).find(judged.name);
  if (at !== null) {
    const answers = content.answers.map((answer, i) => (i === at && answerKey(judged.typed) && !answer.alt.some((s) => answerKey(s) === answerKey(judged.typed)) ? { ...answer, alt: [...answer.alt, judged.typed] } : answer));
    return { ...content, answers };
  }
  let answerId = slugOf(judged.name);
  for (let n = 2; content.answers.some((a) => a.id === answerId); n += 1) answerId = `${slugOf(judged.name)}-${n}`;
  const added: SkyShotAnswer = { id: answerId, name: { en: judged.name }, alt: answerKey(judged.typed) !== answerKey(judged.name) ? [judged.typed] : [], tier: judged.tier };
  return { ...content, answers: [...content.answers, added] };
}


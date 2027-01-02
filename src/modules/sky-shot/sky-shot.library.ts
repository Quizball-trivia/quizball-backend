import { z } from 'zod';
import { finishIndex } from '../../core/index-build.js';
import { brokenNote, brokenTexts } from '../questions/broken-words.js';
import { answerKey, buildMatcher } from './sky-shot.match.js';
import { ANSWER_KINDS, isPeople, LOCALES, type Locale, skyShotAnswerSchema, skyShotPromptSchema, type SkyShotAnswer, type SkyShotPrompt } from './sky-shot.rules.js';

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
/** Pure: the languages in which the question or the name of any answer is missing. */
export const missingLanguages = (content: { question?: Partial<Record<Locale, string>>; answers?: Array<{ name?: Partial<Record<Locale, string>> }> }): Locale[] =>
  LOCALES.filter((locale) => !content.question?.[locale] || (content.answers ?? []).some((a) => !a.name?.[locale]));

/** The longest answer a player can type. */
const TYPED_MAX = 60;
const SCRIPTS = [['Georgian', /\p{Script=Georgian}/u], ['Cyrillic', /\p{Script=Cyrillic}/u], ['Greek', /\p{Script=Greek}/u], ['Arabic', /\p{Script=Arabic}/u]] as const;
const scriptOf = (text: string): string => SCRIPTS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'Latin';

/** Pure: why a question may not be played yet; empty when it may. Every language the game supports is needed. */
export const problemsOf = (id: string, given: QuestionContent): string[] => finishIndex(problemSteps(id, given));

/** Answers read between two pauses: a question may hold thousands, and reading them in one go held a server up for 1.7 s. */
const ANSWERS_AT_ONCE = 50;

/** problemsOf in steps, for a server that has games running (core/index-build.ts loadIndex). */
export function* problemSteps(id: string, given: QuestionContent): Generator<void, string[]> {
  const problems: string[] = [];
  const parsed = skyShotPromptSchema.safeParse({ ...given, id });
  // A question not in the shape expected says only that: the checks below read its fields.
  if (!parsed.success) return parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || 'question'}: ${issue.message}`);
  yield;
  // As parsed: an answer stored without other spellings has none.
  const content = parsed.data;
  // Two answers that read the same would make one of them unreachable.
  const seen = new Map<string, string>();
  for (const [at, answer] of content.answers.entries()) {
    if (at % ANSWERS_AT_ONCE === ANSWERS_AT_ONCE - 1) yield;
    for (const spelling of [...Object.values(answer.name), ...answer.alt]) {
      const key = answerKey(spelling ?? '');
      const other = seen.get(key);
      if (key && other && other !== answer.id) problems.push(`"${spelling}" is a spelling of two answers (${other} and ${answer.id})`);
      if (key) seen.set(key, answer.id);
    }
  }
  // Every script an answer is shown in needs a spelling in it short enough to type: a Georgian player types Georgian.
  let long: { a: SkyShotAnswer; script: string } | undefined;
  for (const [at, a] of content.answers.entries()) {
    if (at % ANSWERS_AT_ONCE === ANSWERS_AT_ONCE - 1) yield;
    const all = [...Object.values(a.name), ...a.alt].filter((text): text is string => typeof text === 'string');
    const scripts = new Set(Object.values(a.name).map((text) => scriptOf(text ?? '')));
    const script = [...scripts].find((s) => !all.some((text) => scriptOf(text) === s && text.length <= TYPED_MAX));
    if (script) { long = { a, script }; break; }
  }
  if (long) problems.push(`"${long.a.name.en}" is longer than the ${TYPED_MAX} letters a player can type in ${long.script} letters: give it a shorter spelling in them`);
  yield;
  const missing = missingLanguages(content);
  if (missing.length) {
    const example = content.answers.find((a) => missing.some((locale) => !a.name[locale]));
    problems.push(`Missing in ${missing.join(', ')}${example ? ` (for example "${example.name.en}")` : ' (the question)'}`);
  }
  let [broken] = brokenTexts(content.question, 'question');
  for (const [at, a] of content.answers.entries()) {
    if (broken) break;
    if (at % ANSWERS_AT_ONCE === ANSWERS_AT_ONCE - 1) yield;
    [broken] = brokenTexts(a.name, `answers[${at}]`);
  }
  if (broken) problems.push(`${broken.path}: ${brokenNote(broken.words)}`);
  if (!content.answers.some((a) => a.tier === 0)) problems.push('No answer is marked as the obvious one (rarity 0)');
  return problems.slice(0, 12);
}

/** Pure: a URL-safe id from a question's English text. */
export const slugOf = (text: string): string => {
  const slug = text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug.length >= 3 ? slug : `question-${slug}`.padEnd(12, '0');
};

/** Pure: a question as a reader without our answers is asked it; what was judged is compared by it. */
export const askOf = (q: { question: { en?: string }; rule?: string }): string => [q.question.en, q.rule && `What counts: ${q.rule}`].filter(Boolean).join('\n');

/**
 * Pure: the question with a judged answer taken into its list. An answer the list already holds (its `answerId`, or a
 * stored spelling that is exactly `name`; never a near one) gains the typed text as a spelling; otherwise it is added as a new answer of the given rarity, with its names in the
 * other languages.
 */
export function mergeAnswer(id: string, content: QuestionContent, judged: { typed: string; name: string; tier: number; names?: Record<string, string> | null; answerId?: string }): QuestionContent {
  const prompt = { ...content, id } as SkyShotPrompt;
  const byId = judged.answerId ? content.answers.findIndex((a) => a.id === judged.answerId) : -1;
  const at = byId !== -1 ? byId : buildMatcher(prompt.answers, isPeople(prompt.kind)).identify(judged.name);
  if (at !== null) {
    const answers = content.answers.map((answer, i) => (i === at && answerKey(judged.typed) && !answer.alt.some((s) => answerKey(s) === answerKey(judged.typed)) ? { ...answer, alt: [...answer.alt, judged.typed] } : answer));
    return { ...content, answers };
  }
  let answerId = slugOf(judged.name);
  for (let n = 2; content.answers.some((a) => a.id === answerId); n += 1) answerId = `${slugOf(judged.name)}-${n}`;
  const added: SkyShotAnswer = { id: answerId, name: { ...judged.names, en: judged.name }, alt: answerKey(judged.typed) !== answerKey(judged.name) ? [judged.typed] : [], tier: judged.tier };
  return { ...content, answers: [...content.answers, added] };
}


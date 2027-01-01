/**
 * The questions of a podcast quiz. Written by hand in the private content store and loaded by
 * scripts/podcast-quiz-load.ts; never committed here. Georgian only, like the podcast.
 */
import { z } from 'zod';

export const PODCAST_QUIZ_CLIP_MAX_S = 40;

const line = (max: number) => z.string().trim().min(1).max(max);

/** The moment in the episode the question comes from: a YouTube video or a video file, from start to end (seconds). */
const clip = z.object({
  youtube: z.string().regex(/^[A-Za-z0-9_-]{11}$/).optional(),
  url: z.string().trim().regex(/^https:\/\/[^\s/.]+(\.[^\s/.]+)+\/\S+$/).optional(),
  start: z.number().min(0),
  end: z.number().min(0),
}).strict()
  .refine((c) => (c.youtube == null) !== (c.url == null), 'clip needs exactly one of youtube / url')
  .refine((c) => c.end > c.start && c.end - c.start <= PODCAST_QUIZ_CLIP_MAX_S, `a clip runs for up to ${PODCAST_QUIZ_CLIP_MAX_S} seconds`);
export type PodcastQuizClip = z.infer<typeof clip>;

const common = {
  /** Stable: never reused for another question. */
  id: z.string().regex(/^[a-zA-Z0-9-]{1,40}$/),
  prompt: line(300),
  /** The answer in words, as the result shows it. */
  answer: line(200),
  /** Podcast episode number. */
  episode: z.number().int().positive(),
  clip: clip.optional(),
};

const question = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('choice'), options: z.array(line(120)).min(2).max(4), right: z.number().int().min(0) }).strict(),
  z.object({ ...common, kind: z.literal('true_false'), right: z.boolean() }).strict(),
  /** `clues`: shown above the answer box (who am I). */
  z.object({ ...common, kind: z.literal('typed'), accepted: z.array(line(80)).min(1).max(40), clues: z.array(line(160)).min(2).max(6).optional() }).strict(),
  /** A number to guess. `within`: how far off still counts (0, the default: exact). */
  z.object({
    ...common, kind: z.literal('number'), right: z.number().int().min(0).max(1_000_000_000), within: z.number().int().min(0).default(0), unit: line(40).optional(),
  }).strict(),
  /** `options` in the right order; players get them mixed. */
  z.object({ ...common, kind: z.literal('order'), options: z.array(line(120)).min(3).max(6) }).strict(),
]);
export type PodcastQuizQuestion = z.infer<typeof question>;

export const podcastQuizSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{1,60}$/),
  title: line(80),
  questions: z.array(question).min(1).max(60),
}).strict().superRefine((quiz, ctx) => {
  const ids = new Set<string>();
  quiz.questions.forEach((q, i) => {
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['questions', i], message });
    if (ids.has(q.id)) issue('question id is used twice');
    ids.add(q.id);
    if (q.kind === 'choice' && q.right >= q.options.length) issue('right option does not exist');
    if ((q.kind === 'choice' || q.kind === 'order') && new Set(q.options).size !== q.options.length) issue('two options are the same');
  });
});
export type PodcastQuiz = z.infer<typeof podcastQuizSchema>;

import { z } from 'zod';

export const podcastQuizParamSchema = z.object({ slug: z.string().regex(/^[a-z0-9-]{1,60}$/) });
export const podcastQuizQuestionBodySchema = z.object({ index: z.number().int().min(0).max(59) });
export const podcastQuizAnswerBodySchema = z.object({
  index: z.number().int().min(0).max(59),
  /** Option place or the number guessed, true/false, typed text, or the places in the order chosen; null when the time ran out. */
  answer: z.union([z.number().int().min(0).max(1_000_000_000), z.boolean(), z.string().max(120), z.array(z.number().int().min(0).max(5)).max(6), z.null()]),
});

const you = z.object({
  answered: z.number().int(),
  correct: z.number().int(),
  time_ms: z.number().int(),
  done: z.boolean(),
  /** Each settled question, in order. */
  results: z.array(z.boolean()),
  /** Place on the board; null until finished. */
  rank: z.number().int().nullable(),
});
export const podcastQuizOverviewSchema = z.object({
  slug: z.string(),
  title: z.string(),
  total: z.number().int(),
  seconds: z.number().int(),
  /** Players who finished. */
  players: z.number().int(),
  you: you.nullable(),
});
export type PodcastQuizOverview = z.infer<typeof podcastQuizOverviewSchema>;

export const podcastQuizQuestionSchema = z.object({
  index: z.number().int(),
  total: z.number().int(),
  kind: z.enum(['choice', 'true_false', 'typed', 'number', 'order']),
  prompt: z.string(),
  options: z.array(z.string()).nullable(),
  clues: z.array(z.string()).nullable(),
  /** What a number question counts ("ლარი"). */
  unit: z.string().nullable(),
  /** Time left to answer. */
  left_ms: z.number().int(),
});
export type PodcastQuizQuestionView = z.infer<typeof podcastQuizQuestionSchema>;

export const podcastQuizResultSchema = z.object({
  index: z.number().int(),
  correct: z.boolean(),
  timed_out: z.boolean(),
  /** What the player answered; null when the time ran out. */
  answer: z.union([z.number(), z.boolean(), z.string(), z.array(z.number())]).nullable(),
  solution: z.object({
    text: z.string(),
    right: z.union([z.number().int(), z.boolean()]).nullable(),
    order: z.array(z.number().int()).nullable(),
    episode: z.number().int(),
    clip: z.object({ youtube: z.string().optional(), url: z.string().optional(), start: z.number(), end: z.number() }).nullable(),
  }),
  /** Share (0–1) of players who got it right, once enough have answered. */
  right_share: z.number().nullable(),
  you,
});
export type PodcastQuizResult = z.infer<typeof podcastQuizResultSchema>;

const boardRow = z.object({
  rank: z.number().int(),
  nickname: z.string().nullable(),
  avatar_url: z.string().nullable(),
  correct: z.number().int(),
  time_ms: z.number().int(),
  is_you: z.boolean(),
});
export const podcastQuizBoardSchema = z.object({ players: z.number().int(), rows: z.array(boardRow), me: boardRow.nullable() });
export type PodcastQuizBoard = z.infer<typeof podcastQuizBoardSchema>;

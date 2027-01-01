import { z } from 'zod';
import { ROOM_LOCALES } from '../room/room.types.js';

/**
 * What a public practice round plays, per game, in one language. The website judges it in the browser, so the answers are in it. A set
 * is looked at whole before it is stored: one that a screen could not play never gets there.
 */
const text = z.string().trim().min(1).max(600);
const id = z.string().trim().min(1).max(100);
const difficulty = z.enum(['easy', 'medium', 'hard']);
const some = <T extends z.ZodTypeAny>(item: T) => z.array(item).min(1).max(100);
const names = some(text).max(200);
/** What every sample of a daily says of itself; what a game needs besides stands there as the website has it. */
const daily = { title: text, description: text };
const ask = { id, category: text, difficulty, prompt: text };
const differ = (options: readonly string[]) => new Set(options).size === options.length;

export const PRACTICE_SETS = {
  /** Four options, for the coin games, Money Drop and the practice match. */
  questions: z.object({ questions: some(z.object({ id, difficulty, category: text, prompt: text, options: z.array(text).length(4).refine(differ, 'two options are the same'), answer: z.number().int().min(0).max(3) }).strict()) }).strict(),
  'squad-spin': z.object({ combos: some(z.object({ id, tier: z.enum(['t3e', 't3m', 't4', 't5']), reels: some(z.object({ family: text, id, key: text }).passthrough()), answers: some(z.object({ id, name_en: text }).passthrough()).max(2_000), aliases: z.array(z.object({ player_id: id, alias: text, locale: text, policy: text }).strict()).max(20_000) }).strict()) }).strict(),
  'true-false': z.object({ ...daily, challengeType: z.literal('trueFalse'), questions: some(z.object({ ...ask, trueLabel: text, falseLabel: text, correctAnswer: z.boolean() }).passthrough()) }).passthrough(),
  clues: z.object({ ...daily, challengeType: z.literal('clues'), questions: some(z.object({ id, displayAnswer: text, acceptedAnswers: names, clues: some(z.object({ content: text }).passthrough()) }).passthrough()) }).passthrough(),
  countdown: z.object({ ...daily, challengeType: z.literal('countdown'), rounds: some(z.object({ id, prompt: text, answerGroups: some(z.object({ id, display: text, acceptedAnswers: names }).passthrough()).max(500) }).passthrough()) }).passthrough(),
  'put-in-order': z.object({ ...daily, challengeType: z.literal('putInOrder'), rounds: some(z.object({ id, prompt: text, direction: z.enum(['asc', 'desc']), items: some(z.object({ id, label: text, sortValue: z.number() }).passthrough()) }).passthrough()) }).passthrough(),
  imposter: z.object({ ...daily, challengeType: z.literal('imposter'), questions: some(z.object({ ...ask, options: some(z.object({ id, text }).passthrough()), correctOptionIds: some(id) }).passthrough().refine((q) => q.correctOptionIds.every((c) => q.options.some((o) => o.id === c)), 'a right option that is not there')) }).passthrough(),
  'career-path': z.object({ ...daily, challengeType: z.literal('careerPath'), questions: some(z.object({ id, clubs: some(text), displayAnswer: text, acceptedAnswers: names }).passthrough()) }).passthrough(),
  'high-low': z.object({ ...daily, challengeType: z.literal('highLow'), rounds: some(z.object({ id, prompt: text, statLabel: text, matchups: some(z.object({ id, leftName: text, leftValue: z.number(), rightName: text, rightValue: z.number() }).passthrough()) }).passthrough()) }).passthrough(),
  'football-logic': z.object({ ...daily, challengeType: z.literal('footballLogic'), questions: some(z.object({ ...ask, imageAUrl: text, imageBUrl: text, displayAnswer: text, acceptedAnswers: names, explanation: text }).passthrough()) }).passthrough(),
} as const;
export type PracticeSetGame = keyof typeof PRACTICE_SETS;
export const PRACTICE_SET_GAMES = Object.keys(PRACTICE_SETS) as [PracticeSetGame, ...PracticeSetGame[]];

export const practiceSetParamsSchema = z.object({ game: z.enum(PRACTICE_SET_GAMES) }).strict();
export const practiceSetQuerySchema = z.object({ locale: z.enum(ROOM_LOCALES).default('en') }).strict();

/** The private file: every game with its languages, English among them (who has no set of their own gets that one). */
export const practiceSetsFileSchema = z.record(z.string(), z.record(z.string(), z.unknown()));

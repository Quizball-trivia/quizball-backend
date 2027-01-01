import { z } from 'zod';
import { ROOM_LOCALES } from '../room/room.types.js';

/**
 * What a public practice round plays, per game, in one language. The website judges it in the browser, so the answers are in it. A set
 * is looked at whole before it is stored: one that a screen could not play never gets there, and no field that is not named here
 * (a real game's session has more, such as its attempt).
 */
const text = z.string().trim().min(1).max(600);
const id = z.string().trim().min(1).max(100);
const difficulty = z.enum(['easy', 'medium', 'hard']);
const seconds = z.number().int().min(5).max(300);
const some = <T extends z.ZodTypeAny>(item: T, least = 1) => z.array(item).min(least).max(100);
/** A list whose things are told apart by their id. */
const each = <T extends z.ZodRawShape>(shape: T, least = 1, most = 100) =>
  z.array(z.object({ id, ...shape }).strict()).min(least).max(most).refine((l) => new Set(l.map((x) => (x as { id: string }).id)).size === l.length, 'an id twice');
const names = z.array(text).min(1).max(200);
const differ = (options: readonly string[]) => new Set(options).size === options.length;
const ask = { category: text, difficulty, prompt: text };
const person = { displayAnswer: text, acceptedAnswers: names };

const session = <N extends string, T extends z.ZodRawShape>(name: N, shape: T) => z.object({ challengeType: z.literal(name), title: text, description: text, ...shape }).strict();
const allOf = (s: { questionCount: number; questions: readonly unknown[] }) => s.questionCount === s.questions.length;
/** A game may play some of the rounds it is given, never more. */
const enough = (s: { roundCount: number; rounds: readonly unknown[] }) => s.roundCount <= s.rounds.length;
const count = z.number().int().min(1).max(100);

/** What the practice match takes: twelve questions of the game and the six of a shoot-out. */
const MATCH = { easy: 10, medium: 6, hard: 2 } as const;
const label = text.nullable().optional();
const reel = z.object({
  family: z.enum(['club', 'country', 'league', 'manager', 'trophy_award', 'position']), id, key: text, label_en: text, label_ka: text, label_ru: label, label_pt: label, label_de: label, label_fr: label, label_it: label,
  label_id: label, label_ar: label, label_el: label, asset_key: z.string().max(600).nullable(),
}).strict();
const REELS = { t3e: 3, t3m: 3, t4: 4, t5: 5 } as const;

export const PRACTICE_SETS = {
  /** Four options, for the coin games, Money Drop and the practice match. */
  questions: z.object({
    questions: each({ ...ask, options: z.array(text).length(4).refine(differ, 'two options are the same'), answer: z.number().int().min(0).max(3) }, 18, 500)
      .refine((l) => (Object.keys(MATCH) as Array<keyof typeof MATCH>).every((d) => l.filter((q) => q.difficulty === d).length >= MATCH[d]), 'too few of a difficulty for a practice match'),
  }).strict(),
  'squad-spin': z.object({
    combos: z.array(z.object({
      id, tier: z.enum(['t3e', 't3m', 't4', 't5']), reels: z.array(reel).min(3).max(5),
      answers: each({ name_en: text, name_ka: label, name_ru: label, image_url: z.string().max(600).nullable() }, 1, 2_000),
      aliases: z.array(z.object({ player_id: id, alias: text, locale: text, policy: text }).strict()).max(20_000),
    }).strict()
      .refine((c) => c.reels.length === REELS[c.tier], 'not as many reels as its tier has')
      .refine((c) => { const known = new Set(c.answers.map((a) => a.id)); return c.aliases.every((a) => known.has(a.player_id)); }, 'another name of nobody'))
      .min(1).max(100).refine((l) => differ(l.map((c) => c.id)), 'an id twice'),
  }).strict(),
  'true-false': session('trueFalse', { questionCount: count, secondsPerQuestion: seconds, questions: each({ ...ask, trueLabel: text, falseLabel: text, correctAnswer: z.boolean() }) }).refine(allOf, 'another number of questions'),
  clues: session('clues', { questionCount: count, secondsPerClueStep: seconds, questions: each({ category: text, difficulty, ...person, clues: some(z.object({ type: z.literal('text'), content: text }).strict(), 2) }) }).refine(allOf, 'another number of questions'),
  countdown: session('countdown', { roundCount: count, secondsPerRound: seconds, rounds: each({ category: text, prompt: text, answerGroups: each({ display: text, acceptedAnswers: names }, 2, 500).refine((l) => new Set(l.map((g) => [...g.acceptedAnswers].map((a) => a.toLowerCase()).sort().join('|'))).size === l.length, 'two groups take the same names') }) }).refine(enough, 'fewer rounds than it plays'),
  'put-in-order': session('putInOrder', {
    roundCount: count, itemsPerRound: z.number().int().min(2).max(10),
    rounds: each({
      category: text, prompt: text, direction: z.enum(['asc', 'desc']),
      items: each({ label: text, details: label, emoji: label, sortValue: z.number() }, 2, 10).refine((l) => new Set(l.map((i) => i.sortValue)).size === l.length, 'two have the same place'),
    }),
  }).refine(enough, 'fewer rounds than it plays').refine((s) => s.rounds.every((r) => r.items.length === s.itemsPerRound), 'another number of items'),
  imposter: session('imposter', {
    questionCount: count, secondsPerQuestion: seconds,
    questions: z.array(z.object({ id, ...ask, options: each({ text }, 3, 20), correctOptionIds: z.array(id).min(1).max(19).refine(differ, 'a right option twice') }).strict()
      .refine((q) => q.correctOptionIds.every((c) => q.options.some((o) => o.id === c)), 'a right option that is not there').refine((q) => q.correctOptionIds.length < q.options.length, 'nobody is wrong'))
      .min(1).max(100).refine((l) => differ(l.map((q) => q.id)), 'an id twice'),
  }).refine(allOf, 'another number of questions'),
  'career-path': session('careerPath', { questionCount: count, secondsPerQuestion: seconds, questions: each({ ...ask, clubs: some(text, 2), ...person }) }).refine(allOf, 'another number of questions'),
  'high-low': session('highLow', {
    roundCount: count, secondsPerRound: seconds,
    rounds: each({ ...ask, statLabel: text, matchups: each({ leftName: text, leftValue: z.number(), rightName: text, rightValue: z.number() }).refine((l) => l.every((m) => m.leftValue !== m.rightValue), 'nobody has more') }),
  }).refine(enough, 'fewer rounds than it plays'),
  'football-logic': session('footballLogic', { questionCount: count, secondsPerQuestion: seconds, questions: each({ ...ask, imageAUrl: text, imageBUrl: text, ...person, explanation: text }) }).refine(allOf, 'another number of questions'),
} as const;
export type PracticeSetGame = keyof typeof PRACTICE_SETS;
export const PRACTICE_SET_GAMES = Object.keys(PRACTICE_SETS) as [PracticeSetGame, ...PracticeSetGame[]];

export const practiceSetParamsSchema = z.object({ game: z.enum(PRACTICE_SET_GAMES) }).strict();
export const practiceSetQuerySchema = z.object({ locale: z.enum(ROOM_LOCALES).default('en') }).strict();

/** The private file: every game with its languages, English among them (who has no set of their own gets that one). */
export const practiceSetsFileSchema = z.record(z.string(), z.record(z.string(), z.unknown()));

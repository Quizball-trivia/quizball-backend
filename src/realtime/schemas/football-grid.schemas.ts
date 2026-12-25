import { z } from 'zod';

const matchId = z.string().uuid();
const commandId = z.string().uuid();
const expectedStateVersion = z.number().int().nonnegative();

export const FOOTBALL_GRID_THEMES = [
  'european', 'england', 'italy', 'spain', 'france', 'germany', 'georgia',
  'netherlands', 'brazil', 'turkey', 'argentina',
] as const;
export type FootballGridTheme = (typeof FOOTBALL_GRID_THEMES)[number];

export const footballGridSearchStartSchema = z
  .object({
    locale: z.enum(['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']).optional(),
    theme: z.enum(FOOTBALL_GRID_THEMES).optional(),
    resume: z.boolean().optional(),
    searchId: z.string().uuid().optional(),
  })
  .optional()
  .transform((input) => ({
    locale: input?.locale ?? 'en' as const,
    theme: input?.theme ?? 'european' as const,
    ...(input?.resume ? { resume: true, ...(input.searchId ? { searchId: input.searchId } : {}) } : {}),
  }));

export const footballGridSearchCancelSchema = z.object({
  searchId: z.string().uuid(),
});

export const footballGridVersionedCommandSchema = z.object({
  matchId,
  commandId,
  expectedStateVersion,
});

export const footballGridForfeitSchema = footballGridVersionedCommandSchema.extend({
  /** The leftover of a cancelled search: call the match off if this player has not opened it, and nothing else. */
  onlyIfUnopened: z.boolean().optional(),
  /** With it: the cancelled search. A match made by any other search is left alone. */
  searchId: z.string().uuid().optional(),
});

export const footballGridSubmitAnswerSchema = footballGridVersionedCommandSchema.extend({
  cellIndex: z.number().int().min(0).max(8),
  text: z.string().trim().min(1).max(160),
  locale: z.enum(['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']),
  /** Pick-from-four: the footballer picked. Ignored in a match that is typed only. */
  optionPlayerId: z.string().uuid().optional(),
  /**
   * Typed matches: the footballer whose line was tapped in the name suggestions. Says which of two footballers of one
   * name is meant; the typed text is still what is judged.
   */
  suggestedPlayerId: z.string().uuid().optional(),
});

export const footballGridOptionsRequestSchema = z.object({
  matchId,
  cellIndex: z.number().int().min(0).max(8),
});

/** A finished board: the accepted answers of one cell, or the review of its whole series. */
export const footballGridAnswersRequestSchema = footballGridOptionsRequestSchema;
export const footballGridReviewRequestSchema = z.object({ matchId });

export const footballGridDrawRespondSchema = footballGridVersionedCommandSchema.extend({
  accept: z.boolean(),
});
/** "Prove it": the challenged player's quiz answers, one option index per question (null = not answered). */
export const footballGridChallengeAnswerSchema = footballGridVersionedCommandSchema.extend({
  picks: z.array(z.number().int().min(0).max(7).nullable()).max(4),
});
/** "Prove it", one answer at a time. */
export const footballGridChallengePickSchema = footballGridVersionedCommandSchema.extend({
  question: z.number().int().min(0).max(3),
  pick: z.number().int().min(0).max(7),
});
export const footballGridResyncSchema = z.object({ matchId });

export const footballGridCompletedAckSchema = z.object({
  matchId,
  terminalStateVersion: expectedStateVersion,
  ackToken: z.string().uuid(),
});

export const footballGridReportMissingAnswerSchema = z.object({
  attemptId: z.string().uuid(),
});

export const footballGridRematchAcceptSchema = z.object({
  matchId,
  commandId,
  expectedSeriesVersion: z.number().int().nonnegative(),
});

export const footballGridRematchDeclineSchema = z.object({
  matchId,
  expectedSeriesVersion: z.number().int().nonnegative(),
});

export type FootballGridSearchStartInput = z.infer<typeof footballGridSearchStartSchema>;

/** Guest "Play now": same payload as a search, but the server pairs a bot immediately. */
export const footballGridPracticeBotStartSchema = footballGridSearchStartSchema;
export type FootballGridVersionedCommandInput = z.infer<typeof footballGridVersionedCommandSchema>;
export type FootballGridSubmitAnswerInput = z.infer<typeof footballGridSubmitAnswerSchema>;

import { z } from 'zod';
import { STRIKES } from './guess-the-goal.types.js';

const clientNonceSchema = z.string().min(1).max(64).optional();

export const startSessionSchema = z.object({
  client_nonce: clientNonceSchema,
});
export type StartSessionRequest = z.infer<typeof startSessionSchema>;

export const guessSchema = z.object({
  option_id: z.string().min(1).max(64),
});
export type GuessRequest = z.infer<typeof guessSchema>;

export const bonusSchema = z.object({
  option_id: z.string().min(1).max(64),
});
export type BonusRequest = z.infer<typeof bonusSchema>;

export const sessionIdParamsSchema = z.object({
  sessionId: z.string().uuid(),
});

// ── Choreography content schema ──────────────────────────────────────────────
// The single source of truth for what a valid goal choreography looks like.
// Used by the seed loader and any future authoring surface (CMS, agents) so
// broken geometry can never reach players.

export const i18nTextSchema = z.object({
  en: z.string().min(1).max(300),
  ka: z.string().min(1).max(300).nullable().optional(),
  es: z.string().min(1).max(300).nullable().optional(),
  tr: z.string().min(1).max(300).nullable().optional(),
  ru: z.string().min(1).max(300).nullable().optional(),
  pt: z.string().min(1).max(300).nullable().optional(),
  de: z.string().min(1).max(300).nullable().optional(), id: z.string().min(1).max(300).nullable().optional(), ar: z.string().min(1).max(300).nullable().optional(), it: z.string().min(1).max(300).nullable().optional(), fr: z.string().min(1).max(300).nullable().optional(), el: z.string().min(1).max(300).nullable().optional(),
});

// x may run slightly beyond the touchlines (the board draws a 3-unit green
// margin): some famous goals genuinely leave the pitch — Bale ran around
// Bartra OUTSIDE the line in the 2014 Copa final — and the diagram must too.
const coordSchema = z.tuple([z.number().min(-3).max(71), z.number().min(0).max(105)]);

const optionSchema = z.object({
  id: z.string().min(1).max(32),
  text: i18nTextSchema,
  is_correct: z.boolean(),
});

export const optionsSchema = z
  .array(optionSchema)
  .length(4)
  .refine((opts) => opts.filter((o) => o.is_correct).length === 1, {
    message: 'exactly one option must be correct',
  })
  .refine((opts) => new Set(opts.map((o) => o.id)).size === 4, {
    message: 'option ids must be unique',
  });

const playerSchema = z.object({
  id: z.string().min(1).max(32),
  team: z.enum(['attack', 'defense', 'keeper']),
  at: coordSchema,
});

const stepSchema = z.object({
  kind: z.enum(['pass', 'carry', 'run', 'shot']),
  player: z.string().min(1).max(32),
  to: coordSchema,
  via: coordSchema.optional(),
  loft: z.number().min(0).max(1).optional(),
  strike: z.enum(STRIKES).optional(),
  withPrev: z.boolean().optional(),
  duration: z.number().min(0.3).max(5),
});

export const choreographyContentSchema = z
  .object({
    slug: z.string().min(3).max(80).regex(/^[a-z0-9-]+$/),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    title: i18nTextSchema,
    options: optionsSchema,
    fun_fact: i18nTextSchema.nullable().optional(),
    bonus: z
      .object({
        question: i18nTextSchema,
        options: optionsSchema,
      })
      .nullable()
      .optional(),
    players: z.array(playerSchema).min(2).max(22),
    // Up to sixteen on the ball; the rest are the runs of the others, who would stand still without them.
    steps: z.array(stepSchema).min(2).max(60).refine((steps) => steps.filter((s) => s.kind !== 'run').length <= 16, { message: 'at most 16 passes, carries and shots' }),
    scorer: z.string().min(2).max(120),
    match_label: z.string().min(2).max(160),
    year: z.number().int().min(1900).max(2100),
    goal_ordinal: z.number().int().min(1).max(9).default(1),
    schema_version: z.literal(1).default(1),
    video_url: z
      .string()
      .regex(/^https:\/\/((www\.)?youtube\.com\/(watch\?v=|shorts\/|embed\/)[A-Za-z0-9_-]{6,}|youtu\.be\/[A-Za-z0-9_-]{6,})/)
      .nullable()
      .optional(),
    clip_start_s: z.number().int().min(0).max(7200).nullable().optional(),
    clip_end_s: z.number().int().min(1).max(7200).nullable().optional(),
  })
  .superRefine((goal, ctx) => {
    if (
      (goal.clip_start_s == null) !== (goal.clip_end_s == null) ||
      (goal.clip_start_s != null && goal.clip_end_s != null && goal.clip_start_s >= goal.clip_end_s)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'clip_start_s/clip_end_s must both be set with start < end',
      });
    }
    const playerIds = new Set(goal.players.map((p) => p.id));
    if (playerIds.size !== goal.players.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'player ids must be unique' });
    }
    const texts = goal.options.map((o) => o.text.en.trim().toLowerCase());
    if (new Set(texts).size !== texts.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'option texts must be distinct' });
    }
    const total = goal.steps.reduce(
      (acc, s) => (s.withPrev ? acc : acc + s.duration),
      0
    );
    if (total < 3 || total > 30) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `total main-step duration ${total.toFixed(1)}s outside 3–30s`,
      });
    }
    // Pass continuity: every pass must land near a teammate's position at some
    // point in the move (initial spot or any of their step endpoints).
    const attackSpots: Array<[number, number]> = [];
    for (const p of goal.players) if (p.team === 'attack') attackSpots.push(p.at);
    for (const s of goal.steps) if (s.kind === 'carry' || s.kind === 'run') attackSpots.push(s.to);
    for (const [i, step] of goal.steps.entries()) {
      if (step.kind !== 'pass') continue;
      const reachable = attackSpots.some(
        ([x, y]) => Math.hypot(x - step.to[0], y - step.to[1]) <= 6
      );
      if (!reachable) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `step ${i}: pass lands ${step.to} with no attacker within 6m`,
        });
      }
    }
    for (const [i, step] of goal.steps.entries()) {
      if (!playerIds.has(step.player)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `step ${i} references unknown player '${step.player}'`,
        });
      }
      if (step.strike && step.kind !== 'shot') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `step ${i}: only a shot is struck at goal` });
      }
    }
    if (goal.steps[0]?.withPrev) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'first step cannot be withPrev' });
    }
    // The runs that go with the shot (the keeper's dive) may stand after it.
    const last = goal.steps.filter((s) => s.kind !== 'run').at(-1);
    if (last?.kind !== 'shot') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'the last ball step must be a shot' });
    }
    if (last && last.kind === 'shot') {
      const [x, y] = last.to;
      if (y < 100 || Math.abs(x - 34) > 12) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'shot must end at the attacked goal mouth (y ≥ 100, near x=34)',
        });
      }
    }
    const mainCount = goal.steps.filter((s) => !s.withPrev).length;
    if (mainCount < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'need at least 2 main steps' });
    }
  });

export type ChoreographyContent = z.infer<typeof choreographyContentSchema>;

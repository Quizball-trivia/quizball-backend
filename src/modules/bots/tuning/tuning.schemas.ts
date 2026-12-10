/**
 * Zod schemas + SAFETY RAILS for the PR10 live-tuning surface.
 *
 * The rails here are the FIRST of two independent layers. The second is the set
 * of CHECK constraints in 20260729100000_bot_tuning_controls.sql, which hold
 * even if a future caller bypasses this schema. Neither layer can loosen the
 * immutable clamps in hard-clamps.ts — those are code constants applied at
 * match time, strictly after every override here.
 *
 * THE MARGIN RAIL (the one that matters most)
 * `ceilingMargin` is the gap BELOW the frozen S1 top-cohort accuracy at which
 * the bot ceiling sits. Effective ceiling = S1_TOP_COHORT_ACCURACY_HOLDOUT -
 * margin, so a SMALLER margin means a HIGHER ceiling (stronger bots). The rail
 * therefore rejects any margin below the frozen S1_CEILING_MARGIN: the operator
 * may only ever TIGHTEN the ceiling, never raise bot ability above the frozen
 * HARD_PROB_CAP that PR8 shipped.
 */

import { z } from 'zod';
import {
  HARD_PROB_CAP,
  S1_CEILING_MARGIN,
  S1_TOP_COHORT_ACCURACY_HOLDOUT,
  MIN_CEILING_ACCURACY,
} from '../calibration/hard-clamps.js';
import {
  GOVERNOR_STEP,
  TOP_PROTECTION_STEP,
  TOP_PROTECTION_MARGIN_RP,
  TOP_PROTECTION_CRITICAL_RP,
  TOP_BAND_TARGET_WINRATE,
  MID_LADDER_TARGET_WINRATE,
} from '../governor/governor-state-machine.js';

/**
 * WEAKER-ONLY, DIRECTIONAL RAILS.
 *
 * A generic "≤ 0.55" bound is NOT enough. The frozen calibration steers to
 * 0.425 (top band) / 0.50 (mid ladder), so permitting 0.55 would let an
 * operator make bots WIN MORE than PR9 shipped — the invariant this surface
 * exists to protect. Every knob below is therefore bounded in its SAFE
 * DIRECTION relative to the frozen constant, not by an absolute limit:
 *   - win-rate targets  : no HIGHER than frozen (lower = weaker bots)
 *   - protection radii  : no LOWER than frozen (wider = protection earlier)
 *   - protection step   : no LOWER than frozen (bigger = falls away faster)
 *   - governor step     : capped at frozen, see below
 *
 * THE GOVERNOR STEP IS SPECIAL. It is SYMMETRIC — the same step drives nerfs
 * and boosts — so raising it is inherently non-monotonic: faster nerfs, but
 * also faster boosts. There is no "weaker" direction, so it may only be
 * REDUCED (slower boosts, and top-protection has its own separate step for the
 * safety-critical downward move).
 */
export const MAX_TARGET_WINRATE = Math.max(TOP_BAND_TARGET_WINRATE, MID_LADDER_TARGET_WINRATE);

/** The absolute ceiling stated in the PR10 brief; the directional rails are stricter. */
export const BRIEF_MAX_TARGET_WINRATE = 0.55;

/** Symmetric step may only be reduced (see above). */
export const MAX_GOVERNOR_STEP = GOVERNOR_STEP;

/** Protection step may only GROW: a bigger step pushes a bot off the top faster. */
export const MIN_TOP_PROTECTION_STEP = TOP_PROTECTION_STEP;
export const MAX_TOP_PROTECTION_STEP = 0.5;

/** Protection rings may only WIDEN: a wider ring engages protection earlier. */
export const MIN_TOP_PROTECTION_MARGIN_RP = TOP_PROTECTION_MARGIN_RP;
export const MIN_TOP_PROTECTION_CRITICAL_RP = TOP_PROTECTION_CRITICAL_RP;

/** Hard rail on any bot's effective daily match cap. */
export const MAX_DAILY_CAP = 12;

/** Widest sane top-protection ring, in RP. */
export const MAX_PROTECTION_RP = 2000;

/**
 * The margin floor. Equal to the frozen S1 margin: a smaller margin would raise
 * the effective ceiling above HARD_PROB_CAP, which is exactly what the rail
 * exists to forbid.
 */
export const MIN_CEILING_MARGIN = S1_CEILING_MARGIN;

/**
 * The widest margin we accept. Bounded so the ceiling cannot be driven below
 * MIN_CEILING_ACCURACY, where the theta-ceiling solver misbehaves (see
 * hard-clamps.ts).
 */
export const MAX_CEILING_MARGIN = Number(
  (S1_TOP_COHORT_ACCURACY_HOLDOUT - MIN_CEILING_ACCURACY).toFixed(4),
);

/** Effective bot accuracy ceiling implied by a margin. */
export function ceilingAccuracyForMargin(margin: number): number {
  return S1_TOP_COHORT_ACCURACY_HOLDOUT - margin;
}

/**
 * The margin rail as a predicate, so the service and the tests agree on one
 * definition. A margin is acceptable only when the ceiling it implies does not
 * exceed the frozen hard cap (with a tiny float tolerance, since the margin
 * arrives as a JSON number and 0.9031 - 0.04 is not exactly 0.8631).
 */
const CEILING_EPSILON = 1e-9;
export function marginRaisesCeiling(margin: number): boolean {
  return ceilingAccuracyForMargin(margin) > HARD_PROB_CAP + CEILING_EPSILON;
}

const nullableNumber = (schema: z.ZodTypeAny) => schema.nullable().optional();

/**
 * PUT body. Every field is optional; an OMITTED field is left untouched, an
 * explicit `null` CLEARS the override back to the code constant. That
 * distinction is why the fields are `.nullable().optional()` rather than merely
 * optional — "reset to default" must be expressible.
 */
export const updateBotTuningBodySchema = z
  .object({
    ceilingMargin: nullableNumber(
      z
        .number()
        .min(MIN_CEILING_MARGIN, {
          message: `ceilingMargin may only TIGHTEN the bot ceiling: it must be >= the frozen S1 margin ${MIN_CEILING_MARGIN}`,
        })
        .max(MAX_CEILING_MARGIN)
        .refine((value) => !marginRaisesCeiling(value), {
          message: `ceilingMargin would raise the effective bot ceiling above the frozen HARD_PROB_CAP ${HARD_PROB_CAP}`,
        }),
    ),
    // Targets: no HIGHER than the frozen value (lower target => weaker bots).
    topBandTargetWinrate: nullableNumber(
      z.number().positive().max(TOP_BAND_TARGET_WINRATE, {
        message: `topBandTargetWinrate may only be LOWERED: it must be <= the frozen ${TOP_BAND_TARGET_WINRATE}`,
      }),
    ),
    midLadderTargetWinrate: nullableNumber(
      z.number().positive().max(MID_LADDER_TARGET_WINRATE, {
        message: `midLadderTargetWinrate may only be LOWERED: it must be <= the frozen ${MID_LADDER_TARGET_WINRATE}`,
      }),
    ),
    // Symmetric step: may only be REDUCED (raising it accelerates boosts too).
    governorStep: nullableNumber(
      z.number().positive().max(MAX_GOVERNOR_STEP, {
        message: `governorStep is symmetric and may only be REDUCED: it must be <= the frozen ${GOVERNOR_STEP}`,
      }),
    ),
    // Protection step: may only GROW (bigger => bot falls off the top faster).
    topProtectionStep: nullableNumber(
      z
        .number()
        .min(MIN_TOP_PROTECTION_STEP, {
          message: `topProtectionStep may only be INCREASED: it must be >= the frozen ${TOP_PROTECTION_STEP}`,
        })
        .max(MAX_TOP_PROTECTION_STEP),
    ),
    // Rings: may only WIDEN (wider => protection engages earlier).
    topProtectionMarginRp: nullableNumber(
      z
        .number()
        .int()
        .min(MIN_TOP_PROTECTION_MARGIN_RP, {
          message: `topProtectionMarginRp may only be WIDENED: it must be >= the frozen ${TOP_PROTECTION_MARGIN_RP}`,
        })
        .max(MAX_PROTECTION_RP),
    ),
    topProtectionCriticalRp: nullableNumber(
      z
        .number()
        .int()
        .min(MIN_TOP_PROTECTION_CRITICAL_RP, {
          message: `topProtectionCriticalRp may only be WIDENED: it must be >= the frozen ${TOP_PROTECTION_CRITICAL_RP}`,
        })
        .max(MAX_PROTECTION_RP),
    ),
    activityScale: nullableNumber(z.number().min(0).max(2)),
    maxDailyCap: nullableNumber(z.number().int().min(1).max(MAX_DAILY_CAP)),
    sameCountryShare: nullableNumber(z.number().min(0).max(1)),
    sameLanguageShare: nullableNumber(z.number().min(0).max(1)),
    /** Free-text operator note recorded on the row for the audit trail. */
    updatedBy: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (body) =>
      body.topProtectionCriticalRp == null ||
      body.topProtectionMarginRp == null ||
      body.topProtectionCriticalRp <= body.topProtectionMarginRp,
    {
      message:
        'topProtectionCriticalRp must be <= topProtectionMarginRp (the critical ring is inside the warn ring)',
      path: ['topProtectionCriticalRp'],
    },
  )
  .refine(
    (body) => Object.keys(body).some((key) => key !== 'updatedBy'),
    {
      message:
        'No tuning fields supplied. An empty update would bump the config version without changing anything, breaking version provenance.',
    },
  );

/**
 * Cross-check a PARTIAL update against the values already stored.
 *
 * The schema-level refine above only fires when BOTH ring radii are in the same
 * request. Updating one alone can still invert the rings against the stored (or
 * default) value of the other, so the service merges intent with current state
 * and re-checks here. Returns an error message, or null when the merge is sane.
 */
export function validateMergedRings(
  body: UpdateBotTuningBody,
  current: { topProtectionMarginRp: number; topProtectionCriticalRp: number },
): string | null {
  const merged = {
    margin:
      'topProtectionMarginRp' in body
        ? body.topProtectionMarginRp ?? TOP_PROTECTION_MARGIN_RP
        : current.topProtectionMarginRp,
    critical:
      'topProtectionCriticalRp' in body
        ? body.topProtectionCriticalRp ?? TOP_PROTECTION_CRITICAL_RP
        : current.topProtectionCriticalRp,
  };
  if (merged.critical > merged.margin) {
    return `topProtectionCriticalRp (${merged.critical}) would exceed topProtectionMarginRp (${merged.margin}); the critical ring must stay inside the warn ring`;
  }
  return null;
}

export type UpdateBotTuningBody = z.infer<typeof updateBotTuningBodySchema>;

/** Query for the paginated roster overview. */
export const rosterOverviewQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  /** Optional nickname substring filter. */
  search: z.string().trim().min(1).max(60).optional(),
  /** Restrict to frozen / unfrozen bots. */
  frozen: z
    .union([z.literal('true'), z.literal('false')])
    .transform((value) => value === 'true')
    .optional(),
  sort: z.enum(['rp', 'winrate', 'matches_today', 'nickname']).default('rp'),
  direction: z.enum(['asc', 'desc']).default('desc'),
});

export type RosterOverviewQuery = z.infer<typeof rosterOverviewQuerySchema>;

/** Body for POST freeze/unfreeze. */
export const freezeBotBodySchema = z
  .object({
    frozen: z.boolean(),
    reason: z.string().min(1).max(200).optional(),
  })
  .strict();

export type FreezeBotBody = z.infer<typeof freezeBotBodySchema>;

/** Params for the per-bot routes. */
export const botUserIdParamsSchema = z.object({
  botUserId: z.string().uuid(),
});

export type BotUserIdParams = z.infer<typeof botUserIdParamsSchema>;

/**
 * Body for the emergency zero-offsets action. Requires an explicit
 * `confirm: true` so the destructive roster-wide write cannot be triggered by a
 * stray empty POST.
 */
export const zeroOffsetsBodySchema = z
  .object({
    confirm: z.literal(true),
    reason: z.string().min(1).max(200).optional(),
  })
  .strict();

export type ZeroOffsetsBody = z.infer<typeof zeroOffsetsBodySchema>;

/* -------------------------------------------------------------------------- */
/* PER-BOT ADMIN EDITS (PATCH roster/:botUserId)                              */
/* -------------------------------------------------------------------------- */

/**
 * Roster band range for the hidden ability offset, from the generator that
 * built the roster (scripts/persistent-bot-roster/measure.ts: five bands
 * spanning 0.05..0.90). Mirrored by the CHECK added in 20260729140000 so the
 * bound survives a caller that bypasses this schema.
 */
export const MIN_BASE_SKILL = 0.05;
export const MAX_BASE_SKILL = 0.9;

/**
 * How far BELOW the live human #10 an admin-set RP must stay.
 *
 * Same intent as the governor's top-protection rings, enforced at write time:
 * an operator typing a large RP could otherwise park a bot at the top of the
 * human leaderboard instantly, which no amount of downstream governor
 * correction can undo retroactively (the bot is already visible there).
 */
export const RP_CEILING_MARGIN_BELOW_HUMAN_TOP10 = 100;

/** Nickname length bounds, matching the human rename flow (users.schemas.ts). */
export const BOT_NICKNAME_MIN_LENGTH = 1;
export const BOT_NICKNAME_MAX_LENGTH = 50;

/**
 * Body for PATCH /roster/:botUserId — any SUBSET of the four editable fields.
 *
 * `note` is REQUIRED (not optional as on the other write routes): every field
 * here mutates one identifiable bot's identity or difficulty, and the audit row
 * is worthless without the operator's reason.
 *
 * Deliberately NO charset regex on nickname. The human rename flow validates
 * length + profanity + uniqueness only (users.schemas.ts is `z.string().min(1)
 * .max(50)`), and inventing a stricter rule here would let an admin fail to set
 * a name a human could freely register — the bots must stay indistinguishable.
 */
export const patchBotBodySchema = z
  .object({
    nickname: z.string().trim().min(BOT_NICKNAME_MIN_LENGTH).max(BOT_NICKNAME_MAX_LENGTH).optional(),
    /** Absolute RP. Mutually exclusive with rpAdjust; rail-checked server-side. */
    rpSet: z.number().int().min(0).optional(),
    /** Relative RP delta. The resulting RP is clamped at >= 0 and rail-checked. */
    rpAdjust: z.number().int().optional(),
    baseSkill: z.number().min(MIN_BASE_SKILL).max(MAX_BASE_SKILL).optional(),
    dailyCap: z.number().int().min(0).max(MAX_DAILY_CAP).optional(),
    note: z.string().trim().min(1).max(200),
  })
  .strict()
  .refine((body) => !(body.rpSet !== undefined && body.rpAdjust !== undefined), {
    message: 'Supply rpSet OR rpAdjust, not both.',
    path: ['rpSet'],
  })
  .refine(
    (body) =>
      body.nickname !== undefined ||
      body.rpSet !== undefined ||
      body.rpAdjust !== undefined ||
      body.baseSkill !== undefined ||
      body.dailyCap !== undefined,
    { message: 'No editable fields supplied. Send at least one of nickname, rpSet/rpAdjust, baseSkill, dailyCap.' },
  );

export type PatchBotBody = z.infer<typeof patchBotBodySchema>;

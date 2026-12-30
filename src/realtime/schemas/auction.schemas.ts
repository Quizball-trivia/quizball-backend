import { z } from 'zod';
import { FORMATIONS } from '../../modules/auction/auction.constants.js';
import { AUCTION2_REACTIONS } from '../../modules/auction/v2/auction2.constants.js';

const formationNames = FORMATIONS.map((formation) => formation.name) as [
  (typeof FORMATIONS)[number]['name'],
  ...(typeof FORMATIONS)[number]['name'][],
];

export const auctionStartAiMatchSchema = z
  .object({
    formation: z.enum(formationNames).optional(),
    locale: z.enum(['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']).optional(),
    resume: z.boolean().optional(),
    searchId: z.string().uuid().optional(),
  })
  .optional()
  .transform((payload) => ({
    formation: payload?.formation,
    locale: payload?.locale ?? 'en',
    ...(payload?.resume ? { resume: true, ...(payload.searchId ? { searchId: payload.searchId } : {}) } : {}),
  }));

export type AuctionStartAiMatchInput = z.infer<typeof auctionStartAiMatchSchema>;

export const auctionSearchStartSchema = auctionStartAiMatchSchema;

/** Guest "Play now": an anonymous bot table, same payload as the AI match. */
export const auctionPracticeBotStartSchema = auctionStartAiMatchSchema;

/** Older pages send none. */
export const auctionSearchCancelSchema = z.object({ searchId: z.string().uuid() }).optional().catch(undefined);

export type AuctionSearchStartInput = z.infer<typeof auctionSearchStartSchema>;

export const auctionBidSchema = z.object({
  matchId: z.string().min(1),
  amount: z.number().int().positive(),
});

export const auctionFoldSchema = z.object({
  matchId: z.string().min(1),
});

export const auctionSoloPickSelectSchema = z.object({
  matchId: z.string().min(1),
  option: z.enum(['A', 'B']),
});

export const auctionUiReadySchema = z.object({
  matchId: z.string().min(1),
  phase: z.enum(['round', 'bidding', 'reveal']),
  roundId: z.string().min(1),
  stateVersion: z.number().int().nonnegative(),
});

export const auctionForfeitSchema = z.object({
  matchId: z.string().min(1),
});

export const auctionRejoinSchema = z.object({
  matchId: z.string().min(1),
});

export type AuctionBidInput = z.infer<typeof auctionBidSchema>;
export type AuctionFoldInput = z.infer<typeof auctionFoldSchema>;
export type AuctionSoloPickSelectInput = z.infer<typeof auctionSoloPickSelectSchema>;
export type AuctionUiReadyInput = z.infer<typeof auctionUiReadySchema>;

// ── Auction 2.0 ──────────────────────────────────────────────────────────────

export const auction2BidSchema = z.object({
  matchId: z.string().min(1).max(64),
  lotId: z.string().min(1).max(64),
  amount: z.number().int().positive().max(1_000_000_000),
  /** Said by a screen that shows the silent auction. */
  sealed: z.literal(true).optional(),
});

export const auction2LotActionSchema = z.object({
  matchId: z.string().min(1).max(64),
  lotId: z.string().min(1).max(64),
});

export const auction2DealSchema = z.object({
  matchId: z.string().min(1).max(64),
  lotId: z.string().min(1).max(64),
  pick: z.enum(['named', 'mystery']),
});

export const auction2MatchRefSchema = z.object({
  matchId: z.string().min(1).max(64),
});

export const auction2BanPackSchema = z.object({
  matchId: z.string().min(1).max(64),
  slug: z.string().min(1).max(128),
});

export const auction2FormationSchema = z.object({
  matchId: z.string().min(1).max(64),
  formation: z.enum(['4-3-3', '4-4-2', '3-5-2']),
  /** True locks the choice in; the first lot opens once every manager has. */
  ready: z.boolean().default(false),
});

export const auction2LineupSchema = z.object({
  matchId: z.string().min(1).max(64),
  formation: z.enum(['4-3-3', '4-4-2', '3-5-2', '4-2-3-1', '4-5-1', '3-4-3', '5-3-2', '4-1-2-1-2', '5-4-1']),
  /** One footballer id per slot: the goalkeeper's, then each line left to right, defence first. */
  order: z.array(z.string().min(1).max(128)).length(11),
});

export const auction2TacticSchema = z.object({
  matchId: z.string().min(1).max(64),
  tactic: z.enum(['balanced', 'counter', 'aggressive', 'manager']),
  /** True locks the choice in; the league starts once every manager has. */
  ready: z.boolean().default(false),
});

/** January transfer window: one signing (the offered player and the man who makes way), or none. */
export const auction2TransferSchema = z.object({
  matchId: z.string().min(1).max(64),
  choice: z.object({ inId: z.string().min(1).max(128), outId: z.string().min(1).max(128) }).nullable(),
});

/** "Am I in a match?": with no id the server answers for the caller's own live match, or stays silent. */
export const auction2SyncSchema = z.object({
  matchId: z.string().min(1).max(64).optional(),
  /** The page applies `auction2:patch`: it needs the whole table only here. */
  patches: z.literal(true).optional().catch(undefined),
}).optional().transform((payload) => ({ matchId: payload?.matchId, patches: payload?.patches === true }));

export const auction2ReactSchema = z.object({
  matchId: z.string().min(1).max(64),
  kind: z.enum(AUCTION2_REACTIONS),
});

/** A friendly table's host: how fast the league plays. */
export const auction2SpeedSchema = z.object({
  matchId: z.string().min(1).max(64),
  speed: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});

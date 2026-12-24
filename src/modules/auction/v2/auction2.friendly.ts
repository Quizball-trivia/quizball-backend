import { z } from 'zod';
import { AUCTION2_BID_CLOCK_MS, AUCTION2_STARTING_BUDGET } from './auction2.constants.js';

/**
 * What the host of a friendly Auction 2.0 room may change. Stored on the room
 * (`lobbies.room_options`) in this exact shape; anything absent is the ranked
 * default, so a room nobody touched plays the ranked game on the pack for everyone.
 */
export const AUCTION2_FRIENDLY_BUDGETS_M = [150, 300, 500] as const;
export const AUCTION2_FRIENDLY_CLOCKS_S = [7, 10, 15, 20] as const;

const oneOf = <T extends number>(values: readonly T[]) => z.number().refine((value): value is T => (values as readonly number[]).includes(value));

export const auction2FriendlyOptionsSchema = z.object({
  /** The pack's slug. Checked when the match starts: a pack that has gone, or cannot seat the room, gives way to the first that can. */
  pack: z.string().min(1).max(32).regex(/^[a-z0-9-]+$/).optional(),
  /** What every manager starts with, in millions. */
  budget: oneOf(AUCTION2_FRIENDLY_BUDGETS_M).optional(),
  /** The bid clock, in seconds. */
  clock: oneOf(AUCTION2_FRIENDLY_CLOCKS_S).optional(),
  /** Whether managers are auctioned after the players. */
  managers: z.boolean().optional(),
  /** One silent auction in the match, as ranked always has. Off unless the host turns it on (owner 2026-12-25). */
  silent: z.boolean().optional(),
  /** The league once or home and away. Absent: the default for the table's size (home and away up to six). */
  rounds: z.union([z.literal(1), z.literal(2)]).optional(),
  /** After the league: semi-finals (four or more players) or straight to the final. Absent: semi-finals for five or six. */
  knockout: z.enum(['final', 'semis']).optional(),
}).strict();

export type Auction2FriendlyOptions = z.infer<typeof auction2FriendlyOptionsSchema>;

/** The table a room's stored options describe. Options that no longer parse (an older shape) play as the defaults. */
export function auction2FriendlyTableOf(options: unknown): {
  packSlug: string | null; startingBudget: number; bidClockMs: number; managers: boolean; silentAuction: boolean;
  /** Only what the host chose; the rest is the default for the table's size when the match starts. */
  format: { rounds?: 1 | 2; semis?: boolean };
} {
  const parsed = auction2FriendlyOptionsSchema.safeParse(options ?? {});
  const chosen = parsed.success ? parsed.data : {};
  return {
    packSlug: chosen.pack ?? null,
    startingBudget: chosen.budget ? chosen.budget * 1_000_000 : AUCTION2_STARTING_BUDGET,
    bidClockMs: chosen.clock ? chosen.clock * 1000 : AUCTION2_BID_CLOCK_MS,
    managers: chosen.managers ?? true,
    silentAuction: chosen.silent ?? false,
    format: {
      ...(chosen.rounds ? { rounds: chosen.rounds } : {}),
      ...(chosen.knockout ? { semis: chosen.knockout === 'semis' } : {}),
    },
  };
}

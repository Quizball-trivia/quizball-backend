import { z } from 'zod';

/** The wire shape of profileFlairService output (shared by every surface that carries a player's flair). */
export const flairStampSchema = z.object({
  ref: z.string(),
  kind: z.enum(['wl', 'season']),
  params: z.record(z.union([z.string(), z.number()])),
});

export const badgeSummarySchema = z.object({
  ref: z.string(),
  badge: z.string(),
  family: z.string(),
  grade: z.number().int(),
  params: z.record(z.string()),
});

export const flairSchema = z.object({
  frame: z.object({ item: z.string(), kind: z.enum(['store', 'wl', 'season']), stamp: flairStampSchema.nullable() }).nullable(),
  title: z.object({ id: z.string(), seal: z.enum(['bronze', 'silver', 'gold', 'animated']), params: z.record(z.string()), validUntil: z.string().nullable() }).nullable(),
  pins: z.array(badgeSummarySchema),
  /** The equipped home stadium's itemId; absent when none (the free default). */
  stadium: z.string().nullable().optional(),
  ball: z.string().optional(),
});

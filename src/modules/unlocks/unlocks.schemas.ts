import { z } from 'zod';

export const claimBodySchema = z.object({ limit: z.number().int().min(1).max(20).optional() }).strict();
export const seenBodySchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(50), claimToken: z.string().uuid() }).strict();

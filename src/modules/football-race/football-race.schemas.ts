import { z } from 'zod';
import { countrySchema } from '../daily/daily.countries.js';

/** A real calendar date: a malformed one is a 422, never a database error. */
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').refine((day) => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}, 'Expected a valid date');

export const contentVersionSchema = z.number().int().min(1).max(2 ** 32);
export const startSchema = z.object({ day: daySchema, contentVersion: contentVersionSchema.optional(), country: countrySchema });
export type StartRequest = z.infer<typeof startSchema>;
export const pickSchema = z.object({ runId: z.string().uuid(), version: z.number().int().min(0).max(2 ** 31 - 1), stat: z.string().min(1).max(100) });
export type PickRequest = z.infer<typeof pickSchema>;
export const chooseSchema = z.object({ runId: z.string().uuid(), version: z.number().int().min(0).max(2 ** 31 - 1), nation: z.string().min(1).max(60) });
export type ChooseRequest = z.infer<typeof chooseSchema>;
export const dayQuerySchema = z.object({ day: daySchema.optional(), country: countrySchema });
export type DayQuery = z.infer<typeof dayQuerySchema>;
export const reviewQuerySchema = z.object({ day: daySchema, country: countrySchema });
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;

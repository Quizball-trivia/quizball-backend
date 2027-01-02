import type { z } from 'zod';
import { countrySchema } from '../daily/daily.countries.js';
import * as shared from './wordgame-daily.shared.js';

/** As in every word game, and whose day it is: for those with days of a country. */
export const startSchema = shared.startSchema.extend({ country: countrySchema });
export type StartRequest = z.infer<typeof startSchema>;
export const dayQuerySchema = shared.dayQuerySchema.extend({ country: countrySchema });
export type DayQuery = z.infer<typeof dayQuerySchema>;
export const reviewQuerySchema = shared.reviewQuerySchema.extend({ country: countrySchema });
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;

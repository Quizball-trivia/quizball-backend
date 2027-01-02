import type { Request } from 'express';
import { localCountry } from '../../core/local-country.js';
import { resolveTrustedClientIp } from '../../http/client-ip.js';
import { deskCountry } from '../daily-challenges/local-questions.js';

/**
 * The country whose days a player gets, by its code in public.markets: a member's is the one of the profile, wherever they are;
 * without an account it is the one of the address, looked up in our own list and forgotten at once. Null: the world's days.
 */
export const homeOf = (req: Pick<Request, 'user' | 'headers' | 'socket'>): string | null =>
  deskCountry(req.user ? req.user.country : localCountry(resolveTrustedClientIp(req))) ?? null;
